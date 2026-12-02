//! About this note: what a note's own history says about it, shown in a section at its foot.
//! Counted from saved versions, the link index and the transcript; no model, nothing guessed.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::{Id, NoteKind, Timestamp};

/// Everything the section shows for one note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NoteAbout {
    pub note_id: Id,
    pub kind: NoteKind,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
    /// Words in the body now.
    pub words: u32,
    /// Notes this one links to.
    pub links_out: u32,
    /// Notes that link here.
    pub links_in: u32,
    /// How a written note came to be. None for a meeting note.
    pub written: Option<WrittenAbout>,
    /// What the transcript says about a meeting. None without a transcript.
    pub meeting: Option<MeetingAbout>,
}

/// A written note's history, from its saved versions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct WrittenAbout {
    /// Calendar days from the first write to the last, local time, counting both.
    pub days: u32,
    /// Times you sat down to it (writes more than half an hour apart). None when older versions
    /// have been pruned, so the count would be short.
    pub sittings: Option<u32>,
    /// When each sitting began, oldest first. Empty when `sittings` is None.
    pub sitting_starts: Vec<Timestamp>,
    /// Your writes per hour of the day, local time, midnight first. Always 24 long.
    pub hours: Vec<u32>,
    /// The body's size at each saved version, oldest first, ending with now. Empty with fewer
    /// than three points: not enough to draw.
    pub growth: Vec<GrowthPoint>,
    /// Words in the note now that came from your writes, and from Cilica's.
    pub your_words: u32,
    pub cilica_words: u32,
    /// The largest single gain and the largest single cut between two versions.
    pub biggest_jump: Option<GrowthChange>,
    pub biggest_cut: Option<GrowthChange>,
    /// The local day the note grew most, when it was written on more than one.
    pub biggest_day: Option<BiggestDay>,
    /// The lines changed in the most versions, most first. At most three.
    pub rewritten: Vec<RewrittenLine>,
    /// True when the oldest versions have been pruned: the history starts later than the note.
    pub history_trimmed: bool,
}

/// The note's size at one moment, split by who the words came from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct GrowthPoint {
    pub at: Timestamp,
    pub yours: u32,
    pub cilica: u32,
}

/// A gain or a cut between two versions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct GrowthChange {
    pub at: Timestamp,
    pub words: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct BiggestDay {
    /// Local date, `YYYY-MM-DD`.
    pub day: String,
    /// Words added that day.
    pub words: u32,
}

/// A line of the note as it reads now, and how many saved versions hold a different wording of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct RewrittenLine {
    pub text: String,
    /// Wordings seen, the current one included.
    pub versions: u32,
}

/// A meeting, from its transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct MeetingAbout {
    pub started_at: Option<Timestamp>,
    pub duration_ms: Option<u32>,
    /// People who said something.
    pub people: u32,
    pub words_spoken: u32,
    /// Questions asked, counted by question marks.
    pub questions: u32,
    /// Who spoke, most first.
    pub speakers: Vec<AboutSpeaker>,
    pub longest_silence: Option<AboutSilence>,
    pub longest_turn: Option<AboutTurn>,
}

/// One person's speech across a meeting.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AboutSpeaker {
    pub name: String,
    /// 1..=8, the `speaker-N` colour.
    pub color_index: u8,
    pub is_self: bool,
    /// Time spent speaking.
    pub ms: u32,
    /// Speaking time in each slice of the meeting, first slice first. Every speaker has the same
    /// number of slices.
    pub bins: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AboutSilence {
    pub gap_ms: u32,
    /// Where the silence starts.
    pub at_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AboutTurn {
    pub name: String,
    pub color_index: u8,
    pub is_self: bool,
    pub ms: u32,
    /// Where the turn starts.
    pub at_ms: u32,
}
