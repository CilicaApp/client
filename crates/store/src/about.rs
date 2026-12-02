//! About this note: what one note's own history says about it. Reads the note, its saved
//! versions, the link index and its transcript; owns no tables. Everything is counted here, no
//! model.
//!
//! What the versions can and cannot say. A version is the body as it was *before* a write, taken
//! at most every few minutes while you type ([`crate::notes::USER_SNAPSHOT_INTERVAL`]), always
//! before one of Cilica's edits, and only the newest [`crate::notes::MAX_VERSIONS_PER_NOTE`] are
//! kept. So the note's size over time, who a change came from and when you sat down to it are
//! all readable; how long you spent in a sitting is not (a short sitting leaves one timestamp),
//! and neither is how often the note was opened. Those are left out.

use std::collections::{HashMap, HashSet};

use chrono::{Datelike, NaiveDate, TimeDelta, TimeZone, Timelike};
use cilica_domain::{
    AboutSilence, AboutSpeaker, AboutTurn, AudioChannel, Author, BiggestDay, GrowthChange, GrowthPoint, Id, MeetingAbout, NoteAbout, NoteKind, RewrittenLine,
    Segment, Speaker, Timestamp, WrittenAbout, properties,
};

use crate::notes::{MAX_VERSIONS_PER_NOTE, strip_markdown_line};
use crate::{Db, OTHERS_LABEL, SELF_LABEL, StoreResult, codec};

/// Writes further apart than this are separate sittings.
const SITTING_GAP: TimeDelta = TimeDelta::minutes(30);
/// A gain or a cut smaller than this is not worth pointing at.
const MIN_CHANGE_WORDS: u32 = 10;
/// A line needs this many wordings before it counts as rewritten.
const MIN_WORDINGS: u32 = 3;
/// Rewritten lines shown.
const REWRITTEN_SHOWN: usize = 3;
/// Rewritten lines are cut to about this many characters.
const LINE_MAX: usize = 90;
/// Notes with more lines than this skip the line-by-line comparison.
const MAX_LINES: usize = 600;
/// Slices the meeting is cut into for "who spoke when".
const BINS: usize = 48;
/// Two lines by the same person closer than this are one turn.
const TURN_GAP_MS: u32 = 2_000;
/// A pause shorter than this is just breathing; longer than the cap is a break, not a silence.
const SILENCE_MIN_MS: u32 = 3_000;
const SILENCE_MAX_MS: u32 = 60_000;

// ---------- Written notes ---------- //

/// One saved state of a note: the body, when the write that replaced it began and whose it was.
pub struct Save<'a> {
    pub at: Timestamp,
    pub author: Author,
    pub body: &'a str,
}

/// The lines of a body that carry words, without properties, code fences or Markdown markers.
fn plain_lines(body_md: &str) -> Vec<String> {
    properties::body(body_md)
        .lines()
        .map(str::trim)
        .filter(|l| !l.starts_with("```") && !l.starts_with("~~~"))
        .map(strip_markdown_line)
        .filter(|l| !l.is_empty())
        .collect()
}

/// Words in a body, as a reader would count them.
pub fn word_count(body_md: &str) -> u32 {
    plain_lines(body_md).iter().map(|l| l.split_whitespace().count() as u32).sum()
}

