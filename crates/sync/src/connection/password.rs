//! Signing in with a password, without the password ever leaving this computer (crypto.md §20).
//!
//! The server runs OPAQUE: `/api/auth/opaque/login` and `/opaque/login/finish` prove the person
//! knows the password and give a single-use proof, which Better Auth's own `/sign-in/email` takes
//! in the password's place. Two-factor works as it does in the browser: the sign-in answers with
//! a short-lived signed cookie, sent back with the code.

use std::fmt;

use base64ct::{Base64UrlUnpadded, Encoding};
use cilica_crypto::{PasswordLogin, PasswordSecret};
use reqwest::{RequestBuilder, Response, StatusCode, header};
use serde::Deserialize;
use serde_json::json;

use super::client::{ServerClient, SessionToken};
use crate::error::{SyncError, SyncResult};

/// The name Better Auth gives the two-factor cookie, after any `__Secure-` prefix.
const TWO_FACTOR_COOKIE: &str = "cilica.two_factor";

/// Better Auth's codes for a refused password or proof.
const WRONG_PASSWORD_CODES: [&str; 2] = ["INVALID_EMAIL_OR_PASSWORD", "INVALID_PASSWORD"];

// ---------- Types ---------- //

/// A login in progress on the server: `POST /api/auth/opaque/login`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginStartWire {
    pub login_id: String,
    pub login_response: String,
}

/// `POST /api/auth/opaque/login/finish`.
#[derive(Deserialize)]
struct ProofWire {
    proof: String,
}

/// What `/sign-in/email` and the two-factor checks answer.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignInWire {
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    two_factor_redirect: bool,
}

/// The signed cookie that carries a sign-in through its two-factor step. Never printed.
#[derive(Clone)]
pub(crate) struct TwoFactorCookie(String);

impl fmt::Debug for TwoFactorCookie {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TwoFactorCookie(…)")
    }
}

/// How a password sign-in came out on the server.
#[derive(Debug)]
pub(crate) enum PasswordSession {
    /// Signed in.
    SignedIn(SessionToken),
    /// The account uses two-factor: a code must follow, with this cookie, within 10 minutes.
    NeedsCode(TwoFactorCookie),
}

/// Which kind of code finishes the two-factor step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CodeKind {
    /// Six digits from an authenticator app.
    Authenticator,
    /// One of the backup codes saved when two-factor was turned on.
    Backup,
}

// ---------- Requests ---------- //

impl ServerClient {
    /// Proves `password` for `email` with OPAQUE: returns the single-use proof `/sign-in/email`
    /// takes, and the password's secret, which unlocks the account's notes (crypto.md §20). A
    /// wrong password, or an email with no account, fails with [`SyncError::WrongPassword`].
    pub(crate) async fn prove_password(&self, email: &str, password: &str) -> SyncResult<(String, PasswordSecret)> {
        // The blinded password goes to the server
        let (login, request) = PasswordLogin::start(password).map_err(|_| SyncError::WrongPassword)?;
        let (login_id, response) = self.start_password_login(email, &request).await?;

        // Finishing runs Argon2 over 64 MiB, so it runs off the async threads
        let finished = tokio::task::spawn_blocking(move || login.finish(&response))
            .await
            .map_err(|_| self.unexpected())?;
        let (finalization, secret) = finished.map_err(|_| SyncError::WrongPassword)?;

        // The server checks the finalization and answers with the proof
        let proof = self.finish_password_login(&login_id, &finalization).await?;
        Ok((proof, secret))
    }

    /// Starts an OPAQUE login for `email` with the client's request. Unknown emails get an answer
    /// of the same shape, which then fails to finish.
    async fn start_password_login(&self, email: &str, request: &[u8]) -> SyncResult<(String, Vec<u8>)> {
        let body = json!({ "email": email, "startLoginRequest": Base64UrlUnpadded::encode_string(request) });
        let response = self.send(self.auth_post("/api/auth/opaque/login", &body)).await?;
        let wire: LoginStartWire = self.read_password(response).await?;
        let login_response = Base64UrlUnpadded::decode_vec(&wire.login_response).map_err(|_| self.unexpected())?;
        Ok((wire.login_id, login_response))
    }

