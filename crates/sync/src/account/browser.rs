//! Signing in through the browser by redirect: OAuth's authorization code with PKCE (RFC 7636)
//! for native apps (RFC 8252). The app listens on a loopback address, the server's sign-in page
//! sends the browser back to it with a one-use code, and the app swaps that code and its PKCE
//! verifier for a session. The browser then lands on the server's page with how it ended.
//!
//! Nothing here is ever logged: the verifier, the state and the code stay in this module and the
//! request to the server.

use std::time::Duration;

use base64ct::{Base64UrlUnpadded, Encoding};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::error::{SyncError, SyncResult};

/// The longest request head the listener reads. A browser's is well under this.
const MAX_HEAD_BYTES: usize = 8 * 1024;
/// How long one connection may take to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(5);

// ---------- PKCE ---------- //

/// The secrets of one sign-in: the PKCE verifier (kept by the app), its S256 challenge (sent to
/// the browser) and the `state` that ties the browser's answer to this sign-in.
pub(crate) struct Pkce {
    verifier: Zeroizing<String>,
    challenge: String,
    state: String,
}

impl Pkce {
    /// Fresh values: a 32-byte verifier and a 16-byte state, base64url.
    pub fn generate() -> Self {
        let verifier = Zeroizing::new(Base64UrlUnpadded::encode_string(&random::<32>()));
        let challenge = Base64UrlUnpadded::encode_string(&Sha256::digest(verifier.as_bytes()));
        let state = Base64UrlUnpadded::encode_string(&random::<16>());
        Self { verifier, challenge, state }
    }

    /// The verifier, for the token request only.
    pub fn verifier(&self) -> &str {
        &self.verifier
    }

    /// The S256 challenge, for the sign-in page.
    pub fn challenge(&self) -> &str {
        &self.challenge
    }

    /// The state, for the sign-in page and to check the browser's answer.
    pub fn state(&self) -> &str {
        &self.state
    }
}

/// `N` random bytes from the OS.
fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the OS provides randomness");
    bytes
}

// ---------- Listener ---------- //

/// How long the browser's request is held while the app finishes signing in, before the page
/// says it couldn't. Finishing takes two quick requests to the server.
const FINISH_WAIT: Duration = Duration::from_secs(60);

/// How a sign-in ended, for the server page the browser lands on (`?result=…`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    SignedIn,
    Failed,
}

/// Tells the browser, which is waiting on the app, how the sign-in ended. Dropping it without
/// telling counts as failed.
pub(crate) struct Finish(oneshot::Sender<Outcome>);

impl Finish {
    /// Sends the browser to the server's page for `outcome`.
    pub fn send(self, outcome: Outcome) {
        let _ = self.0.send(outcome);
    }
}

/// What the browser brought back.
enum Answer {
    /// The code, and the browser waiting to hear how it went.
    Code(Zeroizing<String>, Finish),
    Denied,
}

/// The app's end of the redirect: one listener on `127.0.0.1` at a port the OS picks. It never
/// shows a page of its own: the browser goes back to the server's `/desktop-sign-in` page with the
/// result, so the last screen looks like the rest of signing in.
pub(crate) struct LoopbackListener {
    listener: TcpListener,
    redirect_uri: String,
    /// The server's sign-in page, where the browser lands once the app has finished.
    done_page: String,
}