/// Lowercased words of a line, for telling a reworded line from a new one.
fn word_set(line: &str) -> HashSet<String> {
    line.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

/// How alike two lines are: shared words over all words.
fn likeness(a: &HashSet<String>, b: &HashSet<String>) -> f32 {
    let all = a.union(b).count();
    if all == 0 { 0.0 } else { a.intersection(b).count() as f32 / all as f32 }
}

/// For each line of the newest body, how many wordings of it the bodies hold (oldest first). A
/// line in a later body that is not in the one before, but shares at least half its words with a
/// line that went missing, is that line reworded.
pub fn wordings(bodies: &[&str]) -> Vec<(String, u32)> {
    let mut current: Vec<(String, u32)> = Vec::new();
    for (i, body) in bodies.iter().enumerate() {
        let lines = plain_lines(body);
        if lines.len() > MAX_LINES {
            return Vec::new();
        }
        if i == 0 {
            current = lines.into_iter().map(|l| (l, 1)).collect();
            continue;
        }
        let kept: HashSet<&str> = lines.iter().map(String::as_str).collect();
        // Lines of the body before that this one no longer has, each claimed at most once.
        let mut gone: Vec<(HashSet<String>, u32, bool)> =
            current.iter().filter(|(l, _)| !kept.contains(l.as_str())).map(|(l, n)| (word_set(l), *n, false)).collect();
        let before: HashMap<&str, u32> = current.iter().map(|(l, n)| (l.as_str(), *n)).collect();
        let mut next = Vec::with_capacity(lines.len());
        for line in &lines {
            if let Some(n) = before.get(line.as_str()) {
                next.push((line.clone(), *n));
                continue;
            }
            let words = word_set(line);
            let best = gone
                .iter_mut()
                .filter(|(_, _, taken)| !taken)
                .map(|g| (likeness(&words, &g.0), g))
                .filter(|(score, _)| *score >= 0.5)
                .max_by(|a, b| a.0.total_cmp(&b.0));
            match best {
                Some((_, g)) => {
                    g.2 = true;
                    next.push((line.clone(), g.1 + 1));
                }
                None => next.push((line.clone(), 1)),
            }
        }
        current = next;
    }
    current
}

/// A line cut to fit beside its count.
fn clip(line: &str) -> String {
    if line.chars().count() <= LINE_MAX {
        return line.to_string();
    }
    format!("{}…", line.chars().take(LINE_MAX).collect::<String>().trim_end())
}

/// A written note's history. `saves` are its versions oldest first (each the body before a write
/// by `author` at `at`); `body` is the note now. `trimmed` says older versions were pruned.
pub fn written_about<Tz: TimeZone>(created_at: Timestamp, updated_at: Timestamp, body: &str, saves: &[Save<'_>], trimmed: bool, tz: &Tz) -> WrittenAbout {
    // The note's size at each state, split by who the words came from. The first state is yours.
    let first_at = if trimmed { saves.first().map_or(created_at, |s| s.at) } else { created_at };
    let first_words = word_count(saves.first().map_or(body, |s| s.body));
    let (mut yours, mut cilica) = (first_words, 0u32);
    let mut growth = vec![GrowthPoint { at: first_at, yours, cilica }];
    let mut biggest_jump: Option<GrowthChange> = None;
    let mut biggest_cut: Option<GrowthChange> = None;
    let mut by_day: HashMap<NaiveDate, u32> = HashMap::new();
    for (i, save) in saves.iter().enumerate() {
        // The state this write led to: the next version's body, or the note as it is now.
        let after = word_count(saves.get(i + 1).map_or(body, |s| s.body));
        let total = yours + cilica;
        // A point never sits before the one drawn before it, even if clocks disagreed.
        let at = if i + 1 == saves.len() { updated_at.max(save.at) } else { save.at }.max(growth.last().map_or(first_at, |p| p.at));
        if after >= total {
            let gained = after - total;
            match save.author {
                Author::User => yours += gained,
                Author::Ai => cilica += gained,
            }
            if gained >= MIN_CHANGE_WORDS && biggest_jump.as_ref().is_none_or(|b| gained > b.words) {
                biggest_jump = Some(GrowthChange { at, words: gained });
            }
            *by_day.entry(save.at.with_timezone(tz).date_naive()).or_default() += gained;
        } else {
            // A cut takes from both in proportion: nothing says whose words went.
            let lost = total - after;
            let from_cilica = ((lost as u64 * cilica as u64 + total as u64 / 2) / total as u64) as u32;
            cilica -= from_cilica.min(cilica);
            yours = after - cilica.min(after);
            cilica = after - yours;
            if lost >= MIN_CHANGE_WORDS && biggest_cut.as_ref().is_none_or(|b| lost > b.words) {
                biggest_cut = Some(GrowthChange { at, words: lost });
            }
        }
        growth.push(GrowthPoint { at, yours, cilica });
    }
    if growth.len() < 3 {
        growth.clear();
    }

    // When you wrote: the note's creation, each of your writes that left a version, and the last
    // write unless that was Cilica's.
    let mut times: Vec<Timestamp> = vec![created_at];
    times.extend(saves.iter().filter(|s| s.author == Author::User).map(|s| s.at));
    let last_was_cilica = saves.last().is_some_and(|s| s.author == Author::Ai && updated_at - s.at < TimeDelta::minutes(1));
    if !last_was_cilica {
        times.push(updated_at);
    }
    times.sort_unstable();
    let mut hours = vec![0u32; 24];
    for t in &times {
        hours[t.with_timezone(tz).hour() as usize] += 1;
    }
    let mut sitting_starts: Vec<Timestamp> = Vec::new();
    let mut last: Option<Timestamp> = None;
    for t in &times {
        if last.is_none_or(|l| *t - l >= SITTING_GAP) {
            sitting_starts.push(*t);
        }
        last = Some(*t);
    }
    let first_day = created_at.with_timezone(tz).date_naive();
    let last_day = times.last().copied().unwrap_or(updated_at).with_timezone(tz).date_naive();
    let days = (last_day - first_day).num_days().max(0) as u32 + 1;

    let biggest_day = (by_day.len() > 1)
        .then(|| by_day.into_iter().max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0))))
        .flatten()
        .filter(|(_, words)| *words >= MIN_CHANGE_WORDS)
        .map(|(day, words)| BiggestDay { day: format!("{:04}-{:02}-{:02}", day.year(), day.month(), day.day()), words });

    let mut bodies: Vec<&str> = saves.iter().map(|s| s.body).collect();
    bodies.push(body);
    let mut rewritten: Vec<(String, u32)> = wordings(&bodies).into_iter().filter(|(_, n)| *n >= MIN_WORDINGS).collect();
    // Most reworded first; ties keep the order they have in the note.
    rewritten.sort_by(|a, b| b.1.cmp(&a.1));
    rewritten.truncate(REWRITTEN_SHOWN);

    WrittenAbout {
        days,
        sittings: (!trimmed).then_some(sitting_starts.len() as u32),
        sitting_starts: if trimmed { Vec::new() } else { sitting_starts },
        hours,
        growth,
        your_words: yours,
        cilica_words: cilica,
        biggest_jump,
        biggest_cut,
        biggest_day,
        rewritten: rewritten.into_iter().map(|(text, versions)| RewrittenLine { text: clip(&text), versions }).collect(),
        history_trimmed: trimmed,
    }
}

