//! A tiny HTTP server on loopback for tests: each request goes to a handler that picks the reply,
//! and every request is kept so tests can check what the app sent. Also in-memory stand-ins for
//! the OS keychain.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

use crate::account::{SessionVault, VaultError};
use crate::connection::SessionToken;
use crate::keys::{KeyEntry, KeyVault};
use tokio::net::{TcpListener, TcpStream};

/// One request as the server saw it.
#[derive(Debug, Clone)]
pub struct Request {
    pub method: String,
    pub path: String,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: String,
    /// The body's bytes, for binary (protobuf) requests.
    pub raw: Vec<u8>,
}

impl Request {
    /// A header's value, by lower-case name.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    /// The body as JSON.
    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap_or(serde_json::Value::Null)
    }
}

/// A reply: status line, extra headers and a body.
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// A JSON reply.
    pub fn json(status: u16, body: serde_json::Value) -> Self {
        Self { status, headers: vec![("content-type".into(), "application/json".into())], body: body.to_string().into_bytes() }
    }

    /// An empty reply with one header.
    pub fn with_header(status: u16, name: &str, value: &str) -> Self {
        Self { status, headers: vec![(name.into(), value.into())], body: Vec::new() }
    }

    /// A binary reply (protobuf, blob bytes).
    pub fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self { status, headers: vec![("content-type".into(), content_type.into())], body }
    }
}

/// Picks the reply for each request.
type Handler = Arc<dyn Fn(&Request) -> Reply + Send + Sync>;

/// The running server.
pub struct MockServer {
    pub url: String,
    requests: Arc<Mutex<Vec<Request>>>,
}

impl MockServer {
    /// Starts a server on 127.0.0.1 answering every request with `handler`.
    pub async fn start(handler: impl Fn(&Request) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let handler: Handler = Arc::new(handler);
        let seen = Arc::clone(&requests);
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let (handler, seen) = (Arc::clone(&handler), Arc::clone(&seen));
                tokio::spawn(async move { serve(socket, handler, seen).await });
            }
        });
        Self { url, requests }
    }

    /// Every request so far.
    pub fn requests(&self) -> Vec<Request> {
        self.requests.lock().unwrap().clone()
    }

    /// Requests to `path` so far.
    pub fn requests_to(&self, path: &str) -> Vec<Request> {
        self.requests().into_iter().filter(|r| r.path == path).collect()
    }
}

/// Reads one request from `socket`, answers it and closes the connection.
async fn serve(mut socket: TcpStream, handler: Handler, seen: Arc<Mutex<Vec<Request>>>) {
    // Read the head, then as much body as Content-Length says
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let Ok(n) = socket.read(&mut chunk).await else {
            return;
        };
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut start = lines.next().unwrap_or_default().split(' ');
    let (method, path) = (start.next().unwrap_or_default().to_string(), start.next().unwrap_or_default().to_string());
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':')).map(|(n, v)| (n.trim().to_lowercase(), v.trim().to_string())).collect();
    let length: usize = headers.iter().find(|(n, _)| n == "content-length").and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
    while buf.len() < head_end + length {
        let Ok(n) = socket.read(&mut chunk).await else {
            return;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let raw = buf[head_end..].to_vec();
    let body = String::from_utf8_lossy(&raw).to_string();

    // Answer and record
    let request = Request { method, path, headers, body, raw };
    let reply = handler(&request);
    seen.lock().unwrap().push(request);
    let mut out = format!("HTTP/1.1 {} X\r\nconnection: close\r\ncontent-length: {}\r\n", reply.status, reply.body.len());
    for (name, value) in &reply.headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    let _ = socket.write_all(&[out.as_bytes(), &reply.body].concat()).await;
    let _ = socket.shutdown().await;
}

// ---------- Keychain stand-ins ---------- //

/// A vault that keeps the session token in memory.
#[derive(Default)]
pub struct MemoryVault(Mutex<Option<SessionToken>>);

impl SessionVault for MemoryVault {
    /// The token kept, if any.
    fn read(&self) -> Result<Option<SessionToken>, VaultError> {
        Ok(self.0.lock().unwrap().clone())
    }
    /// Keeps `token`.
    fn write(&self, token: &SessionToken) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = Some(token.clone());
        Ok(())
    }
    /// Drops the token.
    fn delete(&self) -> Result<(), VaultError> {
        *self.0.lock().unwrap() = None;
        Ok(())
    }
}

