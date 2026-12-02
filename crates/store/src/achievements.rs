//! Achievements and the count of audio transcribed on this computer.
//!
//! Achievements are counted from what is already stored (notes, versions, links, transcripts,
//! the swear jar) each time they are asked for: [`Db::achievement_facts`] reads the numbers,
//! [`evaluate`] turns them into where each achievement stands, and the `achievements` table only
//! remembers which were earned, when, and whether their toast was shown. The first time Cilica
//! looks, everything already earned is recorded as seen, so nobody gets a pile of toasts for
//! their history.
//!
//! The transcription totals live under one settings key ([`TOTALS_KEY`]): the pipeline adds each
//! recording's length by the engine that transcribed it, and meetings recorded before the count
//! existed are added once ([`Db::backfill_transcribed`]).

use std::collections::{BTreeSet, HashMap};

use cilica_domain::chrono::{DateTime, Datelike, Duration, Local, NaiveDate, TimeZone, Timelike};
use cilica_domain::{Achievement, AchievementId, SwearJarSettings, Timestamp};
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::codec::{self, parse_ts};
use crate::{Db, StoreResult, WELCOME_TITLE, week_start};

/// Settings key of the transcription totals.
const TOTALS_KEY: &str = "transcription.totals";
/// Settings key set once achievements have been counted for the first time.
const STARTED_KEY: &str = "achievements.started";

/// Notes for Hundred.
const HUNDRED_NOTES: u32 = 100;
/// Words in one month for Ten thousand words.
const MONTH_WORDS: u32 = 10_000;
/// Links for Joined up.
const LINKS: u32 = 50;
/// Minutes for Marathon.
const MARATHON_MINUTES: u32 = 180;
/// Good listener: your share of the talking has to be under this, in percent.
const LISTENER_PCT: u32 = 20;
/// Good listener only looks at meetings with at least this much talking.
const LISTENER_MIN_MS: i64 = 10 * 60 * 1000;
/// People for Full house.
const FULL_HOUSE: u32 = 8;
/// Hours for Off the record.
const LOCAL_HOURS: u32 = 100;
/// Nights for Night owl, mornings for Early bird.
const NIGHTS: u32 = 10;
/// Night owl counts writing from midnight until this hour; Early bird from here until 6.
const NIGHT_ENDS: u32 = 4;
const MORNING_ENDS: u32 = 6;
/// Days for A year in.
const YEAR_DAYS: u32 = 365;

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
    /// When each of your own notes was made, oldest first (not imported, not the welcome note,
    /// not in Trash).
    pub written: Vec<Timestamp>,
    /// The oldest note Cilica made here, of any kind: the day you started.
    pub started: Option<Timestamp>,
    /// Words in the notes of your fullest month.
    pub month_words: u32,
    /// Links and embeds between notes.
    pub links: u32,
    /// The longest meeting in minutes, and when it was held.
    pub longest_meeting: Option<(u32, Timestamp)>,
    /// The smallest share of a meeting you spoke, in percent, and when it was held.
    pub quietest: Option<(u32, Timestamp)>,
    /// The most people heard in one meeting, and when it was held.
    pub most_people: Option<(u32, Timestamp)>,
    /// The end of a finished week that had meetings and no coins in the jar.
    pub clean_week: Option<Timestamp>,
    /// Minutes of audio transcribed on this computer.
    pub local_minutes: u32,
    /// Nights you wrote after midnight, and mornings you wrote before six.
    pub nights: u32,
    pub mornings: u32,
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

