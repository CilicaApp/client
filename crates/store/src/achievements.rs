//! Achievements and the count of audio transcribed on this computer.
//!
//! Achievements are counted from what is already stored (notes, versions, links, transcripts,
//! people, conversations, task runs, the swear jar) each time they are asked for:
//! [`Db::achievement_facts`] reads the numbers, [`evaluate`] turns them into where each
//! achievement stands, and the `achievements` table only remembers which were earned, when, and
//! whether their toast was shown. An achievement counted for the first time (on a first count
//! ever, or new in this build) is recorded as seen if it is already earned, so nobody gets a pile
//! of toasts for their history. A ladder climbed several steps at once shows its highest only.
//!
//! The transcription totals live under one settings key ([`TOTALS_KEY`]): the pipeline adds each
//! recording's length by the engine that transcribed it, and meetings recorded before the count
//! existed are added once ([`Db::backfill_transcribed`]).

use std::collections::{BTreeSet, HashMap};

use cilica_domain::chrono::{DateTime, Datelike, Duration, Local, NaiveDate, TimeZone, Timelike, Weekday};
use cilica_domain::{Achievement, AchievementId, AchievementLadder, SwearJarSettings, Timestamp};
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::codec::{self, parse_opt_ts, parse_ts};
use crate::{Db, StoreResult, WELCOME_TITLE, week_start};

/// Settings key of the transcription totals.
const TOTALS_KEY: &str = "transcription.totals";
/// Settings key listing the achievements counted so far. Builds before the list kept `true`
/// here, which stands for [`FIRST_TWELVE`].
const KNOWN_KEY: &str = "achievements.started";
/// The achievements there were when [`KNOWN_KEY`] was only `true`.
const FIRST_TWELVE: [AchievementId; 12] = [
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

/// Good listener only looks at meetings with at least this much talking.
const LISTENER_MIN_MS: i64 = 10 * 60 * 1000;
/// Short and sweet: a meeting shorter than this.
const SHORT_MEETING_MS: i64 = 15 * 60 * 1000;
/// Night owl counts writing from midnight until this hour; Early bird from here until 6.
const NIGHT_ENDS: u32 = 4;
const MORNING_ENDS: u32 = 6;
/// Days in a year, for A year in and the years after it.
const YEAR_DAYS: u32 = 365;
/// Clean month: finished clean weeks in a row.
const CLEAN_WEEKS_IN_A_MONTH: usize = 4;

// ---------- Transcription totals ---------- //

/// Audio turned into text so far, in milliseconds, by who did the work.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TranscribedTotals {
    /// On this computer.
    pub local_ms: u64,
    /// By a cloud service.
    pub cloud_ms: u64,
    /// Recorded before the count existed, when Cilica can't tell which engine did it.
    pub unknown_ms: u64,
    /// Meetings from before the count existed have been added.
    pub backfilled: bool,
}

impl TranscribedTotals {
    /// True when everything counted was transcribed on this computer.
    pub fn all_local(&self) -> bool {
        self.cloud_ms == 0 && self.unknown_ms == 0
    }
}

impl Db {
    /// The transcription totals so far.
    pub async fn transcribed_totals(&self) -> StoreResult<TranscribedTotals> {
        Ok(self.get_json(TOTALS_KEY).await?.unwrap_or_default())
    }

    /// Add one recording's length to the totals: `cloud` when a service transcribed it.
    pub async fn add_transcribed(&self, cloud: bool, ms: u32) -> StoreResult<()> {
        self.change_totals(|totals| {
            let bucket = if cloud { &mut totals.cloud_ms } else { &mut totals.local_ms };
            *bucket += u64::from(ms);
        })
        .await
        .map(|_| ())
    }

    /// Add the meetings recorded before the count existed, once. `local` says they can be taken
    /// as transcribed on this computer (the engine here is in use and no cloud service was ever
    /// set up); otherwise they are counted as unknown. Imported meetings are left out: Cilica
    /// never transcribed them. Returns whether this call did the adding.
    pub async fn backfill_transcribed(&self, local: bool) -> StoreResult<bool> {
        let recorded: i64 =
            sqlx::query_scalar("SELECT COALESCE(SUM(duration_ms), 0) FROM notes WHERE kind = 'meeting' AND import_provider IS NULL AND duration_ms IS NOT NULL")
                .fetch_one(self.pool())
                .await?;
        let recorded = recorded.max(0) as u64;
        let before = self
            .change_totals(|totals| {
                if totals.backfilled {
                    return;
                }
                totals.backfilled = true;
                let bucket = if local { &mut totals.local_ms } else { &mut totals.unknown_ms };
                *bucket += recorded;
            })
            .await?;
        Ok(!before.backfilled)
    }

    /// Read, change and write the totals under the write lock. Returns them as they were.
    async fn change_totals(&self, change: impl FnOnce(&mut TranscribedTotals)) -> StoreResult<TranscribedTotals> {
        let mut tx = self.begin_write().await?;
        let stored: Option<String> = sqlx::query_scalar("SELECT value_json FROM settings WHERE key = ?").bind(TOTALS_KEY).fetch_optional(&mut *tx).await?;
        let before: TranscribedTotals = stored.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        let mut after = before;
        change(&mut after);
        sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
            .bind(TOTALS_KEY)
            .bind(serde_json::to_string(&after)?)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(before)
    }
}

// ---------- Facts ---------- //

