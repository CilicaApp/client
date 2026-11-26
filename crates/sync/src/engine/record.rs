//! A record's content and how two versions merge (docs/proposals/server-plan.md §8, Records).
//!
//! Each field carries the clock it was written at, and merging keeps the newest value field by
//! field, so two devices editing different fields of the same note both keep their edit, and
//! the same field ends with the later one on every device. Deleting wins over editing: once a
//! row is deleted anywhere it stays deleted (deletes are rare, deliberate and cascade).
//!
//! What syncs is the [`Payload`], sealed in a record envelope. What this computer keeps is the
//! [`RecordState`]: the payload's fields plus a copy of what the local row held when sync last
//! wrote or read it, which tells a local edit (the row moved away from that copy) from a merge
//! that hasn't been written to the row yet.

use std::collections::BTreeMap;

use cilica_store::sync::{Fields, LocalRow};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::clock::{Clock, Hlc};

/// The payload format version.
const VERSION: u32 = 1;

// ---------- Payload ---------- //

/// A record as it travels, inside the encrypted envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Payload {
    pub v: u32,
    /// `note`, `person`, `setting`, …
    pub collection: String,
    /// The row's id in the app (or a fixed name such as `settings`).
    pub id: String,
    /// Each field's value and the clock it was written at.
    #[serde(default)]
    pub fields: BTreeMap<String, (Value, Hlc)>,
    /// When it was deleted, if it was.
    #[serde(default)]
    pub deleted: Option<Hlc>,
}

impl Payload {
    /// Whether this version knows the payload's format.
    pub fn is_supported(&self) -> bool {
        self.v == VERSION
    }
}

// ---------- State ---------- //

/// A record as this computer keeps it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct RecordState {
    #[serde(default)]
    pub fields: BTreeMap<String, (Value, Hlc)>,
    #[serde(default)]
    pub deleted: Option<Hlc>,
    /// What the local row held when sync last wrote or read it; `None` before it was seen here.
    #[serde(default)]
    pub local: Option<Fields>,
}

impl RecordState {
    /// Reads a stored state; a damaged one reads as empty, so the next capture or pull rebuilds it.
    pub fn parse(text: &str) -> Self {
        serde_json::from_str(text).unwrap_or_default()
    }

    /// The stored form.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// The payload to send for `collection` and `id`.
    pub fn payload(&self, collection: &str, id: &str) -> Payload {
        Payload { v: VERSION, collection: collection.into(), id: id.into(), fields: self.fields.clone(), deleted: self.deleted.clone() }
    }

    /// The merged values without their clocks: what the local row should hold, or `None` when
    /// deleted.
    pub fn values(&self) -> Option<Fields> {
        if self.deleted.is_some() {
            return None;
        }
        Some(self.fields.iter().map(|(name, (value, _))| (name.clone(), value.clone())).collect())
    }

    /// Whether the local row is behind the merged state, so the merge still has to be written.
    pub fn needs_writing(&self) -> bool {
        match (self.values(), &self.local) {
            (None, local) => local.is_some(),
            (Some(values), Some(local)) => values.iter().any(|(name, value)| local.get(name) != Some(value)),
            (Some(_), None) => true,
        }
    }

    /// Whether this state says the same as `payload` (ignoring the local copy).
    pub fn same_as(&self, payload: &Payload) -> bool {
        self.fields == payload.fields && self.deleted == payload.deleted
    }

    // ---------- Local changes ---------- //

    /// Takes in the local row as it is now. Fields that moved away from the local copy are local
    /// edits and get a new clock; a row that is gone is a delete. A row seen for the first time
    /// dates its fields from its own `stamp`, and its default values as old as possible, so
    /// values the account already has elsewhere aren't overwritten by a device that just joined.
    /// Returns whether anything changed that has to be sent.
    pub fn capture(&mut self, row: Option<LocalRow>, clock: &Clock) -> bool {
        // Deleted anywhere stays deleted
        if self.deleted.is_some() {
            self.local = row.map(|row| row.fields);
            return false;
        }
        let Some(row) = row else {
            // Gone here: a delete, unless the row never existed here (a live line replaced)
            if self.local.take().is_none() {
                return false;
            }
            self.deleted = Some(clock.now());
            return true;
        };

        // Which fields moved, and when: now, or for a row seen for the first time, its own date
        // (a default value as old as possible, so a computer that just joined never overrides
        // what the account chose)
        let first = self.local.is_none();
        let mut changed = false;
        for (name, value) in &row.fields {
            let moved = self.local.as_ref().is_none_or(|local| local.get(name) != Some(value));
            let same = self.fields.get(name).is_some_and(|(merged, _)| merged == value);
            if moved && !same {
                let at = if !first {
                    clock.now()
                } else if row.defaults.as_ref().is_some_and(|defaults| defaults.get(name) == Some(value)) {
                    Hlc::zero()
                } else {
                    row.stamp.as_deref().map_or_else(Hlc::first_sight, Hlc::at)
                };
                // A first sighting never goes back past what the account already holds
                if first && self.fields.get(name).is_some_and(|(_, held)| held >= &at) {
                    continue;
                }
                self.fields.insert(name.clone(), (value.clone(), at));
                changed = true;
            }
        }
        self.local = Some(row.fields);
        changed
    }

    // ---------- Merging ---------- //

