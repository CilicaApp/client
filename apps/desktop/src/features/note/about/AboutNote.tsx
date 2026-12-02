/**
 * About this note: the section at a note's foot, under Connections, closed until opened. A
 * written note says how it grew and when it was written (from its saved versions); a meeting
 * says who spoke when (from its transcript). Only what the note has is shown: one sitting gets
 * the sentence and the counts, no chart.
 */
import type { MeetingAbout, NoteAbout, NoteKind, WrittenAbout } from "@/ipc/types";
import { clock, duration, plural } from "@/lib/format";
import {
  AboutBlock,
  AboutCaptions,
  AboutColumns,
  type AboutFact,
  AboutFacts,
  AboutLegend,
  type AboutLegendItem,
  AboutLoading,
  AboutMoment,
  AboutSection,
  AboutSentence,
  GrowthChart,
  type GrowthMark,
  HourBars,
  SpokeChart,
} from "@/ui";
import { useAboutStore, useNoteAbout } from "./hooks";
import {
  count,
  longDay,
  meetingSentence,
  minSec,
  percent,
  readingMinutes,
  shortDay,
  writtenSentence,
} from "./model";

/** Your words and Cilica's in "How it grew": two of the speaker colours. */
const YOURS = 1;
const CILICAS = 5;
/** Writes needed before the hours of the day are worth drawing. */
const MIN_WRITES_FOR_HOURS = 3;

export function AboutNote({
  noteId,
  kind,
  updatedAt,
}: {
  noteId: string;
  kind: NoteKind;
  updatedAt: string;
}) {
  const open = useAboutStore((s) => s.open);
  const toggle = useAboutStore((s) => s.toggle);
  const { data } = useNoteAbout(noteId, updatedAt, open);
  // Numbers kept from the note shown before are not this note's.
  const about = data?.note_id === noteId ? data : undefined;
  return (
    <AboutSection
      title={kind === "meeting" ? "About this meeting" : "About this note"}
      open={open}
      onToggle={toggle}
    >
      {!open ? null : !about ? (
        <AboutLoading />
      ) : about.written ? (
        <Written about={about} written={about.written} />
      ) : about.meeting ? (
        <Meeting about={about} meeting={about.meeting} />
      ) : (
        <AboutFacts facts={[wordsFact(about.words), ...linkFacts(about)]} />
      )}
    </AboutSection>
  );
}

const wordsFact = (words: number): AboutFact => ({
  value: count(words),
  label: words === 1 ? "word" : "words",
});

/** Links as counts, for a note with nothing else to say. */
function linkFacts(about: NoteAbout): AboutFact[] {
  return [
    { value: count(about.links_out), label: about.links_out === 1 ? "link out" : "links out" },
    { value: count(about.links_in), label: about.links_in === 1 ? "link in" : "links in" },
  ];
}

/** "Links to 4 notes, linked from 7", or nothing when it has neither. */
function LinksMoment({ about }: { about: NoteAbout }) {
  if (about.links_out === 0 && about.links_in === 0) return null;
  const parts = [
    about.links_out > 0 ? `to ${plural(about.links_out, "note")}` : null,
    about.links_in > 0 ? `from ${about.links_in}` : null,
  ].filter(Boolean);
  return <AboutMoment label="Links" value={parts.join(", ")} />;
}