// ---------- Meetings ---------- //

/// Question marks in a line, a run of them counted once.
fn question_marks(text: &str) -> u32 {
    let mut count = 0;
    let mut previous = ' ';
    for c in text.chars() {
        if (c == '?' || c == '？') && previous != '?' && previous != '？' {
            count += 1;
        }
        previous = c;
    }
    count
}

/// What a transcript says about a meeting, or None when nobody is heard in it. `names` gives each
/// speaker's display name; lines without a speaker go to "You" (the microphone) or "Others".
pub fn meeting_about(
    started_at: Option<Timestamp>,
    duration_ms: Option<u32>,
    segments: &[Segment],
    speakers: &[Speaker],
    names: &HashMap<Id, String>,
) -> Option<MeetingAbout> {
    let mut spoken: Vec<&Segment> = segments.iter().filter(|s| s.is_final && !s.text.trim().is_empty() && s.end_ms > s.start_ms).collect();
    if spoken.is_empty() {
        return None;
    }
    spoken.sort_by_key(|s| (s.start_ms, s.end_ms));
    let end = spoken.iter().map(|s| s.end_ms).max().unwrap_or(0).max(duration_ms.unwrap_or(0)).max(1);

    // Who each line belongs to: (name, colour, is self).
    let who = |s: &Segment| -> (String, u8, bool) {
        match s.speaker_id.and_then(|id| speakers.iter().find(|sp| sp.id == id)) {
            Some(sp) => (names.get(&sp.id).cloned().unwrap_or_else(|| sp.label.clone()), sp.color_index, sp.is_self),
            None if s.channel == AudioChannel::Mic => (SELF_LABEL.to_string(), 1, true),
            None => (OTHERS_LABEL.to_string(), 2, false),
        }
    };

    let mut people: Vec<AboutSpeaker> = Vec::new();
    let mut words_spoken = 0u32;
    let mut questions = 0u32;
    let mut longest_silence: Option<AboutSilence> = None;
    let mut turns: Vec<AboutTurn> = Vec::new();
    let mut reached = 0u32;
    for (i, s) in spoken.iter().enumerate() {
        let (name, color_index, is_self) = who(s);
        words_spoken += s.text.split_whitespace().count() as u32;
        questions += question_marks(&s.text);

        // Speaking time, whole and per slice of the meeting
        let idx = match people.iter().position(|p| p.name == name && p.is_self == is_self) {
            Some(idx) => idx,
            None => {
                people.push(AboutSpeaker { name: name.clone(), color_index, is_self, ms: 0, bins: vec![0; BINS] });
                people.len() - 1
            }
        };
        people[idx].ms += s.end_ms - s.start_ms;
        let slice = end as f64 / BINS as f64;
        let (first, last) = ((s.start_ms as f64 / slice) as usize, (((s.end_ms - 1) as f64) / slice) as usize);
        for bin in first..=last.min(BINS - 1) {
            let (from, to) = ((bin as f64 * slice).max(s.start_ms as f64), (((bin + 1) as f64) * slice).min(s.end_ms as f64));
            people[idx].bins[bin] += (to - from).max(0.0).round() as u32;
        }

        // The longest pause between two lines
        if i > 0 {
            let gap = s.start_ms.saturating_sub(reached);
            if (SILENCE_MIN_MS..=SILENCE_MAX_MS).contains(&gap) && longest_silence.as_ref().is_none_or(|b| gap > b.gap_ms) {
                longest_silence = Some(AboutSilence { gap_ms: gap, at_ms: reached });
            }
        }
        reached = reached.max(s.end_ms);

        // Turns: consecutive lines by the same person
        match turns.last_mut() {
            Some(t) if t.name == name && t.is_self == is_self && s.start_ms <= t.at_ms + t.ms + TURN_GAP_MS => t.ms = t.ms.max(s.end_ms - t.at_ms),
            _ => turns.push(AboutTurn { name, color_index, is_self, ms: s.end_ms - s.start_ms, at_ms: s.start_ms }),
        }
    }
    people.sort_by(|a, b| b.ms.cmp(&a.ms));
    // A turn only says something when there was someone else to take the next one.
    let longest_turn = (people.len() > 1).then(|| turns.into_iter().max_by_key(|t| t.ms)).flatten();

    Some(MeetingAbout { started_at, duration_ms, people: people.len() as u32, words_spoken, questions, speakers: people, longest_silence, longest_turn })
}