/// A vault that keeps encryption keys in memory.
#[derive(Default)]
pub struct MemoryKeyVault(pub Mutex<HashMap<KeyEntry, String>>);

impl KeyVault for MemoryKeyVault {
    /// The value kept for `entry`, if any.
    fn read(&self, entry: KeyEntry) -> Result<Option<Zeroizing<String>>, VaultError> {
        Ok(self.0.lock().unwrap().get(&entry).cloned().map(Zeroizing::new))
    }
    /// Keeps `value` for `entry`.
    fn write(&self, entry: KeyEntry, value: &str) -> Result<(), VaultError> {
        self.0.lock().unwrap().insert(entry, value.to_string());
        Ok(())
    }
    /// Drops `entry`.
    fn delete(&self, entry: KeyEntry) -> Result<(), VaultError> {
        self.0.lock().unwrap().remove(&entry);
        Ok(())
    }
}

// ---------- Canned server documents ---------- //

/// A capabilities document with the given protocol range.
pub fn capabilities(current: u32, minimum: u32) -> serde_json::Value {
    serde_json::json!({
        "name": "Test server",
        "version": "0.1.0",
        "protocol": { "current": current, "minimum": minimum },
        "signIn": { "password": true, "magicLink": false, "passkey": true, "social": [] },
        "signUp": "invite",
        "features": { "sync": {} },
        "links": { "upgrade": "https://example.com/upgrade" },
        "limits": { "maxUploadBytes": 1024 }
    })
}

/// The token answer to `POST /api/auth/desktop/token`.
pub fn sign_in_token() -> serde_json::Value {
    serde_json::json!({ "access_token": "session-token", "token_type": "Bearer", "expires_in": 2592000 })
}

/// Plays the browser for a sign-in started by `Account::start_sign_in`: reads the sign-in page's
/// address, and goes back to the app's listener with `answer` (`Ok(code)` to allow, `Err(())` to
/// cancel) and the page's state. Returns the server page the listener sends the browser to, once
/// the app has finished.
pub async fn answer_in_browser(sign_in_url: &str, answer: Result<&str, ()>) -> String {
    let url = url::Url::parse(sign_in_url).unwrap();
    let param = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned()).unwrap();
    let mut back = url::Url::parse(&param("redirect_uri")).unwrap();
    match answer {
        Ok(code) => back.query_pairs_mut().append_pair("code", code),
        Err(()) => back.query_pairs_mut().append_pair("error", "access_denied"),
    };
    back.query_pairs_mut().append_pair("state", &param("state"));
    let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    let response = http.get(back.as_str()).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 303, "the app's listener sends the browser on");
    response.headers().get("location").unwrap().to_str().unwrap().to_string()
}

/// Allows a sign-in in the (fake) browser with a code the fake servers accept.
pub async fn allow_in_browser(sign_in_url: &str) -> String {
    answer_in_browser(sign_in_url, Ok("browser-code")).await
}

/// `/api/v1/me` for an account on the free plan.
pub fn me() -> serde_json::Value {
    serde_json::json!({
        "account": { "id": "user-1", "email": "ada@example.com", "name": "Ada", "emailVerified": true },
        "entitlements": {
            "plan": { "id": "free", "name": "Free" }, "addons": [],
            "features": { "sync": true }, "quotas": { "storageBytes": 1073741824 },
            "state": "active", "validUntil": null
        }
    })
}