/// The numbers achievements are counted from.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AchievementFacts {
    // Writing
    /// When each of your own notes was made, oldest first (not imported, not the welcome note,
    /// not in Trash).
    pub written: Vec<Timestamp>,
    /// The oldest note Cilica made here, of any kind: the day you started.
    pub started: Option<Timestamp>,
    /// Words in your notes as they are now.
    pub words: u32,
    /// Words in the notes of your fullest month.
    pub month_words: u32,
    /// Words in your longest note.
    pub longest_note: u32,
    /// Links and embeds between notes.
    pub links: u32,
    /// The most notes that link to one note.
    pub most_linked: u32,
    /// The most drafts one note keeps in its history.
    pub most_drafts: u32,
    /// The first time you edited a note a year or more after writing it.
    pub back_to_it: Option<Timestamp>,
    /// Images in your notes.
    pub images: u32,
    /// One of your notes has a table.
    pub tables: bool,
    /// Notes came in from another app.
    pub imported: bool,

    // Meetings
    /// When each meeting Cilica recorded was held, oldest first (not imported, not in Trash).
    pub meetings: Vec<Timestamp>,
    /// The longest meeting in minutes, and when it was held.
    pub longest_meeting: Option<(u32, Timestamp)>,
    /// The smallest share of a meeting you spoke, in percent, and when it was held.
    pub quietest: Option<(u32, Timestamp)>,
    /// The most people heard in one meeting, and when it was held.
    pub most_people: Option<(u32, Timestamp)>,
    /// The first meeting under [`SHORT_MEETING_MS`] that was written up.
    pub short_and_sweet: Option<Timestamp>,
    /// People saved, yourself aside.
    pub people: u32,
    /// The most meetings one saved person was in.
    pub most_met: u32,
    /// The end of the latest finished week that had meetings and no coins in the jar.
    pub clean_week: Option<Timestamp>,
    /// The end of the latest [`CLEAN_WEEKS_IN_A_MONTH`] such weeks in a row.
    pub clean_month: Option<Timestamp>,
    /// Minutes of audio transcribed on this computer.
    pub local_minutes: u32,

    // Cilica
    /// Messages you sent Cilica.
    pub questions: u32,
    /// Note versions Cilica wrote.
    pub cilica_edits: u32,
    /// Answers you kept.
    pub kept_answers: u32,
    /// Conversations with Cilica.
    pub conversations: u32,
    /// Scheduled task runs that finished.
    pub task_runs: u32,

    // Time
    /// The days you wrote on.
    pub days: WritingDays,
}

/// The days you wrote on, from every note's start and every save of your own after it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WritingDays {
    /// Dates with writing before [`NIGHT_ENDS`].
    pub nights: u32,
    /// Dates with writing from [`NIGHT_ENDS`] until [`MORNING_ENDS`].
    pub mornings: u32,
    /// The most days in a row with writing.
    pub longest_run: u32,
    /// Weekends with writing on the Saturday or Sunday.
    pub weekends: u32,
    /// The first writing on a 1 January, and on a 29 February.
    pub new_year: Option<Timestamp>,
    pub leap_day: Option<Timestamp>,
}

impl WritingDays {
    /// The days in `times`, read in `tz`.
    pub fn from_times<Tz: TimeZone>(times: &[Timestamp], tz: &Tz) -> Self {
        let mut out = WritingDays::default();
        let (mut dates, mut nights, mut mornings, mut weekends) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
        let first = |slot: &mut Option<Timestamp>, t: Timestamp| *slot = Some(slot.map_or(t, |s| s.min(t)));
        for &t in times {
            let local = t.with_timezone(tz);
            let date = local.date_naive();
            dates.insert(date);
            if local.hour() < NIGHT_ENDS {
                nights.insert(date);
            } else if local.hour() < MORNING_ENDS {
                mornings.insert(date);
            }
            if matches!(date.weekday(), Weekday::Sat | Weekday::Sun) {
                let week = date.iso_week();
                weekends.insert((week.year(), week.week()));
            }
            match (date.month(), date.day()) {
                (1, 1) => first(&mut out.new_year, t),
                (2, 29) => first(&mut out.leap_day, t),
                _ => {}
            }
        }

        // The longest run of dates one after another
        let mut run = 0;
        let mut previous: Option<NaiveDate> = None;
        for &date in &dates {
            run = if previous.and_then(|p| p.succ_opt()) == Some(date) { run + 1 } else { 1 };
            out.longest_run = out.longest_run.max(run);
            previous = Some(date);
        }

        out.nights = nights.len() as u32;
        out.mornings = mornings.len() as u32;
        out.weekends = weekends.len() as u32;
        out
    }
}

/// Whether `body` holds a Markdown table: a header row's divider, such as `| --- | :-: |`.
pub fn has_table(body: &str) -> bool {
    body.lines().any(|line| {
        let line = line.trim();
        line.contains('|') && line.contains("---") && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
    })
}

/// Images a note's Markdown shows: each `![…](attachments/…)`.
fn images_in(body: &str) -> u32 {
    body.matches("](attachments/").count() as u32
}

/// Where one achievement stands.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Standing {
    pub id: AchievementId,
    pub current: Option<u32>,
    pub target: u32,
    pub met: bool,
    /// When it was reached, where the facts say; `None` means "by now".
    pub since: Option<Timestamp>,
}

impl Standing {
    /// A number that has to reach `target`.
    fn count(id: AchievementId, current: u32, target: u32) -> Self {
        Standing { id, current: Some(current), target, met: current >= target, since: None }
    }

    /// The `target`th of `times` (oldest first) earns it, on its date.
    fn nth(id: AchievementId, times: &[Timestamp], target: u32) -> Self {
        Standing { since: times.get(target as usize - 1).copied(), ..Self::count(id, times.len() as u32, target) }
    }

    /// The best so far, with when it happened, has to reach `target`.
    fn best(id: AchievementId, best: Option<(u32, Timestamp)>, target: u32) -> Self {
        Standing { id, current: best.map(|b| b.0), target, met: best.is_some_and(|b| b.0 >= target), since: best.map(|b| b.1) }
    }

    /// Something that happened once, at `at`.
    fn moment(id: AchievementId, at: Option<Timestamp>) -> Self {
        Standing { since: at, ..Self::flag(id, at.is_some()) }
    }

    /// Something that is true by now.
    fn flag(id: AchievementId, yes: bool) -> Self {
        Self::count(id, u32::from(yes), 1)
    }
}

