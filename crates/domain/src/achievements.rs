//! Achievements (Settings › Achievements) and the count of audio transcribed on this computer
//! (Settings › Transcription). Both are counted on this computer from its own notes and
//! meetings; nothing here is synced or sent anywhere.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::Timestamp;

/// Every achievement there is. The UI owns each one's name, picture and wording.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AchievementId {
    /// Wrote a note.
    FirstNote,
    /// Wrote 100 notes.
    Hundred,
    /// Wrote 10,000 words in one month.
    TenThousandWords,
    /// Linked 50 notes together.
    JoinedUp,
    /// Sat through a 3 hour meeting.
    Marathon,
    /// Spoke for under a fifth of a meeting.
    GoodListener,
    /// Recorded a meeting with 8 people.
    FullHouse,
    /// A week of meetings with an empty swear jar.
    CleanWeek,
    /// Transcribed 100 hours on this computer.
    OffTheRecord,
    /// Wrote after midnight on 10 nights.
    NightOwl,
    /// Wrote before 6 am on 10 mornings.
    EarlyBird,
    /// Used Cilica for a year.
    YearIn,
}

impl AchievementId {
    /// Every achievement, in the order Settings lists them.
    pub const ALL: [AchievementId; 12] = [
        AchievementId::FirstNote,
        AchievementId::Hundred,
        AchievementId::TenThousandWords,
        AchievementId::JoinedUp,
        AchievementId::Marathon,
        AchievementId::GoodListener,
        AchievementId::FullHouse,
        AchievementId::CleanWeek,
        AchievementId::OffTheRecord,
        AchievementId::NightOwl,
        AchievementId::EarlyBird,
        AchievementId::YearIn,
    ];

    /// The name it is stored under: the same word the UI gets.
    pub fn key(self) -> &'static str {
        match self {
            AchievementId::FirstNote => "first_note",
            AchievementId::Hundred => "hundred",
            AchievementId::TenThousandWords => "ten_thousand_words",
            AchievementId::JoinedUp => "joined_up",
            AchievementId::Marathon => "marathon",
            AchievementId::GoodListener => "good_listener",
            AchievementId::FullHouse => "full_house",
            AchievementId::CleanWeek => "clean_week",
            AchievementId::OffTheRecord => "off_the_record",
            AchievementId::NightOwl => "night_owl",
            AchievementId::EarlyBird => "early_bird",
            AchievementId::YearIn => "year_in",
        }
    }

    /// The achievement stored under `key`, if this build still has it.
    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|id| id.key() == key)
    }

    /// Which shelf it sits on in Settings.
    pub fn group(self) -> AchievementGroup {
        match self {
            AchievementId::FirstNote | AchievementId::Hundred | AchievementId::TenThousandWords | AchievementId::JoinedUp => AchievementGroup::Writing,
            AchievementId::Marathon
            | AchievementId::GoodListener
            | AchievementId::FullHouse
            | AchievementId::CleanWeek
            | AchievementId::OffTheRecord => AchievementGroup::Meetings,
            AchievementId::NightOwl | AchievementId::EarlyBird | AchievementId::YearIn => AchievementGroup::Time,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AchievementGroup {
    Writing,
    Meetings,
    Time,
}

/// One achievement as Settings shows it: earned with its date, or how far along it is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct Achievement {
    pub id: AchievementId,
    pub group: AchievementGroup,
    /// When it was earned; `None` while it is still ahead.
    pub earned_at: Option<Timestamp>,
    /// Earned and not yet shown as a toast.
    pub unseen: bool,
    /// How far along it is, in the achievement's own unit (notes, nights, minutes, links, words,
    /// hours, people, days; for Good listener the smallest share of a meeting spoken so far, in
    /// percent). `None` when there is nothing to count yet.
    pub current: Option<u32>,
    /// What `current` has to reach (for Good listener, get under).
    pub target: u32,
}

/// Settings › Achievements.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct AchievementSettings {
    /// Show a toast when one is earned. Off keeps the shelf and stays quiet.
    pub toasts: bool,
}

impl Default for AchievementSettings {
    fn default() -> Self {
        Self { toasts: true }
    }
}

/// How much audio this computer has turned into text, for Settings › Transcription.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
pub struct TranscriptionTotals {
    /// Minutes transcribed on this computer.
    pub local_minutes: u32,
    /// Minutes a cloud service transcribed.
    pub cloud_minutes: u32,
    /// Minutes recorded before Cilica kept count, when it can't tell which engine did them.
    pub unknown_minutes: u32,
    /// True only when no audio has gone to a service and none can now: nothing counted as cloud
    /// or unknown, and the engine in use is the one on this computer.
    pub nothing_sent: bool,
}
