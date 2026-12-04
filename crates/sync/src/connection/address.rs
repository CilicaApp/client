//! Server addresses as people type them: `example.com`, `https://notes.example.com:8443`,
//! `http://localhost:8080`. Normalised to one form so the same server is always the same string.

use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr};

use url::{Host, Url};

use crate::error::{SyncError, SyncResult};

/// A checked server address: `https`, or `http` on this computer only, with no user name,
/// password, query or fragment, and no trailing slash. A path is kept, for servers behind a
/// proxy at `https://example.com/cilica`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerAddress {
    url: Url,
}

impl ServerAddress {
    /// Checks and normalises what the person typed. A bare host gets `https://`, except one on
    /// this computer (`localhost:8080`), which gets `http://` as a local server almost always has.
    pub fn parse(input: &str) -> SyncResult<Self> {
        // Empty input and a missing scheme
        let input = input.trim();
        if input.is_empty() {
            return Err(SyncError::InvalidAddress("Enter your server's address, like notes.example.com.".into()));
        }
        let with_scheme = if input.contains("://") { input.to_string() } else { format!("https://{input}") };
        let mut url = Url::parse(&with_scheme).map_err(|_| SyncError::InvalidAddress(format!("“{input}” isn't a web address. Check it and try again.")))?;

        // A bare address on this computer is a local server without TLS
        if !input.contains("://") && url.host().is_some_and(|host| is_this_computer(&host)) {
            let _ = url.set_scheme("http");
        }

        // Scheme, host and credentials
        if !matches!(url.scheme(), "https" | "http") {
            return Err(SyncError::InvalidAddress("Use an address that starts with https://.".into()));
        }
        let Some(host) = url.host() else {
            return Err(SyncError::InvalidAddress(format!("“{input}” has no server name in it. Check it and try again.")));
        };
        if url.scheme() == "http" && !is_this_computer(&host) {
            return Err(SyncError::InvalidAddress(
                "Use https:// for this server. Cilica only connects without encryption to a server on this computer, so nobody can read your sign-in on the way.".into(),
            ));
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(SyncError::InvalidAddress("Leave the user name and password out of the address. Cilica asks for them next.".into()));
        }

        // Normalise: no query, fragment or trailing slash
        url.set_query(None);
        url.set_fragment(None);
        let path = url.path().trim_end_matches('/').to_string();
        url.set_path(&path);
        Ok(Self { url })
    }

    /// The address as stored and shown: `https://example.com`.
    pub fn as_str(&self) -> &str {
        self.url.as_str().trim_end_matches('/')
    }

    /// The host, for messages ("Cilica could not reach example.com").
    pub fn host(&self) -> String {
        match self.url.port() {
            Some(port) => format!("{}:{port}", self.url.host_str().unwrap_or_default()),
            None => self.url.host_str().unwrap_or_default().to_string(),
        }
    }

    /// The address's origin, `https://example.com:8443`, as a browser would send it.
    pub fn origin(&self) -> String {
        self.url.origin().ascii_serialization()
    }

    /// An endpoint under this address: `endpoint("/api/v1/me")`.
    pub fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.as_str())
    }

    /// Whether a link the server sent is safe to open: `https`, or `http` on this computer.
    pub fn is_safe_link(link: &str) -> bool {
        match Url::parse(link) {
            Ok(url) => match url.scheme() {
                "https" => url.host().is_some(),
                "http" => url.host().is_some_and(|host| is_this_computer(&host)),
                _ => false,
            },
            Err(_) => false,
        }
    }
}

impl fmt::Display for ServerAddress {
    /// Writes the normalised address.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// `localhost` (or a `.localhost` name), 127.0.0.1 or ::1: traffic that never leaves the computer.
fn is_this_computer(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(name) => *name == "localhost" || name.ends_with(".localhost"),
        Host::Ipv4(ip) => *ip == Ipv4Addr::LOCALHOST,
        Host::Ipv6(ip) => *ip == Ipv6Addr::LOCALHOST,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The normalised form of `input`, or the message people would see.
    fn parse(input: &str) -> Result<String, String> {
        ServerAddress::parse(input).map(|a| a.to_string()).map_err(|e| e.to_string())
    }

    #[test]
    fn a_bare_host_gets_https() {
        assert_eq!(parse("example.com").unwrap(), "https://example.com");
        assert_eq!(parse("  Notes.Example.com/  ").unwrap(), "https://notes.example.com");
        assert_eq!(parse("example.com:8443").unwrap(), "https://example.com:8443");
    }

    #[test]
    fn keeps_a_path_but_drops_query_fragment_and_default_port() {
        assert_eq!(parse("https://example.com:443/cilica/?x=1#top").unwrap(), "https://example.com/cilica");
    }

    #[test]
    fn http_only_on_this_computer() {
        assert_eq!(parse("http://localhost:8080").unwrap(), "http://localhost:8080");
        assert_eq!(parse("http://127.0.0.1:8080/").unwrap(), "http://127.0.0.1:8080");
        assert_eq!(parse("http://[::1]:8080").unwrap(), "http://[::1]:8080");
        assert_eq!(parse("http://cilica.localhost").unwrap(), "http://cilica.localhost");
        assert_eq!(parse("localhost:8080").unwrap(), "http://localhost:8080");
        assert_eq!(parse("https://localhost:8443").unwrap(), "https://localhost:8443");
        let refused = parse("http://example.com").unwrap_err();
        assert!(refused.contains("https://"), "{refused}");
        assert!(parse("http://192.168.1.4").is_err());
        assert!(parse("http://localhost.example.com").is_err());
    }

    #[test]
    fn refuses_other_schemes_credentials_and_nonsense() {
        assert!(parse("").unwrap_err().contains("Enter your server's address"));
        assert!(parse("ftp://example.com").unwrap_err().contains("https://"));
        assert!(parse("https://me:secret@example.com").unwrap_err().contains("user name and password"));
        assert!(parse("https://exa mple.com").is_err());
    }

    #[test]
    fn builds_endpoints_and_names_the_host() {
        let address = ServerAddress::parse("https://example.com:8443/base").unwrap();
        assert_eq!(address.endpoint("/.well-known/cilica"), "https://example.com:8443/base/.well-known/cilica");
        assert_eq!(address.host(), "example.com:8443");
    }

    #[test]
    fn only_web_links_on_safe_hosts_are_opened() {
        assert!(ServerAddress::is_safe_link("https://billing.example.com/plans"));
        assert!(ServerAddress::is_safe_link("http://localhost:3000/device"));
        assert!(!ServerAddress::is_safe_link("http://example.com/device"));
        assert!(!ServerAddress::is_safe_link("javascript:alert(1)"));
        assert!(!ServerAddress::is_safe_link("file:///etc/passwd"));
    }
}