// ---------- The command ---------- //

impl Db {
    /// What a note's history says about it, in this computer's time zone.
    pub async fn note_about(&self, note_id: Id) -> StoreResult<NoteAbout> {
        self.note_about_in(note_id, &chrono::Local).await
    }

    /// [`Db::note_about`] with the time zone given, for tests.
    pub async fn note_about_in<Tz: TimeZone>(&self, note_id: Id, tz: &Tz) -> StoreResult<NoteAbout> {
        let note = self.get_note(note_id).await?;

        // Links: what this note links to, and what links here
        let links_in = self.backlinks(note_id).await?.linked.len() as u32;
        let links_out: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM note_links WHERE note_id = ? AND kind IN ('link','embed')")
            .bind(codec::id(note_id))
            .fetch_one(self.pool())
            .await?;

        let (written, meeting) = match note.kind {
            NoteKind::Manual => {
                let mut versions = self.list_note_versions(note_id).await?;
                versions.reverse();
                let trimmed = versions.len() as i64 >= MAX_VERSIONS_PER_NOTE;
                let saves: Vec<Save<'_>> = versions.iter().map(|v| Save { at: v.created_at, author: v.author, body: &v.body_md }).collect();
                (Some(written_about(note.created_at, note.updated_at, &note.body_md, &saves, trimmed, tz)), None)
            }
            NoteKind::Meeting => {
                let segments = self.list_segments(note_id).await?;
                let speakers = self.list_speakers(note_id).await?;
                let names = self.speaker_display_names(&speakers).await?;
                // The recording's length, else the meeting's start and end times
                let recorded: Option<i64> = sqlx::query_scalar("SELECT duration_ms FROM notes WHERE id = ?").bind(codec::id(note_id)).fetch_one(self.pool()).await?;
                let duration = recorded
                    .or_else(|| note.started_at.zip(note.ended_at).map(|(a, b)| (b - a).num_milliseconds()))
                    .and_then(|d| u32::try_from(d).ok())
                    .filter(|d| *d > 0);
                (None, meeting_about(note.started_at, duration, &segments, &speakers, &names))
            }
        };

        Ok(NoteAbout {
            note_id,
            kind: note.kind,
            created_at: note.created_at,
            updated_at: note.updated_at,
            words: word_count(&note.body_md),
            links_out: links_out.max(0) as u32,
            links_in,
            written,
            meeting,
        })
    }
}