    /// Finishes the login with the client's finalization; the answer is a single-use proof that
    /// the password was right.
    async fn finish_password_login(&self, login_id: &str, finalization: &[u8]) -> SyncResult<String> {
        let body = json!({ "loginId": login_id, "finishLoginRequest": Base64UrlUnpadded::encode_string(finalization) });
        let response = self.send(self.auth_post("/api/auth/opaque/login/finish", &body)).await?;
        let wire: ProofWire = self.read_password(response).await?;
        Ok(wire.proof)
    }

    /// Signs in with the proof in the password's place. The server answers with a session, or
    /// asks for a two-factor code.
    pub(crate) async fn sign_in_with_proof(&self, email: &str, proof: &str) -> SyncResult<PasswordSession> {
        let body = json!({ "email": email, "password": proof });
        let response = self.send(self.auth_post("/api/auth/sign-in/email", &body)).await?;
        let header_token = session_header(&response);
        let cookie = two_factor_cookie(&response);
        let wire: SignInWire = self.read_password(response).await?;

        // Two-factor first: Better Auth also names a session it already deleted in the header
        if wire.two_factor_redirect {
            let cookie = cookie.ok_or_else(|| self.unexpected())?;
            return Ok(PasswordSession::NeedsCode(cookie));
        }
        let token = wire.token.or(header_token).ok_or_else(|| self.unexpected())?;
        Ok(PasswordSession::SignedIn(SessionToken::new(token)))
    }

    /// Finishes a sign-in's two-factor step with `code`. Better Auth checks the origin of
    /// requests that carry a cookie, so this says it comes from the server's own origin.
    pub(crate) async fn verify_two_factor(&self, cookie: &TwoFactorCookie, kind: CodeKind, code: &str) -> SyncResult<SessionToken> {
        let path = match kind {
            CodeKind::Authenticator => "/api/auth/two-factor/verify-totp",
            CodeKind::Backup => "/api/auth/two-factor/verify-backup-code",
        };
        let request = self
            .auth_post(path, &json!({ "code": code.trim() }))
            .header(header::COOKIE, &cookie.0)
            .header(header::ORIGIN, self.address().origin());
        let response = self.send(request).await?;
        let header_token = session_header(&response);
        if response.status() == StatusCode::UNAUTHORIZED {
            let failure = self.failure_body(response).await;
            return Err(match failure.as_deref() {
                Some(code) if code.contains("COOKIE") => SyncError::TwoFactorExpired,
                _ => SyncError::WrongCode,
            });
        }
        let wire: SignInWire = self.read_password(response).await?;
        let token = wire.token.or(header_token).ok_or_else(|| self.unexpected())?;
        Ok(SessionToken::new(token))
    }

    // ---------- Helpers ---------- //

    /// A JSON POST to one of Better Auth's routes, with no session.
    fn auth_post(&self, path: &str, body: &serde_json::Value) -> RequestBuilder {
        self.http.post(self.address().endpoint(path)).json(body)
    }

    /// Reads an answer to a password call: a 401 or a refused password is a wrong password (not
    /// an ended session), an unconfirmed email says so, anything else is the server's own words.
    async fn read_password<T: serde::de::DeserializeOwned>(&self, response: Response) -> SyncResult<T> {
        let status = response.status();
        if status.is_success() {
            return response.json().await.map_err(|_| self.unexpected());
        }
        if status == StatusCode::UNAUTHORIZED {
            return Err(SyncError::WrongPassword);
        }
        let error = self.failure(response).await;
        Err(match &error {
            SyncError::Server { code: Some(code), .. } if code == "EMAIL_NOT_VERIFIED" => SyncError::EmailNotConfirmed,
            SyncError::Server { code: Some(code), .. } if WRONG_PASSWORD_CODES.contains(&code.as_str()) => SyncError::WrongPassword,
            _ => error,
        })
    }