/// Where every achievement stands at `now`, in the order Settings lists them.
pub fn evaluate(f: &AchievementFacts, now: Timestamp) -> Vec<Standing> {
    use AchievementId::*;
    let days_in = f.started.map(|t| (now - t).num_days().max(0) as u32);
    let years = |id, years: u32| {
        let target = years * YEAR_DAYS;
        Standing { id, current: days_in, target, met: days_in.is_some_and(|d| d >= target), since: f.started.map(|t| t + Duration::days(i64::from(target))) }
    };
    let hours = f.local_minutes / 60;
    AchievementId::ALL
        .iter()
        .map(|&id| {
            let standing = match id {
                // Writing
                FirstNote => Standing::nth(id, &f.written, 1),
                DoubleDigits => Standing::nth(id, &f.written, 10),
                Fifty => Standing::nth(id, &f.written, 50),
                Hundred => Standing::nth(id, &f.written, 100),
                Shelf => Standing::nth(id, &f.written, 250),
                Bookcase => Standing::nth(id, &f.written, 500),
                Library => Standing::nth(id, &f.written, 1_000),
                Archive => Standing::nth(id, &f.written, 2_500),
                TheStacks => Standing::nth(id, &f.written, 5_000),
                TenThousandNotes => Standing::nth(id, &f.written, 10_000),
                ShortStory => Standing::count(id, f.words, 10_000),
                NovelLength => Standing::count(id, f.words, 50_000),
                HundredThousandWords => Standing::count(id, f.words, 100_000),
                QuarterMillion => Standing::count(id, f.words, 250_000),
                MillionWords => Standing::count(id, f.words, 1_000_000),
                FirstThreads => Standing::count(id, f.links, 10),
                JoinedUp => Standing::count(id, f.links, 50),
                Network => Standing::count(id, f.links, 250),
                Web => Standing::count(id, f.links, 1_000),
                TenThousandWords => Standing::count(id, f.month_words, 10_000),
                Hub => Standing::count(id, f.most_linked, 25),
                LongRead => Standing::count(id, f.longest_note, 5_000),
                FiftyDrafts => Standing::count(id, f.most_drafts, 50),
                BackToIt => Standing::moment(id, f.back_to_it),
                PictureThis => Standing::count(id, f.images, 50),
                Tabled => Standing::flag(id, f.tables),
                MovedIn => Standing::flag(id, f.imported),

                // Meetings
                FirstMeeting => Standing::nth(id, &f.meetings, 1),
                TenMeetings => Standing::nth(id, &f.meetings, 10),
                HundredMeetings => Standing::nth(id, &f.meetings, 100),
                FiveHundredMeetings => Standing::nth(id, &f.meetings, 500),
                ThousandMeetings => Standing::nth(id, &f.meetings, 1_000),
                TenHours => Standing::count(id, hours, 10),
                OffTheRecord => Standing::count(id, hours, 100),
                FiveHundredHours => Standing::count(id, hours, 500),
                ThousandHours => Standing::count(id, hours, 1_000),
                Marathon => Standing::best(id, f.longest_meeting, 180),
                // Under a fifth of the talking: the smaller the better
                GoodListener => {
                    let q = f.quietest;
                    Standing { id, current: q.map(|q| q.0), target: 20, met: q.is_some_and(|q| q.0 < 20), since: q.map(|q| q.1) }
                }
                FullHouse => Standing::best(id, f.most_people, 8),
                ShortAndSweet => Standing::moment(id, f.short_and_sweet),
                NameToAVoice => Standing::count(id, f.people, 10),
                Regulars => Standing::count(id, f.most_met, 25),
                CleanWeek => Standing::moment(id, f.clean_week),
                CleanMonth => Standing::moment(id, f.clean_month),

                // Cilica
                FirstQuestion => Standing::count(id, f.questions, 1),
                HandItOver => Standing::count(id, f.cilica_edits, 1),
                Bookmarked => Standing::count(id, f.kept_answers, 1),
                HundredConversations => Standing::count(id, f.conversations, 100),
                Housekeeping => Standing::count(id, f.task_runs, 10),

                // Time
                YearIn => years(id, 1),
                TwoYearsIn => years(id, 2),
                FiveYearsIn => years(id, 5),
                NightOwl => Standing::count(id, f.days.nights, 10),
                EarlyBird => Standing::count(id, f.days.mornings, 10),
                WeekIn => Standing::count(id, f.days.longest_run, 7),
                WeekendWriter => Standing::count(id, f.days.weekends, 10),
                NewYear => Standing::moment(id, f.days.new_year),
                LeapDay => Standing::moment(id, f.days.leap_day),
            };
            // A date in the facts is only an earned date once the achievement is met.
            Standing { since: standing.since.filter(|_| standing.met), ..standing }
        })
        .collect()
}

/// One meeting, as the meeting achievements read it.
struct Meeting {
    held: Timestamp,
    imported: bool,
    duration_ms: Option<i64>,
    written_up: bool,
    has_words: bool,
}

impl Db {
    /// The numbers behind the achievements, with local time read in `now`'s time zone. `jar` is
    /// how the swear jar counts, or `None` when it is off (Clean week and Clean month are then
    /// left alone).
    pub async fn achievement_facts<Tz: TimeZone>(&self, now: DateTime<Tz>, jar: Option<&SwearJarSettings>) -> StoreResult<AchievementFacts> {
        let tz = now.timezone();
        let mut f = AchievementFacts::default();
        let count = |n: i64| n.clamp(0, i64::from(u32::MAX)) as u32;

        // Your own notes: when each was made, their words, images and tables
        let mut months: HashMap<(i32, u32), u32> = HashMap::new();
        for row in sqlx::query(
            "SELECT created_at, body_md FROM notes WHERE kind = 'manual' AND deleted_at IS NULL AND import_provider IS NULL AND title <> ? ORDER BY created_at ASC",
        )
        .bind(WELCOME_TITLE)
        .fetch_all(self.pool())
        .await?
        {
            let at = parse_ts(&row.try_get::<String, _>("created_at")?)?;
            let body: String = row.try_get("body_md")?;
            let words = body.split_whitespace().count() as u32;
            let local = at.with_timezone(&tz);
            *months.entry((local.year(), local.month())).or_default() += words;
            f.words = f.words.saturating_add(words);
            f.longest_note = f.longest_note.max(words);
            f.images += images_in(&body);
            f.tables |= has_table(&body);
            f.written.push(at);
        }
        f.month_words = months.values().copied().max().unwrap_or(0);
        let started: Option<String> = sqlx::query_scalar("SELECT min(created_at) FROM notes WHERE import_provider IS NULL").fetch_one(self.pool()).await?;
        f.started = parse_opt_ts(started)?;
        f.imported = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM notes WHERE import_provider IS NOT NULL AND deleted_at IS NULL)").fetch_one(self.pool()).await?;