impl LoopbackListener {
    /// Starts listening. `done_page` is the server's `/desktop-sign-in` page.
    pub async fn bind(done_page: String) -> SyncResult<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|_| SyncError::SignInListener)?;
        let port = listener.local_addr().map_err(|_| SyncError::SignInListener)?.port();
        Ok(Self { listener, redirect_uri: format!("http://127.0.0.1:{port}/callback"), done_page })
    }

    /// Where the server sends the browser back to.
    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    /// Waits for the browser to come back with this sign-in's `state`, and returns its code with
    /// the [`Finish`] that sends the browser on once the app is done. Other requests (a favicon,
    /// a stale tab from an earlier sign-in) are answered and otherwise ignored. Stops at `timeout`
    /// or when `cancel` fires.
    pub async fn wait_for_code(&self, state: &str, timeout: Duration, cancel: &CancellationToken) -> SyncResult<(Zeroizing<String>, Finish)> {
        let deadline = Instant::now() + timeout;
        let (answers, mut answered) = mpsc::channel::<Answer>(1);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return Err(SyncError::Cancelled),
                _ = tokio::time::sleep_until(deadline) => return Err(SyncError::SignInExpired),
                answer = answered.recv() => match answer {
                    Some(Answer::Code(code, finish)) => return Ok((code, finish)),
                    Some(Answer::Denied) => return Err(SyncError::SignInDenied),
                    None => {}
                },
                accepted = self.listener.accept() => {
                    // Each connection on its own task, so one that sends nothing can't hold up the rest
                    let Ok((socket, _)) = accepted else { continue };
                    let (answers, state, done_page) = (answers.clone(), state.to_string(), self.done_page.clone());
                    tokio::spawn(async move { handle(socket, &state, &done_page, &answers).await });
                }
            }
        }
    }
}

/// Reads one request, passes on what it brought for this sign-in, and sends the browser to the
/// server's page with how it ended.
async fn handle(mut socket: TcpStream, state: &str, done_page: &str, answers: &mpsc::Sender<Answer>) {
    // The request line is all that matters
    let Some(url) = tokio::time::timeout(READ_TIMEOUT, read_head(&mut socket)).await.ok().flatten().and_then(|head| request_url(&head)) else {
        return;
    };
    if url.path() != "/callback" {
        not_found(&mut socket).await;
        return;
    }

    // Only an answer carrying this sign-in's state counts
    let query = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    let result = if query("state").as_deref() != Some(state) {
        "ended"
    } else if query("error").is_some() {
        let _ = answers.send(Answer::Denied).await;
        "cancelled"
    } else if let Some(code) = query("code").filter(|code| !code.is_empty()) {
        // Hold the browser until the app has finished, so its page says how it really went
        let (finish, finished) = oneshot::channel();
        if answers.send(Answer::Code(Zeroizing::new(code), Finish(finish))).await.is_err() {
            "ended"
        } else {
            match tokio::time::timeout(FINISH_WAIT, finished).await {
                Ok(Ok(Outcome::SignedIn)) => "signed-in",
                _ => "failed",
            }
        }
    } else {
        "ended"
    };
    redirect(&mut socket, done_page, result).await;
}

/// The URL of a `GET` request head, or `None` for anything else.
fn request_url(head: &str) -> Option<url::Url> {
    let target = head.lines().next()?.strip_prefix("GET ")?.split(' ').next()?;
    url::Url::parse(&format!("http://127.0.0.1{target}")).ok()
}

/// Reads up to the end of the request head, or `None` when it's too long or the socket closes.
async fn read_head(socket: &mut TcpStream) -> Option<String> {
    let mut head = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 || head.len() + read > MAX_HEAD_BYTES {
            return None;
        }
        head.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(head).ok()
}

// ---------- Responses ---------- //

/// Sends the browser to the server's page with `result`. The address it came from carried a
/// code, so the next request sends no referrer, and nothing is cached.
async fn redirect(socket: &mut TcpStream, done_page: &str, result: &str) {
    let Ok(mut location) = url::Url::parse(done_page) else {
        return;
    };
    location.query_pairs_mut().append_pair("result", result);
    write(socket, &format!("HTTP/1.1 303 See Other\r\nLocation: {location}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n")).await;
}

