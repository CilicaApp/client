/**
 * About this note: the section at a note's foot, under Connections, closed until opened. A
 * written note shows, straight on the page (from its saved versions), its size and sentence over a
 * growth line you can point or drag along to go back to any sitting, then rows that open
 * (Cilica's share, when it is usually written) and its biggest day. A meeting says who spoke when
 * (from its transcript). Only what the note has is shown: one sitting gets no line.
 */
import { Fragment, useMemo, useState } from "react";
import type { MeetingAbout, NoteAbout, NoteKind, WrittenAbout } from "@/ipc/types";
import { clock, dayAndTime, duration, plural } from "@/lib/format";
import {
  AboutBlock,
  AboutCard,
  type AboutFact,
  AboutFacts,
  AboutHeadline,
  type AboutHeadlineState,
  AboutLegend,
  AboutList,
  AboutLoading,
  AboutMoment,
  AboutRow,
  AboutSection,
  AboutSentence,
  AboutShare,
  AboutTerm,
  GrowthLine,
  HourBars,
  SpokeChart,
} from "@/ui";
import { useAboutStore, useNoteAbout } from "./hooks";
import {
  count,
  growthStops,
  longDay,
  meetingSentence,
  minSec,
  percent,
  readingMinutes,
  type SentencePart,
  shortDay,
  stopChange,
  usualTime,
  writtenSentence,
  writtenSentenceParts,
} from "./model";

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
        <AboutFacts facts={[wordsFact(about.words)]} />
      )}
    </AboutSection>
  );
}

const wordsFact = (words: number): AboutFact => ({
  value: count(words),
  label: words === 1 ? "word" : "words",
});

function Written({ about, written }: { about: NoteAbout; written: WrittenAbout }) {
  const [active, setActive] = useState<number | null>(null);
  const [term, setTerm] = useState<SentencePart["term"] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string) => () => setOpen((now) => (now === key ? null : key));
  const { start, stops } = useMemo(() => growthStops(written), [written]);

  // One sitting (or one kept version) is a point, not a line: the sentence and counts only.
  const drawn = stops.length >= 2;
  const perVersion = written.sitting_starts.length === 0;
  const unit = perVersion ? "Version" : "Sitting";
  const total = written.your_words + written.cilica_words;
  const writes = written.hours.reduce((a, b) => a + b, 0);
  const first = written.growth[0];

  // The headline at rest, then at each stop; it keeps the height of the tallest of them.
  const states = useMemo(() => {
    const words = (n: number) => `${count(n)} ${n === 1 ? "word" : "words"}`;
    const rest: AboutHeadlineState = {
      value: words(about.words),
      detail: about.words > 0 ? `${readingMinutes(about.words)} min to read` : "",
      line: writtenSentence(written),
    };
    return [
      rest,
      ...stops.map((s, i) => ({
        value: words(s.total),
        detail: `${unit} ${i + 1} of ${stops.length}`,
        line: `${dayAndTime(s.at)} · ${stopChange(s)}`,
      })),
    ];
  }, [about.words, written, stops, unit]);
  const atStop = active !== null ? states[active + 1] : undefined;
  const shown = atStop ?? (states[0] as AboutHeadlineState);

  const sentence = writtenSentenceParts(written).map((part, i) =>
    part.term && drawn ? (
      <AboutTerm
        // biome-ignore lint/suspicious/noArrayIndexKey: the sentence's parts, in order
        key={i}
        active={term === part.term}
        onActiveChange={(on) => setTerm(on ? (part.term ?? null) : null)}
      >
        {part.text}
      </AboutTerm>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: the sentence's parts, in order
      <Fragment key={i}>{part.text}</Fragment>
    ),
  );

  return (
    <>
      <AboutCard>
        <AboutHeadline
          value={shown.value}
          detail={shown.detail}
          // At rest the sentence keeps its terms, which light parts of the line.
          line={atStop ? shown.line : sentence}
          states={states}
        />
        {drawn && first && (
          <GrowthLine
            start={start}
            totals={stops.map((s) => s.total)}
            active={active}
            onActive={setActive}
            glow={term === "sittings" ? "stops" : term === "days" ? "area" : null}
            stopLabel={(i) => {
              const s = stops[i];
              return s ? `${dayAndTime(s.at)}, ${count(s.total)} words, ${stopChange(s)}` : "";
            }}
            startLabel={`${written.history_trimmed ? "From" : "Started"} ${shortDay(first.at)}`}
            endLabel="Now"
            label={`How this note grew, ${plural(stops.length, unit.toLowerCase())}. Use the arrow keys to go through them.`}
          />
        )}
      </AboutCard>

      {(written.cilica_words > 0 || writes >= MIN_WRITES_FOR_HOURS || written.biggest_day) && (
        <AboutList>
          {written.cilica_words > 0 && (
            <AboutRow
              label="Written by Cilica"
              value={`${percent(written.cilica_words, total)}%`}
              open={open === "share"}
              onToggle={toggle("share")}
            >
              <AboutShare
                items={[
                  { label: `You, ${count(written.your_words)} words`, amount: written.your_words },
                  {
                    label: `Cilica, ${count(written.cilica_words)} words`,
                    amount: written.cilica_words,
                  },
                ]}
              />
            </AboutRow>
          )}
          {writes >= MIN_WRITES_FOR_HOURS && (
            <AboutRow
              label="Usually written"
              value={usualTime(written.hours)}
              open={open === "hours"}
              onToggle={toggle("hours")}
            >
              <HourBars
                hours={written.hours}
                label="When you wrote this note, by hour of the day."
              />
            </AboutRow>
          )}
          {written.biggest_day && (
            <AboutRow
              label="Biggest day"
              value={longDay(written.biggest_day.day)}
              detail={`${count(written.biggest_day.words)} words`}
            />
          )}
        </AboutList>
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
      {(silence || turn) && (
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
        </AboutBlock>
      )}
    </>
  );
}