        // Every save of your own: when you wrote, the drafts each note keeps, and going back
        let mut times = f.written.clone();
        let mut drafts: HashMap<String, u32> = HashMap::new();
        for row in sqlx::query(
            "SELECT v.note_id, v.created_at, n.created_at AS note_created FROM note_versions v JOIN notes n ON n.id = v.note_id \
             WHERE v.author = 'user' AND n.kind = 'manual' AND n.import_provider IS NULL",
        )
        .fetch_all(self.pool())
        .await?
        {
            let at = parse_ts(&row.try_get::<String, _>("created_at")?)?;
            let written = parse_ts(&row.try_get::<String, _>("note_created")?)?;
            *drafts.entry(row.try_get("note_id")?).or_default() += 1;
            if at - written >= Duration::days(i64::from(YEAR_DAYS)) && f.back_to_it.is_none_or(|b| at < b) {
                f.back_to_it = Some(at);
            }
            times.push(at);
        }
        f.most_drafts = drafts.values().copied().max().unwrap_or(0);
        f.days = WritingDays::from_times(&times, &tz);

        // Links between notes, once the index has caught up with the latest saves
        self.refresh_link_index().await?;
        let row = sqlx::query(
            "SELECT (SELECT count(*) FROM note_links l JOIN notes n ON n.id = l.note_id \
                       WHERE l.kind IN ('link', 'embed') AND n.deleted_at IS NULL) AS links, \
                    (SELECT COALESCE(max(linked), 0) FROM (SELECT count(DISTINCT l.note_id) AS linked FROM note_links l \
                       JOIN notes n ON n.id = l.note_id WHERE l.kind IN ('link', 'embed') AND n.deleted_at IS NULL \
                       GROUP BY l.target_key)) AS most",
        )
        .fetch_one(self.pool())
        .await?;
        f.links = count(row.try_get("links")?);
        f.most_linked = count(row.try_get("most")?);

        // Meetings: how many, the longest, the short ones written up
        let mut meetings = Vec::new();
        for row in sqlx::query(
            "SELECT COALESCE(n.started_at, n.created_at) AS at, n.import_provider IS NOT NULL AS imported, n.duration_ms, \
                    trim(n.body_md) <> '' AS written_up, EXISTS(SELECT 1 FROM segments s WHERE s.note_id = n.id AND s.is_final = 1) AS has_words \
             FROM notes n WHERE n.kind = 'meeting' AND n.deleted_at IS NULL ORDER BY at ASC",
        )
        .fetch_all(self.pool())
        .await?
        {
            meetings.push(Meeting {
                held: parse_ts(&row.try_get::<String, _>("at")?)?,
                imported: row.try_get("imported")?,
                duration_ms: row.try_get("duration_ms")?,
                written_up: row.try_get("written_up")?,
                has_words: row.try_get("has_words")?,
            });
        }
        f.meetings = meetings.iter().filter(|m| !m.imported).map(|m| m.held).collect();
        for m in &meetings {
            let Some(ms) = m.duration_ms else { continue };
            let minutes = count(ms / 60_000);
            // The first meeting to reach a number keeps it, so the date is when it first happened.
            if f.longest_meeting.is_none_or(|l| minutes > l.0) {
                f.longest_meeting = Some((minutes, m.held));
            }
            if f.short_and_sweet.is_none() && ms > 0 && ms < SHORT_MEETING_MS && m.written_up && m.has_words {
                f.short_and_sweet = Some(m.held);
            }
        }

        // Talking: the meeting you said least in, the one with most people
        for row in sqlx::query(
            "SELECT COALESCE(n.started_at, n.created_at) AS at, \
                    SUM(CASE WHEN COALESCE(sp.is_self, s.channel = 'mic') THEN s.end_ms - s.start_ms ELSE 0 END) AS mine, \
                    SUM(s.end_ms - s.start_ms) AS total, \
                    COUNT(DISTINCT COALESCE(s.speaker_id, s.channel)) AS people \
             FROM segments s JOIN notes n ON n.id = s.note_id LEFT JOIN speakers sp ON sp.id = s.speaker_id \
             WHERE n.kind = 'meeting' AND n.deleted_at IS NULL AND s.is_final = 1 AND trim(s.text) <> '' \
             GROUP BY n.id ORDER BY at ASC",
        )
        .fetch_all(self.pool())
        .await?
        {
            let at = parse_ts(&row.try_get::<String, _>("at")?)?;
            let (mine, total): (i64, i64) = (row.try_get("mine")?, row.try_get("total")?);
            let people = count(row.try_get("people")?);
            if f.most_people.is_none_or(|m| people > m.0) {
                f.most_people = Some((people, at));
            }
            if total >= LISTENER_MIN_MS && mine > 0 && mine < total {
                let pct = (mine * 100 / total) as u32;
                if f.quietest.is_none_or(|q| pct < q.0) {
                    f.quietest = Some((pct, at));
                }
            }
        }

        // Saved people, and the one met most often
        let row = sqlx::query(
            "SELECT (SELECT count(*) FROM people WHERE is_self = 0) AS people, \
                    (SELECT COALESCE(max(met), 0) FROM (SELECT count(DISTINCT s.note_id) AS met FROM speakers s \
                       JOIN people p ON p.id = s.person_id JOIN notes n ON n.id = s.note_id \
                       WHERE p.is_self = 0 AND n.deleted_at IS NULL GROUP BY s.person_id)) AS most_met",
        )
        .fetch_one(self.pool())
        .await?;
        f.people = count(row.try_get("people")?);
        f.most_met = count(row.try_get("most_met")?);

        // Finished weeks that had meetings and no coins in the jar, and four of them in a row
        if let Some(prefs) = jar {
            let jar = self.swear_jar(week_start(now), prefs).await?;
            let finished = &jar.weeks[..jar.weeks.len().saturating_sub(1)];
            let mut run = 0;
            for week in finished {
                let end = week.start + Duration::days(7);
                let met = meetings.iter().any(|m| m.has_words && m.held >= week.start && m.held < end);
                run = if met && week.count == 0 { run + 1 } else { 0 };
                if run > 0 {
                    f.clean_week = Some(end);
                }
                if run >= CLEAN_WEEKS_IN_A_MONTH {
                    f.clean_month = Some(end);
                }
            }
        }
        f.local_minutes = (self.transcribed_totals().await?.local_ms / 60_000).min(u64::from(u32::MAX)) as u32;

