//! Achievements (Settings › Achievements) and the count of audio transcribed on this computer
//! (Settings › Transcription). Both are counted on this computer from its own notes and
//! meetings; nothing here is synced or sent anywhere.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::Timestamp;

/// Declares every achievement once: its id, the name it is stored under (the same word the UI
/// gets), its shelf and, for a step on a ladder, which ladder. Listed in the order Settings shows
/// them, each ladder's steps from the first to the last.
macro_rules! achievements {
    ($($(#[$doc:meta])* $id:ident = $key:literal, $group:ident $(, $ladder:ident)?;)+) => {
        /// Every achievement there is. The UI owns each one's name, picture and wording.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
        #[serde(rename_all = "snake_case")]
        pub enum AchievementId {
            $($(#[$doc])* $id,)+
        }

        impl AchievementId {
            /// Every achievement, in the order Settings lists them.
            pub const ALL: &[AchievementId] = &[$(AchievementId::$id,)+];

            /// The name it is stored under: the same word the UI gets.
            pub fn key(self) -> &'static str {
                match self {
                    $(AchievementId::$id => $key,)+
                }
            }

            /// Which shelf it sits on in Settings.
            pub fn group(self) -> AchievementGroup {
                match self {
                    $(AchievementId::$id => AchievementGroup::$group,)+
                }
            }

            /// The ladder it is a step of, if it is one.
            pub fn ladder(self) -> Option<AchievementLadder> {
                match self {
                    $(AchievementId::$id => achievements!(@ladder $($ladder)?),)+
                }
            }
        }
    };
    (@ladder) => { None };
    (@ladder $ladder:ident) => { Some(AchievementLadder::$ladder) };
}

achievements! {
    // ── Writing ──
    /// Wrote a note.
    FirstNote = "first_note", Writing, Notes;
    /// Wrote 10 notes.
    DoubleDigits = "double_digits", Writing, Notes;
    /// Wrote 50 notes.
    Fifty = "fifty", Writing, Notes;
    /// Wrote 100 notes.
    Hundred = "hundred", Writing, Notes;
    /// Wrote 250 notes.
    Shelf = "shelf", Writing, Notes;
    /// Wrote 500 notes.
    Bookcase = "bookcase", Writing, Notes;
    /// Wrote 1,000 notes.
    Library = "library", Writing, Notes;
    /// Wrote 2,500 notes.
    Archive = "archive", Writing, Notes;
    /// Wrote 5,000 notes.
    TheStacks = "the_stacks", Writing, Notes;
    /// Wrote 10,000 notes.
    TenThousandNotes = "ten_thousand_notes", Writing, Notes;
    /// 10,000 words across your notes.
    ShortStory = "short_story", Writing, Words;
    /// 50,000 words across your notes.
    NovelLength = "novel_length", Writing, Words;
    /// 100,000 words across your notes.
    HundredThousandWords = "hundred_thousand_words", Writing, Words;
    /// 250,000 words across your notes.
    QuarterMillion = "quarter_million", Writing, Words;
    /// 1,000,000 words across your notes.
    MillionWords = "million_words", Writing, Words;
    /// Linked notes together 10 times.
    FirstThreads = "first_threads", Writing, Links;
    /// Linked notes together 50 times.
    JoinedUp = "joined_up", Writing, Links;
    /// Linked notes together 250 times.
    Network = "network", Writing, Links;
    /// Linked notes together 1,000 times.
    Web = "web", Writing, Links;
    /// Wrote 10,000 words in one month.
    TenThousandWords = "ten_thousand_words", Writing;
    /// One note that 25 others link to.
    Hub = "hub", Writing;
    /// One note over 5,000 words.
    LongRead = "long_read", Writing;
    /// 50 drafts of one note in its history (the most a note keeps).
    FiftyDrafts = "fifty_drafts", Writing;
    /// Edited a note a year after writing it.
    BackToIt = "back_to_it", Writing;
    /// 50 images across your notes.
    PictureThis = "picture_this", Writing;
    /// Made a table.
    Tabled = "tabled", Writing;
    /// Brought notes over from another app.
    MovedIn = "moved_in", Writing;

    // ── Meetings ──
    /// Recorded a meeting.
    FirstMeeting = "first_meeting", Meetings, Meetings;
    /// Recorded 10 meetings.
    TenMeetings = "ten_meetings", Meetings, Meetings;
    /// Recorded 100 meetings.
    HundredMeetings = "hundred_meetings", Meetings, Meetings;
    /// Recorded 500 meetings.
    FiveHundredMeetings = "five_hundred_meetings", Meetings, Meetings;
    /// Recorded 1,000 meetings.
    ThousandMeetings = "thousand_meetings", Meetings, Meetings;
    /// Transcribed 10 hours on this computer.
    TenHours = "ten_hours", Meetings, Hours;
    /// Transcribed 100 hours on this computer.
    OffTheRecord = "off_the_record", Meetings, Hours;
    /// Transcribed 500 hours on this computer.
    FiveHundredHours = "five_hundred_hours", Meetings, Hours;
    /// Transcribed 1,000 hours on this computer.
    ThousandHours = "thousand_hours", Meetings, Hours;
    /// Sat through a 3 hour meeting.
    Marathon = "marathon", Meetings;
    /// Spoke for under a fifth of a meeting.
    GoodListener = "good_listener", Meetings;
    /// Recorded a meeting with 8 people.
    FullHouse = "full_house", Meetings;
    /// A meeting under 15 minutes that still got written up.
    ShortAndSweet = "short_and_sweet", Meetings;
    /// Saved 10 people.
    NameToAVoice = "name_to_a_voice", Meetings;
    /// Met the same saved person in 25 meetings.
    Regulars = "regulars", Meetings;
    /// A week of meetings with an empty swear jar.
    CleanWeek = "clean_week", Meetings;
    /// Four weeks of meetings in a row with an empty swear jar.
    CleanMonth = "clean_month", Meetings;

    // ── Cilica ──
    /// Asked Cilica something.
    FirstQuestion = "first_question", Cilica;
    /// Let Cilica edit a note.
    HandItOver = "hand_it_over", Cilica;
    /// Kept one of Cilica's answers.
    Bookmarked = "bookmarked", Cilica;
    /// Had 100 conversations with Cilica.
    HundredConversations = "hundred_conversations", Cilica;
    /// Scheduled tasks ran 10 times.
    Housekeeping = "housekeeping", Cilica;

    // ── Time ──
    /// Used Cilica for a year.
    YearIn = "year_in", Time, Years;
    /// Used Cilica for two years.
    TwoYearsIn = "two_years_in", Time, Years;
    /// Used Cilica for five years.
    FiveYearsIn = "five_years_in", Time, Years;
    /// Wrote after midnight on 10 nights.
    NightOwl = "night_owl", Time;
    /// Wrote before 6 am on 10 mornings.
    EarlyBird = "early_bird", Time;
    /// Wrote on 7 days in a row.
    WeekIn = "week_in", Time;
    /// Wrote on 10 weekends.
    WeekendWriter = "weekend_writer", Time;
    /// Wrote on 1 January.
    NewYear = "new_year", Time;
    /// Wrote on 29 February.
    LeapDay = "leap_day", Time;
}

impl AchievementId {
    /// The achievement stored under `key`, if this build still has it.
    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|id| id.key() == key)
    }

    /// Counted from the swear jar, so left out while the jar is off or Safe for work is on.
    pub fn needs_jar(self) -> bool {
        matches!(self, AchievementId::CleanWeek | AchievementId::CleanMonth)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AchievementGroup {
    Writing,
    Meetings,
    Cilica,
    Time,
}

/// A run of achievements for the same thing at growing numbers (10 notes, 50, 100…). Settings
/// shows a ladder as one row at the highest step reached, and only the highest step reached at
/// once gets a toast.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AchievementLadder {
    Notes,
    Words,
    Links,
    Meetings,
    Hours,
    Years,
}

/// One achievement as Settings shows it: earned with its date, or how far along it is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct Achievement {
    pub id: AchievementId,
    pub group: AchievementGroup,
    /// The ladder it is a step of, if it is one.
    pub ladder: Option<AchievementLadder>,
    /// When it was earned; `None` while it is still ahead.
    pub earned_at: Option<Timestamp>,
    /// Earned and not yet shown as a toast.
    pub unseen: bool,
    /// How far along it is, in the achievement's own unit (notes, words, links, meetings, hours,
    /// minutes, people, saves, images, nights, days, weekends…; for Good listener the smallest
    /// share of a meeting spoken so far, in percent). `None` when there is nothing to count yet.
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
