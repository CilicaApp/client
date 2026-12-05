//! The wire format between the browser and the module, and the exported functions.
//!
//! A request is `op_len(u8) || op || count(u16) || count × (len(u32) || bytes)`; a reply is
//! `status(u8) || count(u16) || count × (len(u32) || bytes)`, where status 0 means the values are
//! the operation's results and 1 means the one value is an error code (ASCII, such as
//! `envelope`). Integers are big-endian.

use zeroize::Zeroize;

// ---------- Errors ---------- //

/// Why an operation failed, as a short code the browser maps to a message for people. Codes
/// never carry secret data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure(pub &'static str);

impl From<cilica_crypto::Error> for Failure {
    /// One code per construction, like the crypto crate's own error.
    fn from(error: cilica_crypto::Error) -> Self {
        use cilica_crypto::Error as E;
        Self(match error {
            E::Malformed => "malformed",
            E::UnsupportedVersion => "unsupported_version",
            E::InvalidPublicKey => "invalid_public_key",
            E::InvalidRecoveryKey => "recovery_typo",
            E::InvalidLinkSecret => "link_secret",
            E::Certificate => "certificate",
            E::AccountKeys => "account_keys",
            E::SpaceKeyGrant => "space_key_grant",
            E::EpochChain => "epoch_chain",
            E::LinkWrap => "link_wrap",
            E::Envelope => "envelope",
            E::Blob => "blob",
            E::BlobTooLarge => "blob_too_large",
            E::AccountRotation => "account_rotation",
            E::LinkCertificate => "link_certificate",
            E::MemberStatement => "member_statement",
            E::Roster => "roster",
            E::DeviceRemoval => "device_removal",
            E::Password => "password",
            E::PasswordEndorsement => "password_endorsement",
            E::TaskKey => "task_key",
        })
    }
}

/// The request didn't have the arguments the operation needs.
pub const BAD_REQUEST: Failure = Failure("bad_request");

/// What an operation returns.
pub type OpResult = Result<Vec<Vec<u8>>, Failure>;

// ---------- Reading requests ---------- //

/// The arguments of one request, read in order.
pub struct Args {
    values: Vec<Vec<u8>>,
    next: usize,
}

impl Args {
    /// Wraps already split arguments.
    pub fn new(values: Vec<Vec<u8>>) -> Self {
        Self { values, next: 0 }
    }

    /// The next argument as bytes.
    pub fn bytes(&mut self) -> Result<&[u8], Failure> {
        let value = self.values.get(self.next).ok_or(BAD_REQUEST)?;
        self.next += 1;
        Ok(value)
    }

    /// The next argument, which must be exactly `N` bytes.
    pub fn array<const N: usize>(&mut self) -> Result<[u8; N], Failure> {
        self.bytes()?.try_into().map_err(|_| BAD_REQUEST)
    }

    /// The next argument as a big-endian `u32`.
    pub fn u32(&mut self) -> Result<u32, Failure> {
        Ok(u32::from_be_bytes(self.array()?))
    }

    /// The next argument as a big-endian `u64`.
    pub fn u64(&mut self) -> Result<u64, Failure> {
        Ok(u64::from_be_bytes(self.array()?))
    }

    /// The next argument as one byte.
    pub fn u8(&mut self) -> Result<u8, Failure> {
        Ok(self.array::<1>()?[0])
    }

    /// The next argument as UTF-8 text.
    pub fn str(&mut self) -> Result<&str, Failure> {
        std::str::from_utf8(self.bytes()?).map_err(|_| BAD_REQUEST)
    }

    /// Every argument not read yet.
    pub fn rest(&mut self) -> &[Vec<u8>] {
        let rest = &self.values[self.next.min(self.values.len())..];
        self.next = self.values.len();
        rest
    }
}

impl Drop for Args {
    /// Arguments often hold keys: zero them once the operation is done.
    fn drop(&mut self) {
        for value in &mut self.values {
            value.zeroize();
        }
    }
}

/// Splits a request into its operation name and arguments.
pub fn parse_request(bytes: &[u8]) -> Result<(String, Vec<Vec<u8>>), Failure> {
    let mut reader = Reader { bytes, at: 0 };
    let op_len = usize::from(reader.take(1)?[0]);
    let op = std::str::from_utf8(reader.take(op_len)?).map_err(|_| BAD_REQUEST)?.to_string();
    let count = u16::from_be_bytes(reader.take(2)?.try_into().map_err(|_| BAD_REQUEST)?);
    let mut values = Vec::with_capacity(usize::from(count));
    for _ in 0..count {
        let len = u32::from_be_bytes(reader.take(4)?.try_into().map_err(|_| BAD_REQUEST)?);
        values.push(reader.take(len as usize)?.to_vec());
    }
    if reader.at != bytes.len() {
        return Err(BAD_REQUEST);
    }
    Ok((op, values))
}

/// A cursor over request bytes.
struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    /// The next `n` bytes.
    fn take(&mut self, n: usize) -> Result<&[u8], Failure> {
        let end = self.at.checked_add(n).filter(|end| *end <= self.bytes.len()).ok_or(BAD_REQUEST)?;
        let out = &self.bytes[self.at..end];
        self.at = end;
        Ok(out)
    }
}

// ---------- Writing replies ---------- //

/// Encodes an operation's outcome as a reply.
pub fn encode_reply(result: OpResult) -> Vec<u8> {
    let (status, mut values) = match result {
        Ok(values) => (0u8, values),
        Err(Failure(code)) => (1u8, vec![code.as_bytes().to_vec()]),
    };
    let size = 3 + values.iter().map(|value| 4 + value.len()).sum::<usize>();
    let mut out = Vec::with_capacity(size);
    out.push(status);
    out.extend_from_slice(&u16::try_from(values.len()).unwrap_or(u16::MAX).to_be_bytes());
    for value in &values {
        out.extend_from_slice(&u32::try_from(value.len()).unwrap_or(u32::MAX).to_be_bytes());
        out.extend_from_slice(value);
    }
    for value in &mut values {
        value.zeroize();
    }
    out
}