function Written({ about, written }: { about: NoteAbout; written: WrittenAbout }) {
  const total = written.your_words + written.cilica_words;
  const facts: AboutFact[] = [wordsFact(about.words)];
  if (about.words > 0)
    facts.push({ value: `${readingMinutes(about.words)} min`, label: "to read" });
  if (written.sittings !== null) {
    facts.push({
      value: count(written.sittings),
      label: written.sittings === 1 ? "sitting" : "sittings",
    });
  }
  if (written.days > 1) facts.push({ value: count(written.days), label: "days" });

  const first = written.growth[0];
  const marks: GrowthMark[] = [];
  const captions: string[] = [];
  if (first) {
    captions.push(`${written.history_trimmed ? "From" : "Started"} ${shortDay(first.at)}`);
    if (written.biggest_jump) {
      marks.push({ at: Date.parse(written.biggest_jump.at), kind: "jump" });
      captions.push(
        `Grew ${count(written.biggest_jump.words)} words, ${shortDay(written.biggest_jump.at)}`,
      );
    }
    if (written.biggest_cut) {
      marks.push({ at: Date.parse(written.biggest_cut.at), kind: "cut" });
      captions.push(
        `Cut ${count(written.biggest_cut.words)} words, ${shortDay(written.biggest_cut.at)}`,
      );
    }
    captions.push(`Now ${count(total)}`);
  }
  const legend: AboutLegendItem[] = [
    { label: "You", value: `${percent(written.your_words, total)}%`, color: YOURS },
  ];
  if (written.cilica_words > 0) {
    legend.push({
      label: "Cilica",
      value: `${percent(written.cilica_words, total)}%`,
      color: CILICAS,
    });
  }

  const writes = written.hours.reduce((a, b) => a + b, 0);
  const hasMoments =
    written.rewritten.length > 0 ||
    written.biggest_day !== null ||
    about.links_out > 0 ||
    about.links_in > 0;

  return (
    <>
      <AboutSentence>{writtenSentence(written)}</AboutSentence>
      <AboutFacts facts={facts} />
      {first && (
        <AboutBlock title="How it grew">
          <GrowthChart
            samples={written.growth.map((p) => ({
              at: Date.parse(p.at),
              lower: p.yours,
              upper: p.cilica,
            }))}
            colors={[YOURS, CILICAS]}
            ticks={written.sitting_starts.map((at) => Date.parse(at))}
            marks={marks}
            label={`Words in this note over time, from ${count(first.yours + first.cilica)} to ${count(total)}.`}
          />
          <AboutCaptions captions={captions} />
          <AboutLegend items={legend} />
        </AboutBlock>
      )}
      {(writes >= MIN_WRITES_FOR_HOURS || hasMoments) && (
        <AboutColumns>
          {writes >= MIN_WRITES_FOR_HOURS && (
            <AboutBlock title="When you wrote it">
              <HourBars
                hours={written.hours}
                label="When you wrote this note, by hour of the day."
              />
            </AboutBlock>
          )}
          {hasMoments && (
            <AboutBlock title="Moments">
              {written.rewritten.map((line) => (
                <AboutMoment
                  key={line.text}
                  label="Reworded"
                  value={`“${line.text}”`}
                  detail={`${line.versions} wordings`}
                />
              ))}
              {written.biggest_day && (
                <AboutMoment
                  label="Biggest day"
                  value={longDay(written.biggest_day.day)}
                  detail={`${count(written.biggest_day.words)} words`}
                />
              )}
              <LinksMoment about={about} />
            </AboutBlock>
          )}
        </AboutColumns>
      )}
    </>
  );
}

function Meeting({ about, meeting }: { about: NoteAbout; meeting: MeetingAbout }) {
  const spoken = meeting.speakers.reduce((sum, s) => sum + s.ms, 0);
  const facts: AboutFact[] = [];
  if (meeting.duration_ms) facts.push({ value: duration(meeting.duration_ms), label: "long" });
  facts.push(
    { value: count(meeting.people), label: meeting.people === 1 ? "person" : "people" },
    { value: count(meeting.words_spoken), label: "words spoken" },
    { value: count(meeting.questions), label: meeting.questions === 1 ? "question" : "questions" },
  );
  const turn = meeting.longest_turn;
  const silence = meeting.longest_silence;
  return (
    <>
      <AboutSentence>
        {meetingSentence(meeting, meeting.started_at ?? about.created_at)}
      </AboutSentence>
      <AboutFacts facts={facts} />
      <AboutBlock title="Who spoke when">
        <SpokeChart
          layers={meeting.speakers.map((s) => ({
            key: `${s.is_self ? "self" : "other"}:${s.name}`,
            color: s.color_index,
            bins: s.bins,
          }))}
          label={`Who spoke when: ${meeting.speakers.map((s) => `${s.name} ${percent(s.ms, spoken)}%`).join(", ")}.`}
        />
        <AboutLegend
          items={meeting.speakers.map((s) => ({
            label: s.name,
            value: `${percent(s.ms, spoken)}%`,
            color: s.color_index,
          }))}
        />
      </AboutBlock>
      {(silence || turn || about.links_out > 0 || about.links_in > 0) && (
        <AboutBlock title="Moments">
          {silence && (
            <AboutMoment
              label="Longest silence"
              value={minSec(silence.gap_ms)}
              detail={`at ${clock(silence.at_ms)}`}
            />
          )}
          {turn && (
            <AboutMoment
              label="Longest turn"
              value={`${turn.name}, ${minSec(turn.ms)}`}
              detail={`at ${clock(turn.at_ms)}`}
            />
          )}
          <LinksMoment about={about} />
        </AboutBlock>
      )}
    </>
  );
}