/// Where every achievement stands at `now`, in the order Settings lists them.
pub fn evaluate(facts: &AchievementFacts, now: Timestamp) -> Vec<Standing> {
    let notes = facts.written.len() as u32;
    let reached = |current: u32, target: u32| current >= target;
    AchievementId::ALL
        .into_iter()
        .map(|id| {
            let (current, target, met, since) = match id {
                AchievementId::FirstNote => (Some(notes.min(1)), 1, notes >= 1, facts.written.first().copied()),
                AchievementId::Hundred => (Some(notes), HUNDRED_NOTES, reached(notes, HUNDRED_NOTES), facts.written.get(HUNDRED_NOTES as usize - 1).copied()),
                AchievementId::TenThousandWords => (Some(facts.month_words), MONTH_WORDS, reached(facts.month_words, MONTH_WORDS), None),
                AchievementId::JoinedUp => (Some(facts.links), LINKS, reached(facts.links, LINKS), None),
                AchievementId::Marathon => {
                    let longest = facts.longest_meeting;
                    (longest.map(|m| m.0), MARATHON_MINUTES, longest.is_some_and(|m| m.0 >= MARATHON_MINUTES), longest.map(|m| m.1))
                }
                AchievementId::GoodListener => {
                    let quietest = facts.quietest;
                    (quietest.map(|q| q.0), LISTENER_PCT, quietest.is_some_and(|q| q.0 < LISTENER_PCT), quietest.map(|q| q.1))
                }
                AchievementId::FullHouse => {
                    let most = facts.most_people;
                    (most.map(|m| m.0), FULL_HOUSE, most.is_some_and(|m| m.0 >= FULL_HOUSE), most.map(|m| m.1))
                }
                AchievementId::CleanWeek => (Some(u32::from(facts.clean_week.is_some())), 1, facts.clean_week.is_some(), facts.clean_week),
                AchievementId::OffTheRecord => {
                    let hours = facts.local_minutes / 60;
                    (Some(hours), LOCAL_HOURS, reached(hours, LOCAL_HOURS), None)
                }
                AchievementId::NightOwl => (Some(facts.nights), NIGHTS, reached(facts.nights, NIGHTS), None),
                AchievementId::EarlyBird => (Some(facts.mornings), NIGHTS, reached(facts.mornings, NIGHTS), None),
                AchievementId::YearIn => {
                    let days = facts.started.map(|t| (now - t).num_days().max(0) as u32);
                    let anniversary = facts.started.map(|t| t + Duration::days(i64::from(YEAR_DAYS)));
                    (days, YEAR_DAYS, days.is_some_and(|d| d >= YEAR_DAYS), anniversary)
                }
            };
            // A date in the facts is only an earned date once the achievement is met.
            Standing { id, current, target, met, since: since.filter(|_| met) }
        })
        .collect()
}

/// Nights and mornings in `times`: the local dates with something written before
/// [`NIGHT_ENDS`], and those with something written from then until [`MORNING_ENDS`].
pub fn nights_and_mornings<Tz: TimeZone>(times: &[Timestamp], tz: &Tz) -> (u32, u32) {
    let (mut nights, mut mornings): (BTreeSet<NaiveDate>, BTreeSet<NaiveDate>) = Default::default();
    for t in times {
        let local = t.with_timezone(tz);
        if local.hour() < NIGHT_ENDS {
            nights.insert(local.date_naive());
        } else if local.hour() < MORNING_ENDS {
            mornings.insert(local.date_naive());
        }
    }
    (nights.len() as u32, mornings.len() as u32)
}

impl Db {
    /// The numbers behind the achievements, with local time read in `now`'s time zone. `jar` is
    /// how the swear jar counts, or `None` when it is off (Clean week is then left alone).
    pub async fn achievement_facts<Tz: TimeZone>(&self, now: DateTime<Tz>, jar: Option<&SwearJarSettings>) -> StoreResult<AchievementFacts> {
        let tz = now.timezone();

        // Your own notes: when each was made, and the words in each month's notes
        let mut written = Vec::new();
        let mut months: HashMap<(i32, u32), u32> = HashMap::new();
        for row in sqlx::query(
            "SELECT created_at, body_md FROM notes WHERE kind = 'manual' AND deleted_at IS NULL AND import_provider IS NULL AND title <> ? ORDER BY created_at ASC",
        )
        .bind(WELCOME_TITLE)
        .fetch_all(self.pool())
        .await?
        {
            let at = parse_ts(&row.try_get::<String, _>("created_at")?)?;
            let words = row.try_get::<String, _>("body_md")?.split_whitespace().count() as u32;
            let local = at.with_timezone(&tz);
            *months.entry((local.year(), local.month())).or_default() += words;
            written.push(at);
        }
        let started: Option<String> = sqlx::query_scalar("SELECT min(created_at) FROM notes WHERE import_provider IS NULL").fetch_one(self.pool()).await?;

        // When you wrote: each note's start and every save of your own after it
        let mut times = written.clone();
        for at in sqlx::query_scalar::<_, String>(
            "SELECT v.created_at FROM note_versions v JOIN notes n ON n.id = v.note_id \
             WHERE v.author = 'user' AND n.kind = 'manual' AND n.import_provider IS NULL",
        )
        .fetch_all(self.pool())
        .await?
        {
            times.push(parse_ts(&at)?);
        }
        let (nights, mornings) = nights_and_mornings(&times, &tz);

        // Links between notes, once the index has caught up with the latest saves
        self.refresh_link_index().await?;
        let links: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM note_links l JOIN notes n ON n.id = l.note_id WHERE l.kind IN ('link', 'embed') AND n.deleted_at IS NULL",
        )
        .fetch_one(self.pool())
        .await?;