    /// Merges another version in: per field the newer clock wins (ties go to the greater value,
    /// so every device picks the same), and a delete anywhere wins. Returns whether anything here
    /// changed.
    pub fn merge(&mut self, other: &Payload, clock: &Clock) -> bool {
        let before = (self.fields.clone(), self.deleted.clone());
        for (name, (value, at)) in &other.fields {
            clock.observe(at);
            let newer = match self.fields.get(name) {
                None => true,
                Some((mine, mine_at)) => at > mine_at || (at == mine_at && tiebreak(value) > tiebreak(mine)),
            };
            if newer {
                self.fields.insert(name.clone(), (value.clone(), at.clone()));
            }
        }
        if let Some(deleted) = &other.deleted {
            clock.observe(deleted);
            if self.deleted.as_ref().is_none_or(|mine| deleted > mine) {
                self.deleted = Some(deleted.clone());
            }
        }
        (self.fields.clone(), self.deleted.clone()) != before
    }

    /// The local row now holds the merged values.
    pub fn written(&mut self) {
        self.local = self.values();
    }
}

/// How two values written at the same clock are ordered, the same way on every device.
fn tiebreak(value: &Value) -> String {
    value.to_string()
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    fn row(value: Value) -> Option<LocalRow> {
        Some(LocalRow { fields: value.as_object().unwrap().clone(), stamp: None, defaults: None })
    }

    fn clock(n: u128) -> Clock {
        Clock::new(Uuid::from_u128(n << 96), "")
    }

    #[test]
    fn local_edits_get_new_clocks_and_deletes_win() {
        let clock = clock(1);
        let mut state = RecordState::default();
        assert!(state.capture(row(json!({ "title": "Plan", "position": 1 })), &clock));
        assert_eq!(state.fields["title"].1, Hlc::first_sight(), "first sight is older than any edit");
        assert!(!state.capture(row(json!({ "title": "Plan", "position": 1 })), &clock), "nothing moved");
        assert!(state.capture(row(json!({ "title": "Plans", "position": 1 })), &clock));
        assert!(state.fields["title"].1 > state.fields["position"].1);
        assert!(state.capture(None, &clock), "gone is a delete");
        assert!(state.deleted.is_some() && state.values().is_none());
        assert!(!state.capture(row(json!({ "title": "Back" })), &clock), "deleted stays deleted");
    }

    #[test]
    fn two_devices_editing_different_fields_both_keep_their_edit() {
        let (a, b) = (clock(1), clock(2));
        let mut base = RecordState::default();
        base.capture(row(json!({ "title": "Plan", "category_id": null })), &a);
        let mut on_a = base.clone();
        let mut on_b = base.clone();
        on_a.capture(row(json!({ "title": "Roadmap", "category_id": null })), &a);
        on_b.capture(row(json!({ "title": "Plan", "category_id": "c1" })), &b);

        // Each merges the other's payload, in either order: the same result
        let (pa, pb) = (on_a.payload("note", "n"), on_b.payload("note", "n"));
        assert!(on_a.merge(&pb, &a));
        assert!(on_b.merge(&pa, &b));
        assert_eq!(on_a.fields, on_b.fields);
        assert_eq!(on_a.values().unwrap(), json!({ "title": "Roadmap", "category_id": "c1" }).as_object().unwrap().clone());
        assert!(on_a.needs_writing(), "the merge isn't in the row yet");
        on_a.written();
        assert!(!on_a.needs_writing());

        // The same field: the later edit wins everywhere
        on_a.capture(row(json!({ "title": "A's", "category_id": "c1" })), &a);
        on_b.capture(row(json!({ "title": "B's", "category_id": "c1" })), &b);
        let (pa, pb) = (on_a.payload("note", "n"), on_b.payload("note", "n"));
        on_a.merge(&pb, &a);
        on_b.merge(&pa, &b);
        assert_eq!(on_a.fields, on_b.fields);
        assert_eq!(on_a.fields["title"].0, "B's");
    }

    #[test]
    fn an_unwritten_merge_is_not_mistaken_for_a_local_edit() {
        let clock = clock(1);
        let mut state = RecordState::default();
        state.capture(row(json!({ "title": "Old", "position": 1 })), &clock);
        state.written();
        let mut remote = state.clone();
        remote.capture(row(json!({ "title": "New", "position": 1 })), &clock);
        state.merge(&remote.payload("note", "n"), &clock);

        // Before the merge reaches the row, the person moves the note: only that is theirs
        assert!(state.capture(row(json!({ "title": "Old", "position": 2 })), &clock));
        assert_eq!(state.values().unwrap()["title"], "New");
        assert_eq!(state.values().unwrap()["position"], 2);
    }

    #[test]
    fn a_joining_device_does_not_overwrite_what_the_account_has() {
        let (a, b) = (clock(1), clock(2));
        let mut account = RecordState::default();
        account.capture(row(json!({ "/appearance/theme": "dark" })), &a);

        // A new device's defaults, seen for the first time, lose to the account's choice
        let mut joining = RecordState::default();
        let defaults = json!({ "/appearance/theme": "system" }).as_object().cloned();
        joining.capture(Some(LocalRow { fields: defaults.clone().unwrap(), stamp: None, defaults }), &b);
        joining.merge(&account.payload("setting", "settings"), &b);
        assert_eq!(joining.values().unwrap()["/appearance/theme"], "dark");
        assert!(joining.same_as(&account.payload("setting", "settings")));
    }

    #[test]
    fn states_round_trip_and_damage_reads_as_empty() {
        let clock = clock(3);
        let mut state = RecordState::default();
        state.capture(row(json!({ "name": "Ada", "voiceprint": "AQID" })), &clock);
        assert_eq!(RecordState::parse(&state.to_json()), state);
        assert_eq!(RecordState::parse("{not json"), RecordState::default());
        assert!(state.payload("person", "p").is_supported());
    }
}