/// Answers a request for anything but the callback.
async fn not_found(socket: &mut TcpStream) {
    write(socket, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
}

/// Writes a response and closes the connection.
async fn write(socket: &mut TcpStream, response: &str) {
    let _ = socket.write_all(response.as_bytes()).await;
    let _ = socket.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    const DONE: &str = "https://notes.example.com/desktop-sign-in";

    #[test]
    fn the_challenge_is_the_s256_of_the_verifier() {
        // RFC 7636 appendix B
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = Base64UrlUnpadded::encode_string(&Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");

        let pkce = Pkce::generate();
        assert_eq!(pkce.verifier().len(), 43);
        assert_eq!(pkce.challenge(), Base64UrlUnpadded::encode_string(&Sha256::digest(pkce.verifier().as_bytes())));
        assert_eq!(pkce.state().len(), 22);
        assert_ne!(Pkce::generate().state(), pkce.state());
    }

    /// Sends `path` to the listener as a browser would: the status and where it was sent.
    async fn visit(listener: &LoopbackListener, path: &str) -> (u16, Option<String>) {
        let base = listener.redirect_uri().trim_end_matches("/callback");
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let response = http.get(format!("{base}{path}")).send().await.unwrap();
        let location = response.headers().get("location").map(|l| l.to_str().unwrap().to_string());
        (response.status().as_u16(), location)
    }

    /// The server page for `result`.
    fn done(result: &str) -> Option<String> {
        Some(format!("{DONE}?result={result}"))
    }

    #[tokio::test]
    async fn takes_the_code_and_lands_the_browser_on_the_servers_page_once_signed_in() {
        let listener = LoopbackListener::bind(DONE.into()).await.unwrap();
        assert!(listener.redirect_uri().starts_with("http://127.0.0.1:"));
        let cancel = CancellationToken::new();
        let app = async {
            let (code, finish) = listener.wait_for_code("the-state", Duration::from_secs(5), &cancel).await.unwrap();
            assert_eq!(code.as_str(), "the-code");
            finish.send(Outcome::SignedIn);
        };
        let browser = async {
            // Strays first: another path, another sign-in's state, no code
            assert_eq!(visit(&listener, "/favicon.ico").await, (404, None));
            assert_eq!(visit(&listener, "/callback?code=x&state=other").await, (303, done("ended")));
            assert_eq!(visit(&listener, "/callback?state=the-state").await, (303, done("ended")));
            assert_eq!(visit(&listener, "/callback?code=the-code&state=the-state").await, (303, done("signed-in")));
        };
        tokio::join!(app, browser);
    }

    #[tokio::test]
    async fn the_page_says_it_failed_when_the_app_could_not_finish() {
        let listener = LoopbackListener::bind(DONE.into()).await.unwrap();
        let cancel = CancellationToken::new();
        let app = async {
            let (_, finish) = listener.wait_for_code("s", Duration::from_secs(5), &cancel).await.unwrap();
            drop(finish);
        };
        let (_, landed) = tokio::join!(app, visit(&listener, "/callback?code=c&state=s"));
        assert_eq!(landed, (303, done("failed")));
    }

    #[tokio::test]
    async fn a_cancel_in_the_browser_declines() {
        let listener = LoopbackListener::bind(DONE.into()).await.unwrap();
        let cancel = CancellationToken::new();
        let waiting = listener.wait_for_code("s", Duration::from_secs(5), &cancel);
        let browser = visit(&listener, "/callback?error=access_denied&state=s");
        let (result, landed) = tokio::join!(waiting, browser);
        assert!(matches!(result, Err(SyncError::SignInDenied)));
        assert_eq!(landed, (303, done("cancelled")));
    }

    #[tokio::test]
    async fn stops_when_cancelled_or_out_of_time() {
        let listener = LoopbackListener::bind(DONE.into()).await.unwrap();
        let cancel = CancellationToken::new();
        let quiet = TcpStream::connect(listener.redirect_uri().trim_start_matches("http://").trim_end_matches("/callback")).await.unwrap();
        let result = listener.wait_for_code("s", Duration::from_millis(50), &cancel).await;
        assert!(matches!(result, Err(SyncError::SignInExpired)), "a connection that sends nothing doesn't hold it up");
        drop(quiet);

        cancel.cancel();
        let result = listener.wait_for_code("s", Duration::from_secs(5), &cancel).await;
        assert!(matches!(result, Err(SyncError::Cancelled)));
    }
}
