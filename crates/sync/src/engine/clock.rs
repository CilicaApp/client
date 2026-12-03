//! Hybrid logical clocks: wall time in milliseconds, a counter for changes within the same
//! millisecond (or while the wall clock is behind a clock already seen), and the device that
//! issued it. Readings compare as text, so the newest field value is simply the greatest string.

use std::sync::Mutex;

use cilica_domain::chrono;
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

/// One reading: 12 hex digits of Unix milliseconds, 4 of counter, 8 of device id.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub(crate) struct Hlc(String);

/// Readings arrive from other members of a space, so text that isn't one counts as
/// [`Hlc::zero`] rather than sorting above every real reading.
impl<'de> Deserialize<'de> for Hlc {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self::parse(&String::deserialize(deserializer)?))
    }
}

impl Hlc {
    /// Earlier than every real reading: what a row seen for the first time with no date of its
    /// own carries, so any value the account already has wins over it.
    pub fn zero() -> Self {
        Self::from_parts(0, 0, "00000000")
    }

    /// What a row seen for the first time carries for a value it chose (not a default) and with
    /// no date of its own: later than [`Hlc::zero`], earlier than any edit.
    pub fn first_sight() -> Self {
        Self::from_parts(1, 0, "00000000")
    }

    /// The reading for a moment given as RFC 3339 (a row's own `updated_at`), from no device.
    pub fn at(stamp: &str) -> Self {
        let ms = chrono::DateTime::parse_from_rfc3339(stamp).map(|t| u64::try_from(t.timestamp_millis()).unwrap_or(0)).unwrap_or(0);
        Self::from_parts(ms, 0, "00000000")
    }

    /// A reading from its parts.
    fn from_parts(ms: u64, counter: u32, node: &str) -> Self {
        Self(format!("{:012x}{:04x}{node}", ms.min(0xffff_ffff_ffff), counter.min(0xffff)))
    }

    /// The milliseconds and counter, or zeros for text that isn't a reading.
    fn parts(&self) -> (u64, u32) {
        let ms = self.0.get(..12).and_then(|h| u64::from_str_radix(h, 16).ok()).unwrap_or(0);
        let counter = self.0.get(12..16).and_then(|h| u32::from_str_radix(h, 16).ok()).unwrap_or(0);
        (ms, counter)
    }

    /// The text form.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Reads the text form back; anything malformed counts as [`Hlc::zero`].
    pub fn parse(text: &str) -> Self {
        let valid = text.len() == 24 && text.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
        if valid { Self(text.to_string()) } else { Self::zero() }
    }
}

/// Issues readings for one device, never going backwards, and moves past readings it sees from
/// other devices.
pub(crate) struct Clock {
    /// The newest (milliseconds, counter) issued or seen.
    last: Mutex<(u64, u32)>,
    /// The first eight hex digits of this device's id.
    node: String,
}

impl Clock {
    /// A clock for `device` that carries on after `last` (kept in the database).
    pub fn new(device: Uuid, last: &str) -> Self {
        let node = device.simple().to_string()[..8].to_string();
        Self { last: Mutex::new(Hlc::parse(last).parts()), node }
    }

    /// A new reading, later than every reading issued or seen so far.
    pub fn now(&self) -> Hlc {
        let wall = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0);
        let mut last = self.last.lock().unwrap_or_else(|p| p.into_inner());
        *last = if wall > last.0 { (wall, 0) } else { (last.0, last.1 + 1) };
        Hlc::from_parts(last.0, last.1, &self.node)
    }

    /// Moves past a reading from elsewhere.
    pub fn observe(&self, seen: &Hlc) {
        let parts = seen.parts();
        let mut last = self.last.lock().unwrap_or_else(|p| p.into_inner());
        if parts > *last {
            *last = parts;
        }
    }

    /// The newest reading issued or seen, to keep.
    pub fn last(&self) -> Hlc {
        let last = *self.last.lock().unwrap_or_else(|p| p.into_inner());
        Hlc::from_parts(last.0, last.1, &self.node)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readings_only_go_forward_and_compare_as_text() {
        let clock = Clock::new(Uuid::from_u128(0xabcd_ef01_0000_0000_0000_0000_0000_0000), "");
        let a = clock.now();
        let b = clock.now();
        assert!(b > a);
        assert!(a > Hlc::zero());
        assert!(a.as_str().ends_with("abcdef01"));

        // A reading from a device whose clock runs ahead pulls this one along
        let ahead = Hlc::from_parts(u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap() + 60_000, 3, "11111111");
        clock.observe(&ahead);
        let c = clock.now();
        assert!(c > ahead && c.as_str().ends_with("abcdef01"));

        // Kept and restored
        let restored = Clock::new(Uuid::nil(), clock.last().as_str());
        assert!(restored.now() > c);
    }

    #[test]
    fn row_dates_and_bad_text_read_as_readings() {
        assert!(Hlc::at("2026-11-20T10:00:00.000000Z") > Hlc::zero());
        assert!(Hlc::at("2026-11-21T10:00:00Z") > Hlc::at("2026-11-20T10:00:00Z"));
        assert_eq!(Hlc::at("yesterday"), Hlc::zero());
        assert_eq!(Hlc::parse("not a clock"), Hlc::zero());
        let real = Hlc::from_parts(5, 1, "abcdef01");
        assert_eq!(Hlc::parse(real.as_str()), real);

        // Records from other devices are read the same way
        let sent: Hlc = serde_json::from_str("\"zzzz\"").unwrap();
        assert_eq!(sent, Hlc::zero());
        let sent: Hlc = serde_json::from_str(&format!("\"{}\"", real.as_str())).unwrap();
        assert_eq!(sent, real);
    }
}