        // Meetings: the longest, the one you said least in, the one with most people
        let longest = sqlx::query(
            "SELECT duration_ms, COALESCE(started_at, created_at) AS at FROM notes \
             WHERE kind = 'meeting' AND deleted_at IS NULL AND duration_ms IS NOT NULL ORDER BY duration_ms DESC LIMIT 1",
        )
        .fetch_optional(self.pool())
        .await?;
        let longest_meeting = match longest {
            Some(row) => Some(((row.try_get::<i64, _>("duration_ms")?.max(0) / 60_000) as u32, parse_ts(&row.try_get::<String, _>("at")?)?)),
            None => None,
        };
        let mut quietest: Option<(u32, Timestamp)> = None;
        let mut most_people: Option<(u32, Timestamp)> = None;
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
            let people = row.try_get::<i64, _>("people")?.max(0) as u32;
            // The first meeting to reach a number keeps it, so the date is when it first happened.
            if most_people.is_none_or(|m| people > m.0) {
                most_people = Some((people, at));
            }
            if total >= LISTENER_MIN_MS && mine > 0 && mine < total {
                let pct = (mine * 100 / total) as u32;
                if quietest.is_none_or(|q| pct < q.0) {
                    quietest = Some((pct, at));
                }
            }
        }

        // A finished week with meetings and an empty jar, newest first
        let mut clean_week = None;
        if let Some(prefs) = jar {
            let jar = self.swear_jar(week_start(now), prefs).await?;
            let finished = jar.weeks.len().saturating_sub(1);
            for week in jar.weeks[..finished].iter().rev().filter(|w| w.count == 0) {
                let end = week.start + Duration::days(7);
                let met: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM notes n WHERE n.kind = 'meeting' AND n.deleted_at IS NULL \
                       AND COALESCE(n.started_at, n.created_at) >= ? AND COALESCE(n.started_at, n.created_at) < ? \
                       AND EXISTS(SELECT 1 FROM segments s WHERE s.note_id = n.id AND s.is_final = 1))",
                )
                .bind(codec::ts(week.start))
                .bind(codec::ts(end))
                .fetch_one(self.pool())
                .await?;
                if met {
                    clean_week = Some(end);
                    break;
                }
            }
        }

        Ok(AchievementFacts {
            written,
            started: started.as_deref().map(parse_ts).transpose()?,
            month_words: months.values().copied().max().unwrap_or(0),
            links: links.max(0) as u32,
            longest_meeting,
            quietest,
            most_people,
            clean_week,
            local_minutes: (self.transcribed_totals().await?.local_ms / 60_000).min(u64::from(u32::MAX)) as u32,
            nights,
            mornings,
        })
    }

    /// Every achievement as Settings shows it, recording the ones newly earned. `jar` is how the
    /// swear jar counts, or `None` when it is off or put away, which leaves Clean week out.
    pub async fn achievements(&self, jar: Option<&SwearJarSettings>) -> StoreResult<Vec<Achievement>> {
        let now = Local::now();
        let facts = self.achievement_facts(now.clone(), jar).await?;
        self.record_achievements(&evaluate(&facts, now.to_utc()), now.to_utc(), jar.is_some()).await
    }

    /// Record the standings that are newly met and return the list for Settings. The first call
    /// ever records what is already earned as seen.
    pub async fn record_achievements(&self, standings: &[Standing], now: Timestamp, with_jar: bool) -> StoreResult<Vec<Achievement>> {
        let mut tx = self.begin_write().await?;
        let first_look: bool = !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM settings WHERE key = ?)").bind(STARTED_KEY).fetch_one(&mut *tx).await?;
        let mut earned: HashMap<String, (Timestamp, bool)> = HashMap::new();
        for row in sqlx::query("SELECT id, earned_at, seen FROM achievements").fetch_all(&mut *tx).await? {
            earned.insert(row.try_get("id")?, (parse_ts(&row.try_get::<String, _>("earned_at")?)?, row.try_get::<bool, _>("seen")?));
        }
        for standing in standings.iter().filter(|s| s.met && (with_jar || s.id != AchievementId::CleanWeek)) {
            if earned.contains_key(standing.id.key()) {
                continue;
            }
            // Never dated in the future: an anniversary met exactly now rounds to now.
            let at = standing.since.map_or(now, |since| since.min(now));
            sqlx::query("INSERT INTO achievements (id, earned_at, seen) VALUES (?, ?, ?)")
                .bind(standing.id.key())
                .bind(codec::ts(at))
                .bind(first_look)
                .execute(&mut *tx)
                .await?;
            earned.insert(standing.id.key().to_string(), (at, first_look));
        }
        if first_look {
            sqlx::query("INSERT INTO settings (key, value_json) VALUES (?, 'true')").bind(STARTED_KEY).execute(&mut *tx).await?;
        }
        tx.commit().await?;

        Ok(standings
            .iter()
            .filter(|s| with_jar || s.id != AchievementId::CleanWeek)
            .map(|s| {
                let record = earned.get(s.id.key());
                Achievement {
                    id: s.id,
                    group: s.id.group(),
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
            month_words: 10_000,
            links: 49,
            longest_meeting: Some((181, t0)),
            quietest: Some((20, t0)),
            most_people: Some((8, t0)),
            clean_week: None,
            local_minutes: 100 * 60 - 1,
            nights: 10,
            mornings: 9,
        };
        let now = t0 + Duration::days(365);
        let all = evaluate(&facts, now);
        let met = |id| standing(&all, id).met;
        assert_eq!(standing(&all, AchievementId::FirstNote).since, Some(t0));
        assert_eq!(standing(&all, AchievementId::Hundred).since, Some(written[99]), "the hundredth note dates it");
        assert!(met(AchievementId::TenThousandWords) && met(AchievementId::Marathon) && met(AchievementId::FullHouse) && met(AchievementId::NightOwl));
        assert!(!met(AchievementId::JoinedUp) && !met(AchievementId::EarlyBird) && !met(AchievementId::CleanWeek));
        assert!(!met(AchievementId::GoodListener), "a fifth exactly is not under a fifth");
        assert!(!met(AchievementId::OffTheRecord), "a minute short of 100 hours");
        assert_eq!(standing(&all, AchievementId::OffTheRecord).current, Some(99));
        assert!(met(AchievementId::YearIn));
        assert_eq!(standing(&all, AchievementId::YearIn).since, Some(now));
        assert!(!standing(&evaluate(&facts, now - Duration::days(1)), AchievementId::YearIn).met);
    }

    #[test]
    fn nights_and_mornings_follow_local_time() {
        let tz = FixedOffset::east_opt(10 * 3600).unwrap();
        let at = |d, h, m| tz.with_ymd_and_hms(2026, 11, d, h, m, 0).unwrap().to_utc();
        // Two saves in one night count once; 03:59 is night, 04:00 is morning, 06:00 is neither.
        let times = [at(2, 0, 30), at(2, 3, 59), at(3, 1, 0), at(4, 4, 0), at(5, 5, 59), at(6, 6, 0), at(7, 23, 0)];
        assert_eq!(nights_and_mornings(&times, &tz), (2, 2));
        // The same moments read in UTC fall on other hours.
        assert_ne!(nights_and_mornings(&times, &Utc), (2, 2));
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
        assert_eq!(first.len(), 12);

        // Later: ten nights of writing. Earned now, and waiting for its toast.
        facts.nights = 10;
        let at = now();
        let later = db.record_achievements(&evaluate(&facts, at), at, true).await.unwrap();
        let owl = later.iter().find(|a| a.id == AchievementId::NightOwl).unwrap();
        assert_eq!(owl.earned_at, Some(at));
        assert!(owl.unseen);
        assert_eq!(owl.group, cilica_domain::AchievementGroup::Time);

        // Seen once, and it stays earned with its date even if the numbers drop.
        db.mark_achievements_seen(&[AchievementId::NightOwl]).await.unwrap();
        facts.nights = 0;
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
        assert_eq!(list.len(), 11);
        assert!(list.iter().all(|a| a.id != AchievementId::CleanWeek));
        // And it was not recorded behind the person's back.
        let again = db.record_achievements(&evaluate(&facts, now()), now(), true).await.unwrap();
        assert!(again.iter().find(|a| a.id == AchievementId::CleanWeek).unwrap().unseen);
    }
}