        // Cilica: questions, edits, kept answers, conversations, scheduled runs
        let row = sqlx::query(
            "SELECT (SELECT count(*) FROM messages WHERE role = 'user') AS questions, \
                    (SELECT count(*) FROM note_versions WHERE author = 'ai') AS edits, \
                    (SELECT count(*) FROM messages WHERE kept = 1) AS kept, \
                    (SELECT count(*) FROM threads) AS conversations, \
                    (SELECT count(*) FROM task_runs WHERE status = 'succeeded') AS runs",
        )
        .fetch_one(self.pool())
        .await?;
        f.questions = count(row.try_get("questions")?);
        f.cilica_edits = count(row.try_get("edits")?);
        f.kept_answers = count(row.try_get("kept")?);
        f.conversations = count(row.try_get("conversations")?);
        f.task_runs = count(row.try_get("runs")?);

        Ok(f)
    }

    /// Every achievement as Settings shows it, recording the ones newly earned. `jar` is how the
    /// swear jar counts, or `None` when it is off or put away, which leaves the jar's ones out.
    pub async fn achievements(&self, jar: Option<&SwearJarSettings>) -> StoreResult<Vec<Achievement>> {
        let now = Local::now();
        let facts = self.achievement_facts(now, jar).await?;
        self.record_achievements(&evaluate(&facts, now.to_utc()), now.to_utc(), jar.is_some()).await
    }

    /// Record the standings that are newly met and return the list for Settings. One counted for
    /// the first time that is already met is recorded as seen; of a ladder's steps waiting for a
    /// toast, only the highest keeps waiting.
    pub async fn record_achievements(&self, standings: &[Standing], now: Timestamp, with_jar: bool) -> StoreResult<Vec<Achievement>> {
        let mut tx = self.begin_write().await?;
        let stored: Option<String> = sqlx::query_scalar("SELECT value_json FROM settings WHERE key = ?").bind(KNOWN_KEY).fetch_optional(&mut *tx).await?;
        let mut known: BTreeSet<String> = match stored.as_deref().map(serde_json::from_str::<serde_json::Value>).transpose()? {
            Some(serde_json::Value::Array(keys)) => keys.into_iter().filter_map(|k| k.as_str().map(str::to_string)).collect(),
            Some(_) => FIRST_TWELVE.iter().map(|id| id.key().to_string()).collect(),
            None => BTreeSet::new(),
        };
        let mut earned: HashMap<String, (Timestamp, bool)> = HashMap::new();
        for row in sqlx::query("SELECT id, earned_at, seen FROM achievements").fetch_all(&mut *tx).await? {
            earned.insert(row.try_get("id")?, (parse_ts(&row.try_get::<String, _>("earned_at")?)?, row.try_get::<bool, _>("seen")?));
        }
        let shown: Vec<&Standing> = standings.iter().filter(|s| with_jar || !s.id.needs_jar()).collect();

        // Newly met: quietly if this is the first time it is counted
        for standing in shown.iter().filter(|s| s.met) {
            let key = standing.id.key();
            if earned.contains_key(key) {
                continue;
            }
            // Never dated in the future: an anniversary met exactly now rounds to now.
            let at = standing.since.map_or(now, |since| since.min(now));
            let seen = !known.contains(key);
            sqlx::query("INSERT INTO achievements (id, earned_at, seen) VALUES (?, ?, ?)").bind(key).bind(codec::ts(at)).bind(seen).execute(&mut *tx).await?;
            earned.insert(key.to_string(), (at, seen));
        }

        // A ladder climbed several steps at once: only the highest waits for its toast
        let mut highest: HashMap<AchievementLadder, AchievementId> = HashMap::new();
        let waiting = |id: AchievementId, earned: &HashMap<String, (Timestamp, bool)>| earned.get(id.key()).is_some_and(|e| !e.1);
        for s in shown.iter().filter(|s| waiting(s.id, &earned)) {
            if let Some(ladder) = s.id.ladder() {
                highest.insert(ladder, s.id);
            }
        }
        for s in &shown {
            let lower = s.id.ladder().and_then(|l| highest.get(&l)).is_some_and(|&top| top != s.id);
            if lower && waiting(s.id, &earned) {
                sqlx::query("UPDATE achievements SET seen = 1 WHERE id = ?").bind(s.id.key()).execute(&mut *tx).await?;
                earned.entry(s.id.key().to_string()).and_modify(|e| e.1 = true);
            }
        }

        // Everything counted is known from now on, the jar's ones too: turning the jar on later
        // shows what it finds
        known.extend(standings.iter().map(|s| s.id.key().to_string()));
        let list = serde_json::to_string(&known)?;
        if stored.as_deref() != Some(list.as_str()) {
            sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
                .bind(KNOWN_KEY)
                .bind(list)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;

        Ok(shown
            .iter()
            .map(|s| {
                let record = earned.get(s.id.key());
                Achievement {
                    id: s.id,
                    group: s.id.group(),
                    ladder: s.id.ladder(),
                    earned_at: record.map(|r| r.0),
                    unseen: record.is_some_and(|r| !r.1),
                    current: s.current,
                    target: s.target,
                }
            })
            .collect())
    }

    /// Mark achievements as shown, so their toast does not come again.
    pub async fn mark_achievements_seen(&self, ids: &[AchievementId]) -> StoreResult<()> {
        for id in ids {
            sqlx::query("UPDATE achievements SET seen = 1 WHERE id = ?").bind(id.key()).execute(self.pool()).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cilica_domain::chrono::{FixedOffset, Utc};
    use cilica_domain::{AudioChannel, Id, NoteKind, Segment, new_id, now};

    use crate::{NewNote, NewSpeaker};

    fn standing(all: &[Standing], id: AchievementId) -> Standing {
        *all.iter().find(|s| s.id == id).unwrap()
    }

    fn line(note_id: Id, speaker: Id, start: u32, end: u32, text: &str) -> Segment {
        Segment { id: new_id(), note_id, speaker_id: Some(speaker), channel: AudioChannel::System, start_ms: start, end_ms: end, text: text.into(), is_final: true }
    }

    #[test]
    fn nothing_is_met_from_nothing() {
        let all = evaluate(&AchievementFacts::default(), now());
        assert_eq!(all.len(), AchievementId::ALL.len());
        assert!(all.iter().all(|s| !s.met && s.since.is_none()));
        assert_eq!(standing(&all, AchievementId::GoodListener).current, None);
        assert_eq!(standing(&all, AchievementId::Hundred).current, Some(0));
    }

    #[test]
    fn counts_reach_their_targets() {
        let t0 = Utc.with_ymd_and_hms(2025, 3, 3, 9, 0, 0).unwrap();
        let written: Vec<Timestamp> = (0..120).map(|i| t0 + Duration::days(i)).collect();
        let facts = AchievementFacts {
            written: written.clone(),
            started: Some(t0),
            words: 49_999,
            month_words: 10_000,
            links: 49,
            longest_meeting: Some((181, t0)),
            quietest: Some((20, t0)),
            most_people: Some((8, t0)),
            local_minutes: 100 * 60 - 1,
            days: WritingDays { nights: 10, mornings: 9, ..WritingDays::default() },
            ..AchievementFacts::default()
        };
        let now = t0 + Duration::days(365);
        let all = evaluate(&facts, now);
        let met = |id| standing(&all, id).met;
        assert_eq!(standing(&all, AchievementId::FirstNote).since, Some(t0));
        assert_eq!(standing(&all, AchievementId::Hundred).since, Some(written[99]), "the hundredth note dates it");
        assert!(met(AchievementId::DoubleDigits) && met(AchievementId::Fifty) && !met(AchievementId::Shelf));
        assert_eq!(standing(&all, AchievementId::Shelf).current, Some(120));
        assert!(met(AchievementId::ShortStory) && !met(AchievementId::NovelLength), "a word short of a novel");
        assert!(met(AchievementId::TenThousandWords) && met(AchievementId::Marathon) && met(AchievementId::FullHouse) && met(AchievementId::NightOwl));
        assert!(met(AchievementId::FirstThreads) && !met(AchievementId::JoinedUp) && !met(AchievementId::EarlyBird) && !met(AchievementId::CleanWeek));
        assert!(!met(AchievementId::GoodListener), "a fifth exactly is not under a fifth");
        assert!(met(AchievementId::TenHours) && !met(AchievementId::OffTheRecord), "a minute short of 100 hours");
        assert_eq!(standing(&all, AchievementId::OffTheRecord).current, Some(99));
        assert!(met(AchievementId::YearIn) && !met(AchievementId::TwoYearsIn));
        assert_eq!(standing(&all, AchievementId::YearIn).since, Some(now));
        assert_eq!(standing(&all, AchievementId::TwoYearsIn).current, Some(365));
        assert!(!standing(&evaluate(&facts, now - Duration::days(1)), AchievementId::YearIn).met);
        assert!(standing(&evaluate(&facts, t0 + Duration::days(730)), AchievementId::TwoYearsIn).met);
    }

    #[test]
    fn one_off_moments_are_dated_when_they_happened() {
        let t0 = Utc.with_ymd_and_hms(2026, 2, 1, 9, 0, 0).unwrap();
        let facts = AchievementFacts {
            back_to_it: Some(t0),
            tables: true,
            days: WritingDays { leap_day: Some(t0), ..WritingDays::default() },
            ..AchievementFacts::default()
        };
        let all = evaluate(&facts, t0 + Duration::days(3));
        assert_eq!(standing(&all, AchievementId::BackToIt).since, Some(t0));
        assert_eq!(standing(&all, AchievementId::LeapDay).since, Some(t0));
        let tabled = standing(&all, AchievementId::Tabled);
        assert!(tabled.met && tabled.since.is_none(), "a table is earned when it is found");
        assert!(!standing(&all, AchievementId::NewYear).met);
    }

    #[test]
    fn writing_days_follow_local_time() {
        let tz = FixedOffset::east_opt(10 * 3600).unwrap();
        let at = |d, h, m| tz.with_ymd_and_hms(2026, 11, d, h, m, 0).unwrap().to_utc();
        // Two saves in one night count once; 03:59 is night, 04:00 is morning, 06:00 is neither.
        let times = [at(2, 0, 30), at(2, 3, 59), at(3, 1, 0), at(4, 4, 0), at(5, 5, 59), at(6, 6, 0), at(7, 23, 0)];
        let days = WritingDays::from_times(&times, &tz);
        assert_eq!((days.nights, days.mornings), (2, 2));
        assert_eq!(days.longest_run, 6, "2 to 7 November, every day");
        assert_eq!(days.weekends, 1, "Saturday 7 November");
        // The same moments read in UTC fall on other hours.
        let utc = WritingDays::from_times(&times, &Utc);
        assert_ne!((utc.nights, utc.mornings), (2, 2));
    }

    #[test]
    fn writing_days_find_runs_weekends_and_dates() {
        let at = |y, m, d| Utc.with_ymd_and_hms(y, m, d, 12, 0, 0).unwrap();
        // A Saturday and Sunday of one weekend count once; a gap ends a run.
        let times = [at(2028, 2, 29), at(2027, 1, 2), at(2027, 1, 3), at(2027, 1, 1), at(2026, 1, 1), at(2027, 1, 9)];
        let days = WritingDays::from_times(&times, &Utc);
        assert_eq!(days.longest_run, 3);
        assert_eq!(days.weekends, 2);
        assert_eq!(days.new_year, Some(at(2026, 1, 1)), "the first 1 January");
        assert_eq!(days.leap_day, Some(at(2028, 2, 29)));
    }

    #[test]
    fn tables_are_found_by_their_divider() {
        assert!(has_table("| A | B |\n| --- | :-: |\n| 1 | 2 |"));
        assert!(has_table("A | B\n---|---"));
        assert!(!has_table("Some text\n\n---\n\nMore"), "a rule is not a table");
        assert!(!has_table("a | b"));
    }

    #[tokio::test]
    async fn totals_add_up_and_backfill_once() {
        let db = Db::open_in_memory().await.unwrap();
        assert_eq!(db.transcribed_totals().await.unwrap(), TranscribedTotals::default());
        let meeting = db.create_note(NewNote { title: "Old".into(), kind: NoteKind::Meeting, ..NewNote::default() }).await.unwrap();
        db.set_note_audio(meeting.id, None, Some(90_000)).await.unwrap();

        assert!(db.backfill_transcribed(false).await.unwrap());
        assert!(!db.backfill_transcribed(true).await.unwrap(), "only the first call adds");
        db.add_transcribed(false, 60_000).await.unwrap();
        db.add_transcribed(true, 30_000).await.unwrap();
        let totals = db.transcribed_totals().await.unwrap();
        assert_eq!((totals.local_ms, totals.cloud_ms, totals.unknown_ms), (60_000, 30_000, 90_000));
        assert!(!totals.all_local());

        let fresh = Db::open_in_memory().await.unwrap();
        let meeting = fresh.create_note(NewNote { title: "Old".into(), kind: NoteKind::Meeting, ..NewNote::default() }).await.unwrap();
        fresh.set_note_audio(meeting.id, None, Some(90_000)).await.unwrap();
        fresh.backfill_transcribed(true).await.unwrap();
        let totals = fresh.transcribed_totals().await.unwrap();
        assert_eq!(totals.local_ms, 90_000);
        assert!(totals.all_local());
    }

    #[tokio::test]
    async fn facts_come_from_notes_links_and_meetings() {
        let db = Db::open_in_memory().await.unwrap();
        db.create_note(NewNote { title: WELCOME_TITLE.into(), body_md: "Hello there".into(), ..NewNote::default() }).await.unwrap();
        db.create_note(NewNote { title: "Plan".into(), body_md: "one two three [[Trip]]".into(), ..NewNote::default() }).await.unwrap();
        db.create_note(NewNote { title: "Trip".into(), body_md: "four five".into(), ..NewNote::default() }).await.unwrap();

        // A twelve-minute meeting: you speak for one minute of it, two others for the rest
        let meeting = db.create_note(NewNote { title: "Review".into(), kind: NoteKind::Meeting, started_at: Some(now()), ..NewNote::default() }).await.unwrap();
        db.set_note_audio(meeting.id, None, Some(12 * 60_000)).await.unwrap();
        let (you, others) = db.ensure_channel_speakers(meeting.id).await.unwrap();
        let third = db.create_speaker(meeting.id, NewSpeaker { label: "Priya".into(), color_index: 3, is_self: false, embedding: None }).await.unwrap();
        db.upsert_segment(&line(meeting.id, you.id, 0, 60_000, "Shall we start?")).await.unwrap();
        db.upsert_segment(&line(meeting.id, others.id, 60_000, 420_000, "Here is the whole plan.")).await.unwrap();
        db.upsert_segment(&line(meeting.id, third.id, 420_000, 720_000, "And here is the rest of it.")).await.unwrap();
        db.add_transcribed(false, 12 * 60_000).await.unwrap();

        let facts = db.achievement_facts(Utc::now(), Some(&SwearJarSettings::default())).await.unwrap();
        assert_eq!(facts.written.len(), 2, "the welcome note and the meeting are not notes you wrote");
        assert!(facts.started.is_some());
        assert_eq!(facts.month_words, 6);
        assert_eq!(facts.links, 1);
        assert_eq!(facts.longest_meeting.map(|m| m.0), Some(12));
        assert_eq!(facts.quietest.map(|q| q.0), Some(8));
        assert_eq!(facts.most_people.map(|m| m.0), Some(3));
        assert_eq!(facts.local_minutes, 12);
        assert_eq!(facts.clean_week, None, "this week is not finished yet");
    }

    #[tokio::test]
    async fn a_finished_week_of_clean_meetings_counts() {
        let db = Db::open_in_memory().await.unwrap();
        let last_week = now() - Duration::days(7);
        let meeting = db.create_note(NewNote { title: "Standup".into(), kind: NoteKind::Meeting, started_at: Some(last_week), ..NewNote::default() }).await.unwrap();
        let (you, _) = db.ensure_channel_speakers(meeting.id).await.unwrap();
        db.upsert_segment(&line(meeting.id, you.id, 0, 2000, "Good morning, everyone.")).await.unwrap();
        let facts = db.achievement_facts(Utc::now(), Some(&SwearJarSettings::default())).await.unwrap();
        assert_eq!(facts.clean_week, Some(week_start(Utc::now())));
        // With the jar off, nobody is counting.
        assert_eq!(db.achievement_facts(Utc::now(), None).await.unwrap().clean_week, None);

        // One swear in that meeting and the week is no longer clean.
        db.upsert_segment(&line(meeting.id, you.id, 3000, 5000, "Oh, for fuck's sake.")).await.unwrap();
        assert_eq!(db.achievement_facts(Utc::now(), Some(&SwearJarSettings::default())).await.unwrap().clean_week, None);
    }

    #[tokio::test]
    async fn history_is_recorded_quietly_and_new_ones_wait_to_be_seen() {
        let db = Db::open_in_memory().await.unwrap();
        let t0 = now() - Duration::days(30);
        let mut facts = AchievementFacts { written: vec![t0], started: Some(t0), ..AchievementFacts::default() };

        // First look: the first note is already there, so it is earned on its own date, seen.
        let first = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        let note = first.iter().find(|a| a.id == AchievementId::FirstNote).unwrap();
        assert_eq!(note.earned_at, Some(t0));
        assert!(!note.unseen);
        assert_eq!(first.len(), AchievementId::ALL.len());

        // Later: ten nights of writing. Earned now, and waiting for its toast.
        facts.days.nights = 10;
        let at = now();
        let later = db.record_achievements(&evaluate(&facts, at), at, true).await.unwrap();
        let owl = later.iter().find(|a| a.id == AchievementId::NightOwl).unwrap();
        assert_eq!(owl.earned_at, Some(at));
        assert!(owl.unseen);
        assert_eq!(owl.group, cilica_domain::AchievementGroup::Time);

        // Seen once, and it stays earned with its date even if the numbers drop.
        db.mark_achievements_seen(&[AchievementId::NightOwl]).await.unwrap();
        facts.days.nights = 0;
        let after = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        let owl = after.iter().find(|a| a.id == AchievementId::NightOwl).unwrap();
        assert!(!owl.unseen);
        assert_eq!(owl.earned_at.map(codec::ts), Some(codec::ts(at)));
        assert_eq!(owl.current, Some(0));
    }

    #[tokio::test]
    async fn clean_week_is_left_out_without_the_jar() {
        let db = Db::open_in_memory().await.unwrap();
        let facts = AchievementFacts { clean_week: Some(now()), ..AchievementFacts::default() };
        let list = db.record_achievements(&evaluate(&facts, now()), now(), false).await.unwrap();
        assert_eq!(list.len(), AchievementId::ALL.len() - 2);
        assert!(list.iter().all(|a| !a.id.needs_jar()));
        // And it was not recorded behind the person's back.
        let again = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        assert!(again.iter().find(|a| a.id == AchievementId::CleanWeek).unwrap().unseen);
    }

    #[tokio::test]
    async fn facts_count_people_images_tables_and_cilica() {
        let db = Db::open_in_memory().await.unwrap();
        db.create_note(NewNote { title: "Hub".into(), body_md: "![a](attachments/a.png)\n![b|center](attachments/b.png)".into(), ..NewNote::default() }).await.unwrap();
        db.create_note(NewNote { title: "One".into(), body_md: "[[Hub]]\n\n| a | b |\n|---|---|".into(), ..NewNote::default() }).await.unwrap();
        db.create_note(NewNote { title: "Two".into(), body_md: "[[Hub]] and [[One]]".into(), ..NewNote::default() }).await.unwrap();

        // Priya is in two meetings, Sam in one; you are not counted as someone you saved
        let priya = db.create_person("Priya", None).await.unwrap();
        db.create_person("Sam", None).await.unwrap();
        for title in ["Standup", "Review"] {
            let meeting = db.create_note(NewNote { title: title.into(), kind: NoteKind::Meeting, ..NewNote::default() }).await.unwrap();
            let speaker = db.create_speaker(meeting.id, NewSpeaker { label: "Priya".into(), color_index: 2, is_self: false, embedding: None }).await.unwrap();
            sqlx::query("UPDATE speakers SET person_id = ? WHERE id = ?").bind(priya.id.to_string()).bind(speaker.id.to_string()).execute(db.pool()).await.unwrap();
        }

        // Two conversations, one question with a kept answer, one finished scheduled run
        let at = codec::ts(now());
        for sql in [
            "INSERT INTO threads (id, created_at, updated_at) VALUES ('t1', ?1, ?1), ('t2', ?1, ?1)",
            "INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, kept) VALUES ('m1', 't1', 'u', 'user', '[]', ?1, 0), ('m2', 't1', 'u', 'assistant', '[]', ?1, 1)",
            "INSERT INTO tasks (id, name, prompt, scope_json, schedule_json, created_at) VALUES ('k', 'Review', '', '{}', '{}', ?1)",
            "INSERT INTO task_runs (id, task_id, started_at, status) VALUES ('r1', 'k', ?1, 'succeeded'), ('r2', 'k', ?1, 'failed')",
        ] {
            sqlx::query(sql).bind(&at).execute(db.pool()).await.unwrap();
        }

        let facts = db.achievement_facts(Utc::now(), None).await.unwrap();
        assert_eq!(facts.images, 2);
        assert!(facts.tables);
        assert_eq!((facts.links, facts.most_linked), (3, 2), "Hub is linked from two notes");
        assert_eq!((facts.people, facts.most_met), (2, 2));
        assert_eq!(facts.meetings.len(), 2);
        assert_eq!((facts.questions, facts.kept_answers, facts.conversations, facts.task_runs), (1, 1, 2, 1));
        assert!(!facts.imported);
    }

    #[tokio::test]
    async fn four_clean_weeks_in_a_row_make_a_clean_month() {
        let db = Db::open_in_memory().await.unwrap();
        for weeks_back in 1..=4 {
            let held = week_start(Utc::now()) - Duration::weeks(weeks_back) + Duration::days(1);
            let meeting = db.create_note(NewNote { title: "Standup".into(), kind: NoteKind::Meeting, started_at: Some(held), ..NewNote::default() }).await.unwrap();
            let (you, _) = db.ensure_channel_speakers(meeting.id).await.unwrap();
            db.upsert_segment(&line(meeting.id, you.id, 0, 2000, "Good morning, everyone.")).await.unwrap();
        }
        let facts = db.achievement_facts(Utc::now(), Some(&SwearJarSettings::default())).await.unwrap();
        assert_eq!(facts.clean_week, Some(week_start(Utc::now())));
        assert_eq!(facts.clean_month, facts.clean_week);
    }

    #[tokio::test]
    async fn a_new_achievement_already_earned_comes_quietly() {
        let db = Db::open_in_memory().await.unwrap();
        // Counted before by a build that kept only `true`: the first twelve are known
        sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, 'true')").bind(KNOWN_KEY).execute(db.pool()).await.unwrap();
        let t0 = now() - Duration::days(30);
        let facts = AchievementFacts { written: vec![t0; 60], started: Some(t0), ..AchievementFacts::default() };
        let list = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        let get = |id| list.iter().find(|a| a.id == id).unwrap().clone();
        assert!(get(AchievementId::FirstNote).unseen, "known before, so its toast is owed");
        assert!(!get(AchievementId::Fifty).unseen, "new in this build: history, no toast");
        assert!(get(AchievementId::Fifty).earned_at.is_some());

        // From now on the new ones are known too
        let stored: String = sqlx::query_scalar("SELECT value_json FROM settings WHERE key = ?").bind(KNOWN_KEY).fetch_one(db.pool()).await.unwrap();
        assert!(stored.contains("\"fifty\"") && stored.contains("\"leap_day\""));
    }

    #[tokio::test]
    async fn a_ladder_climbed_at_once_toasts_its_highest_step() {
        let db = Db::open_in_memory().await.unwrap();
        let t0 = now() - Duration::days(30);
        let mut facts = AchievementFacts { started: Some(t0), ..AchievementFacts::default() };
        db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();

        // An import of your own old notes: 120 at once
        facts.written = vec![t0; 120];
        let list = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        let owed: Vec<AchievementId> = list.iter().filter(|a| a.unseen).map(|a| a.id).collect();
        assert_eq!(owed, vec![AchievementId::Hundred]);
        let fifty = list.iter().find(|a| a.id == AchievementId::Fifty).unwrap();
        assert!(fifty.earned_at.is_some() && fifty.ladder == Some(AchievementLadder::Notes));
    }
}