#[cfg(test)]
mod tests {
    use chrono::{FixedOffset, TimeZone as _, Utc};
    use cilica_domain::new_id;

    use super::*;
    use crate::{NewNote, NewSpeaker};

    fn at(day: u32, hour: u32, minute: u32) -> Timestamp {
        Utc.with_ymd_and_hms(2026, 11, day, hour, minute, 0).unwrap()
    }

    fn words(n: usize) -> String {
        (0..n).map(|i| format!("w{i}")).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn counts_words_without_properties_or_markers() {
        assert_eq!(word_count("---\naliases: [Plan]\n---\n# Lisbon trip\n\n- Stay in **Alfama**\n```\ncode here\n```\n"), 7);
        assert_eq!(word_count(""), 0);
    }

    #[test]
    fn growth_splits_words_by_who_added_them() {
        let (a, b, c) = (words(100), words(160), words(220));
        // You wrote 100, then 60 more; Cilica added 60; you cut back to 110.
        let saves = [
            Save { at: at(4, 21, 0), author: Author::User, body: &a },
            Save { at: at(5, 22, 0), author: Author::Ai, body: &b },
            Save { at: at(9, 23, 0), author: Author::User, body: &c },
        ];
        let now = words(110);
        let about = written_about(at(4, 20, 0), at(9, 23, 30), &now, &saves, false, &Utc);

        let sizes: Vec<(u32, u32)> = about.growth.iter().map(|p| (p.yours, p.cilica)).collect();
        assert_eq!(sizes, vec![(100, 0), (160, 0), (160, 60), (80, 30)]);
        assert_eq!((about.your_words, about.cilica_words), (80, 30));
        assert_eq!(about.biggest_jump, Some(GrowthChange { at: at(4, 21, 0), words: 60 }));
        assert_eq!(about.biggest_cut, Some(GrowthChange { at: at(9, 23, 30), words: 110 }));
        assert_eq!(about.biggest_day, Some(BiggestDay { day: "2026-11-04".into(), words: 60 }));
        // Points never run backwards in time
        assert!(about.growth.windows(2).all(|p| p[0].at <= p[1].at));
    }

    #[test]
    fn sittings_are_your_writes_half_an_hour_apart() {
        let body = words(40);
        let saves = [
            Save { at: at(4, 21, 0), author: Author::User, body: &body },
            Save { at: at(4, 21, 10), author: Author::User, body: &body },
            // Cilica's edit is not you sitting down
            Save { at: at(6, 3, 0), author: Author::Ai, body: &body },
            Save { at: at(9, 23, 0), author: Author::User, body: &body },
        ];
        let about = written_about(at(4, 20, 55), at(9, 23, 20), &body, &saves, false, &Utc);
        assert_eq!(about.sittings, Some(2));
        assert_eq!(about.sitting_starts, vec![at(4, 20, 55), at(9, 23, 0)]);
        assert_eq!(about.days, 6);
        assert_eq!(about.hours[20], 1);
        assert_eq!(about.hours[21], 2);
        assert_eq!(about.hours[23], 2);
        assert_eq!(about.hours[3], 0);
    }

    #[test]
    fn hours_and_days_follow_the_local_clock() {
        let body = words(20);
        // 23:30 UTC on the 4th is 09:30 on the 5th in Brisbane
        let brisbane = FixedOffset::east_opt(10 * 3600).unwrap();
        let about = written_about(at(4, 23, 30), at(4, 23, 40), &body, &[], false, &brisbane);
        assert_eq!(about.hours[9], 2);
        assert_eq!(about.days, 1);
        assert!(about.growth.is_empty());
        assert_eq!(about.sittings, Some(1));
    }

    #[test]
    fn pruned_history_gives_no_sittings_and_starts_at_the_oldest_version() {
        let (a, b) = (words(50), words(70));
        let saves = [Save { at: at(8, 10, 0), author: Author::User, body: &a }, Save { at: at(9, 10, 0), author: Author::User, body: &b }];
        let about = written_about(at(1, 10, 0), at(9, 11, 0), &b, &saves, true, &Utc);
        assert_eq!(about.sittings, None);
        assert!(about.sitting_starts.is_empty());
        assert!(about.history_trimmed);
        assert_eq!(about.growth.first().map(|p| p.at), Some(at(8, 10, 0)));
    }

    #[test]
    fn rewritten_lines_follow_a_line_through_its_wordings() {
        let bodies = [
            "Three days in Lisbon\n\nEat late.",
            "Three days in Lisbon, on foot\n\nEat late.",
            "Three days in Lisbon, mostly on foot\n\nEat late.\n\nBook the tram museum.",
        ];
        let lines = wordings(&bodies);
        assert_eq!(lines, vec![("Three days in Lisbon, mostly on foot".to_string(), 3), ("Eat late.".to_string(), 1), ("Book the tram museum.".to_string(), 1)]);

        let saves: Vec<Save<'_>> = bodies[..2].iter().enumerate().map(|(i, b)| Save { at: at(4 + i as u32, 9, 0), author: Author::User, body: b }).collect();
        let about = written_about(at(4, 8, 0), at(6, 9, 0), bodies[2], &saves, false, &Utc);
        assert_eq!(about.rewritten, vec![RewrittenLine { text: "Three days in Lisbon, mostly on foot".into(), versions: 3 }]);
    }

    fn segment(note_id: Id, speaker_id: Option<Id>, channel: AudioChannel, start_ms: u32, end_ms: u32, text: &str) -> Segment {
        Segment { id: new_id(), note_id, speaker_id, channel, start_ms, end_ms, text: text.into(), is_final: true }
    }

    #[test]
    fn a_meeting_counts_speech_questions_silence_and_turns() {
        let note_id = new_id();
        let marco = Speaker { id: new_id(), note_id, label: "Person 2".into(), person_id: None, color_index: 3, is_self: false };
        let names = HashMap::from([(marco.id, "Marco".to_string())]);
        let segments = vec![
            segment(note_id, None, AudioChannel::Mic, 0, 10_000, "Shall we start? Who owns this??"),
            segment(note_id, Some(marco.id), AudioChannel::System, 10_500, 40_000, "I do. Pricing stays flat"),
            segment(note_id, Some(marco.id), AudioChannel::System, 41_000, 70_000, "until spring."),
            segment(note_id, None, AudioChannel::Mic, 84_000, 90_000, "Fine."),
            // Not final: ignored
            Segment { is_final: false, ..segment(note_id, None, AudioChannel::Mic, 90_000, 95_000, "um") },
        ];
        let about = meeting_about(None, Some(96_000), &segments, std::slice::from_ref(&marco), &names).unwrap();

        assert_eq!(about.people, 2);
        assert_eq!(about.words_spoken, 14);
        assert_eq!(about.questions, 2);
        assert_eq!(about.speakers[0].name, "Marco");
        assert_eq!(about.speakers[0].ms, 58_500);
        assert_eq!(about.speakers[0].color_index, 3);
        assert_eq!((about.speakers[1].name.as_str(), about.speakers[1].is_self, about.speakers[1].ms), (SELF_LABEL, true, 16_000));
        // Every slice of speech lands in a bin
        for s in &about.speakers {
            assert_eq!(s.bins.len(), BINS);
            assert!(s.bins.iter().sum::<u32>().abs_diff(s.ms) <= BINS as u32);
        }
        assert_eq!(about.longest_silence, Some(AboutSilence { gap_ms: 14_000, at_ms: 70_000 }));
        let turn = about.longest_turn.unwrap();
        assert_eq!((turn.name.as_str(), turn.at_ms, turn.ms), ("Marco", 10_500, 59_500));

        assert!(meeting_about(None, None, &[], &[], &HashMap::new()).is_none());
    }

    #[tokio::test]
    async fn reads_a_written_note_with_its_versions_and_links() {
        let db = Db::open_in_memory().await.unwrap();
        let plan = db.create_note(NewNote { title: "Lisbon trip plan".into(), body_md: "Three days.".into(), ..Default::default() }).await.unwrap();
        db.create_note(NewNote { title: "Packing".into(), body_md: "See [[Lisbon trip plan]].".into(), ..Default::default() }).await.unwrap();
        db.set_note_body(plan.id, "Three days, on foot. Pack with [[Packing]].", Author::User, None).await.unwrap();
        db.set_note_body(plan.id, "Three days, on foot. Pack with [[Packing]].\n\nBook the tram museum.", Author::Ai, None).await.unwrap();

        let about = db.note_about_in(plan.id, &Utc).await.unwrap();
        assert_eq!(about.kind, NoteKind::Manual);
        assert_eq!(about.words, 11);
        assert_eq!((about.links_out, about.links_in), (1, 1));
        assert!(about.meeting.is_none());
        let written = about.written.unwrap();
        assert_eq!(written.cilica_words, 4);
        assert_eq!(written.your_words, 7);
        assert_eq!(written.sittings, Some(1));
        assert_eq!(written.growth.len(), 3);
    }

    #[tokio::test]
    async fn reads_a_meeting_from_its_transcript() {
        let db = Db::open_in_memory().await.unwrap();
        let note = db.create_note(NewNote { title: "Roadmap review".into(), kind: NoteKind::Meeting, ..Default::default() }).await.unwrap();
        let sam = db.create_speaker(note.id, NewSpeaker { label: "Sam".into(), color_index: 2, is_self: false, embedding: None }).await.unwrap();
        db.upsert_segment(&segment(note.id, Some(sam.id), AudioChannel::System, 0, 5_000, "To be fair, who owns this?")).await.unwrap();
        db.upsert_segment(&segment(note.id, None, AudioChannel::Mic, 9_000, 12_000, "I do.")).await.unwrap();

        let about = db.note_about_in(note.id, &Utc).await.unwrap();
        assert!(about.written.is_none());
        let meeting = about.meeting.unwrap();
        assert_eq!((meeting.people, meeting.questions, meeting.words_spoken), (2, 1, 8));
        assert_eq!(meeting.speakers[0].name, "Sam");
        assert_eq!(meeting.longest_silence, Some(AboutSilence { gap_ms: 4_000, at_ms: 5_000 }));
    }
}