    /// The machine-readable code of a failed response, if it has one.
    async fn failure_body(&self, response: Response) -> Option<String> {
        let bytes = response.bytes().await.ok()?;
        let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        value.get("code").and_then(|code| code.as_str()).map(str::to_string)
    }
}

/// The session token the bearer plugin puts in `set-auth-token`, when it does.
fn session_header(response: &Response) -> Option<String> {
    response.headers().get("set-auth-token").and_then(|value| value.to_str().ok()).map(str::to_string)
}

/// The two-factor cookie from the answer's `Set-Cookie` headers, as `name=value` to send back.
fn two_factor_cookie(response: &Response) -> Option<TwoFactorCookie> {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|value| value.split(';').next())
        .find(|pair| pair.split_once('=').is_some_and(|(name, value)| name.trim_start_matches("__Secure-") == TWO_FACTOR_COOKIE && !value.is_empty()))
        .map(|pair| TwoFactorCookie(pair.to_string()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::connection::ServerAddress;
    use crate::testing::{MockServer, Reply};

    fn client(server: &MockServer) -> ServerClient {
        ServerClient::new(ServerAddress::parse(&server.url).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_refused_password_is_a_wrong_password_not_an_ended_session() {
        let server = MockServer::start(|_| Reply::json(401, json!({ "code": "INVALID_EMAIL_OR_PASSWORD", "message": "Invalid email or password" }))).await;
        let error = client(&server).finish_password_login("login", &[1, 2]).await.unwrap_err();
        assert!(matches!(error, SyncError::WrongPassword), "{error:?}");
    }

    #[tokio::test]
    async fn an_unconfirmed_email_says_so() {
        let server = MockServer::start(|_| Reply::json(403, json!({ "code": "EMAIL_NOT_VERIFIED", "message": "Email not verified" }))).await;
        let error = client(&server).sign_in_with_proof("ada@example.com", "proof").await.unwrap_err();
        assert!(matches!(error, SyncError::EmailNotConfirmed), "{error:?}");
    }

    #[tokio::test]
    async fn two_factor_keeps_the_cookie_and_sends_it_back_with_the_code() {
        let server = MockServer::start(|request| match request.path.as_str() {
            "/api/auth/sign-in/email" => Reply {
                status: 200,
                headers: vec![
                    ("content-type".into(), "application/json".into()),
                    ("set-cookie".into(), "cilica.two_factor=signed.value; Max-Age=600; Path=/; HttpOnly".into()),
                    // Better Auth names the session it made and deleted; it must not be kept
                    ("set-auth-token".into(), "deleted-session".into()),
                ],
                body: json!({ "twoFactorRedirect": true, "twoFactorMethods": ["totp"] }).to_string().into_bytes(),
            },
            _ => Reply::json(200, json!({ "token": "session-token" })),
        })
        .await;
        let client = client(&server);
        let PasswordSession::NeedsCode(cookie) = client.sign_in_with_proof("ada@example.com", "proof").await.unwrap() else {
            panic!("expected a two-factor step");
        };
        let token = client.verify_two_factor(&cookie, CodeKind::Authenticator, " 123456 ").await.unwrap();
        assert_eq!(token.expose(), "session-token");
        let verify = &server.requests()[1];
        assert_eq!(verify.path, "/api/auth/two-factor/verify-totp");
        assert_eq!(verify.header("cookie"), Some("cilica.two_factor=signed.value"));
        assert!(verify.header("origin").is_some());
        assert_eq!(format!("{cookie:?}"), "TwoFactorCookie(…)");
    }

    #[tokio::test]
    async fn a_wrong_code_is_said_plainly() {
        let server = MockServer::start(|_| Reply::json(401, json!({ "code": "INVALID_CODE", "message": "Invalid code" }))).await;
        let cookie = TwoFactorCookie("cilica.two_factor=x".into());
        let error = client(&server).verify_two_factor(&cookie, CodeKind::Backup, "abc").await.unwrap_err();
        assert!(matches!(error, SyncError::WrongCode), "{error:?}");
        assert_eq!(server.requests()[0].path, "/api/auth/two-factor/verify-backup-code");
    }
}
