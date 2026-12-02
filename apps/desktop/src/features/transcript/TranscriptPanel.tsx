/**
 * The Transcript side of a note: speaker turns with avatar, name and timecode; live mode with
 * partial segments refining in place, auto-scroll that pauses when you scroll up and a "Jump to
 * live" chip; speaker naming and voiceprint suggestions; playback with seek and the current
 * segment highlighted; find (⌘F); and search hits (`atMs`) scrolled to and washed.
 * Turns are windowed, so an hour-long meeting scrolls as smoothly as a short one.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { AudioLines, ChevronDown, ChevronUp, Mic, Settings2, UsersRound, X } from "lucide-react";
import { AnimatePresence } from "motion/react";
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { formatAccelerator, ShortcutTip, useAction, useShortcut } from "@/app/keybinds";
import { isMac } from "@/app/platform";
import { openSettings } from "@/app/router";
import { useBandSlot } from "@/features/note/bandSlot";
import { useActivePane } from "@/features/note/pane";
import { usePeople } from "@/features/people/hooks";
import { isLive, useRecordingState, useToggleRecording } from "@/features/recorder/hooks";
import { useSwearMarks } from "@/features/swearjar/hooks";
import type {
  Person,
  Quote,
  Segment,
  Speaker,
  SpeakerDetection,
  SpeakerSuggestion,
} from "@/ipc/types";
import { clock } from "@/lib/format";
import {
  Avatar,
  Button,
  Chip,
  EmptyState,
  IconButton,
  InlinePrompt,
  JumpChip,
  PageColumn,
  ScrollArea,
  SearchField,
  SegmentText,
  SkeletonText,
  TranscriptNotice,
  TurnTime,
  Utterance,
  useTranscriptFlip,
} from "@/ui";
import { BandPlayer } from "./BandPlayer";
import {
  useAudioSource,
  useDeclinedSuggestions,
  useDismissedNotices,
  useSpeakerActions,
  useSpeakerSuggestions,
  useTranscript,
} from "./hooks";
import {
  type FindMatch,
  findMatches,
  groupTurns,
  PENDING_LOOK,
  type SpeakerLook,
  segmentAt,
  speakerLook,
  speakerRoster,
  speakersLive,
  type Turn,
  turnIndexAt,
} from "./model";
import { SpeakerMenu } from "./SpeakerMenu";
import { type SpeakerEntry, SpeakersPopover } from "./SpeakersPopover";
import { useAudioPlayer } from "./useAudioPlayer";
import { useSegmentMotion } from "./useSegmentMotion";
import { useWordSelection } from "./useWordSelection";
import { WordsMenu } from "./WordsMenu";

export interface TranscriptPanelProps {
  noteId: string;
  isMeeting: boolean;
  atMs?: number;
}

export function TranscriptPanel({ noteId, isMeeting, atMs }: TranscriptPanelProps) {
  const { data: transcript, isLoading } = useTranscript(noteId);
  const recording = useRecordingState();
  const live = isLive(recording) && recording.note_id === noteId;
  const toggle = useToggleRecording();
  const pendingSpeakers = speakersLive(recording, noteId);

  if (isLoading || !transcript) {
    return (
      <ScrollArea>
        <PageColumn>
          <SkeletonText lines={6} />
        </PageColumn>
      </ScrollArea>
    );
  }
  if (transcript.segments.length === 0) {
    return (
      <ScrollArea>
        {live ? (
          <EmptyState art="transcript" title="Listening" className="nt-empty-page">
            Cilica is ready to transcribe. Words appear here as soon as someone speaks.
          </EmptyState>
        ) : isMeeting ? (
          <EmptyState
            art="transcript"
            title="No speech in this recording"
            className="nt-empty-page"
            actions={
              <Button
                variant="secondary"
                icon={Settings2}
                iconMotion="gear"
                onClick={() => openSettings("recording")}
              >
                Check recording settings
              </Button>
            }
          >
            Cilica heard nobody speak. Check that the right microphone is chosen and that Cilica can
            hear call audio before your next meeting.
          </EmptyState>
        ) : (
          <EmptyState
            art="transcript"
            title="No transcript for this note"
            className="nt-empty-page"
            tip={<ShortcutTip action="recording.toggle">Start recording from anywhere</ShortcutTip>}
            actions={
              <Button
                variant="primary"
                icon={Mic}
                iconMotion="mic"
                onClick={() => void toggle("manual", noteId)}
              >
                Record into this note
              </Button>
            }
          >
            Record a meeting into this note and every word appears here, labelled by speaker. What
            you have written stays and is woven into the summary.
          </EmptyState>
        )}
      </ScrollArea>
    );
  }
  return (
    <TranscriptBody
      key={noteId}
      noteId={noteId}
      speakers={transcript.speakers}
      segments={transcript.segments}
      hasAudio={transcript.has_audio}
      timed={transcript.timed}
      quotes={transcript.quotes}
      durationMs={
        transcript.duration_ms ?? transcript.segments[transcript.segments.length - 1]?.end_ms ?? 0
      }
      live={live}
      idle={recording.phase === "idle"}
      busy={recording.note_id === noteId && recording.phase !== "idle"}
      pendingSpeakers={pendingSpeakers}
      detection={transcript.speaker_detection}
      atMs={atMs}
    />
  );
}

const NEAR_BOTTOM = 64;

function TranscriptBody({
  noteId,
  speakers,
  segments,
  hasAudio,
  timed,
  quotes,
  durationMs,
  live,
  idle,
  busy,
  pendingSpeakers,
  detection,
  atMs,
}: {
  noteId: string;
  speakers: Speaker[];
  segments: Segment[];
  hasAudio: boolean;
  /** False for imported transcripts that had no times: their segment times only keep the order. */
  timed: boolean;
  quotes: Quote[];
  durationMs: number;
  live: boolean;
  idle: boolean;
  /** This note is being recorded or its recording processed: its lines may still change. */
  busy: boolean;
  /** Speakers are told apart live: a line without one is "Pending" until it is placed. */
  pendingSpeakers: boolean;
  /** Why this meeting's speakers could not be told apart, if they could not. */
  detection: SpeakerDetection | null;
  atMs?: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [following, setFollowing] = useState(true);
  const [hitTurn, setHitTurn] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const { data: people = [] } = usePeople();
  // Live: new lines rise in, and lines Cilica places leave "Pending" for their speaker.
  const motion = useSegmentMotion(segments, live, pendingSpeakers);
  const turns = useMemo(() => groupTurns(segments, pendingSpeakers), [segments, pendingSpeakers]);
  const speakerById = useMemo(() => new Map(speakers.map((s) => [s.id, s])), [speakers]);
  const findKeys = useShortcut("note.find");
  const noticeDismissed = useDismissedNotices((s) => Boolean(s.dismissed[noteId]));
  const dismissNotice = useDismissedNotices((s) => s.dismiss);
  // Selected words can be given to who actually said them, once the meeting is done.
  const words = useWordSelection(listRef, segments, !live && !busy);

  // ── Suggestions ("Is Person 2 Sam?") ──
  const hasUnnamed = speakers.some((s) => speakerLook(s, people).unnamed);
  const { data: suggestions = [] } = useSpeakerSuggestions(noteId, !live && hasUnnamed);
  const declined = useDeclinedSuggestions((s) => s.declined);
  const suggestionFor = useMemo(() => {
    const map = new Map<string, SpeakerSuggestion>();
    for (const s of suggestions) {
      if (!declined.has(`${s.speaker_id}:${s.person_id}`) && !map.has(s.speaker_id))
        map.set(s.speaker_id, s);
    }
    return map;
  }, [suggestions, declined]);
  const firstTurnOf = useMemo(() => {
    const seen = new Map<string, string>();
    for (const t of turns) if (t.speakerId && !seen.has(t.speakerId)) seen.set(t.speakerId, t.id);
    return seen;
  }, [turns]);

  // ── Playback ──
  const playable = hasAudio && !live && idle;
  const { data: src } = useAudioSource(noteId, playable);
  const player = useAudioPlayer(playable ? src : null, durationMs);
  const playingSegment =
    playable && src && (player.playing || player.positionMs > 0)
      ? segmentAt(segments, player.positionMs)
      : null;
  const showBar = Boolean(playable && src);
  const bandSlot = useBandSlot((s) => s.el);

  // ── Find ──
  const matches = useMemo(() => findMatches(turns, query), [turns, query]);
  const matchesBySegment = useMemo(() => {
    const map = new Map<string, { start: number; end: number; current: boolean }[]>();
    matches.forEach((m: FindMatch, i) => {
      const list = map.get(m.segmentId) ?? [];
      list.push({ start: m.start, end: m.end, current: i === current });
      map.set(m.segmentId, list);
    });
    return map;
  }, [matches, current]);
  const active = useActivePane();
  // Its player leaves with the focus, so stop the audio rather than leave it with no controls.
  const { playing, toggle } = player;
  useEffect(() => {
    if (!active && playing) toggle();
  }, [active, playing, toggle]);
  useAction(
    "note.find",
    () => {
      findRef.current?.focus();
      findRef.current?.select();
    },
    active,
  );

  // ── Windowing ──
  const virtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 76,
    overscan: 6,
    scrollMargin,
    getItemKey: (index) => turns[index]?.id ?? index,
  });
  useLayoutEffect(() => {
    if (listRef.current) setScrollMargin(listRef.current.offsetTop);
  }, []);
  // Live: lines glide to where they land instead of jumping.
  useTranscriptFlip(listRef, live);
  // Live: the transcript never gets shorter (a line leaving "Pending" for the turn above takes
  // its row with it), so the view does not bounce; the next lines fill the space.
  const tallest = useRef(0);
  const total = virtualizer.getTotalSize();
  tallest.current = live ? Math.max(tallest.current, total) : 0;
  const listHeight = live ? tallest.current : total;

  const scrollToTurn = useCallback(
    (index: number, align: "center" | "auto" = "center") => {
      if (index < 0) return;
      setFollowing(false);
      virtualizer.scrollToIndex(index, { align });
    },
    [virtualizer],
  );

  // Live: follow the newest words until the person scrolls up.
  const lastText = segments[segments.length - 1]?.text;
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow every new or refined segment
  useEffect(() => {
    if (!live || !following) return;
    const el = scrollRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
      el.scrollTo({ top: el.scrollHeight, behavior: distance > 600 ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [live, following, segments.length, lastText]);

  // A search hit: scroll to it, wash it, and park the playhead there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per hit
  useEffect(() => {
    if (atMs === undefined) return;
    const index = turnIndexAt(turns, atMs);
    const turn = turns[index];
    if (!turn) return;
    const t = setTimeout(() => scrollToTurn(index), 60);
    setHitTurn(turn.id);
    const clear = setTimeout(() => setHitTurn(null), 2600);
    return () => {
      clearTimeout(t);
      clearTimeout(clear);
    };
  }, [atMs]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: seek once the audio is ready
  useEffect(() => {
    if (atMs !== undefined && src) player.seek(atMs);
  }, [src]);

  // Playing: keep the current turn on screen.
  const playingTurn = playingSegment
    ? turns.findIndex((t) => t.segments.includes(playingSegment))
    : -1;
  useEffect(() => {
    if (player.playing && playingTurn >= 0)
      virtualizer.scrollToIndex(playingTurn, { align: "auto" });
  }, [player.playing, playingTurn, virtualizer]);

  // Find: keep the current match in view.
  useEffect(() => {
    const m = matches[current];
    if (m) scrollToTurn(m.turnIndex);
  }, [matches, current, scrollToTurn]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop < NEAR_BOTTOM) setFollowing(true);
  };
  const pauseFollowing = () => {
    if (live) setFollowing(false);
  };

  const step = (direction: 1 | -1) => {
    if (!matches.length) return;
    setCurrent((c) => (c + direction + matches.length) % matches.length);
  };
  const onFindKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  };

  // Everyone heard; pending lines are nobody yet.
  const roster = useMemo<SpeakerEntry[]>(
    () =>
      speakerRoster(turns).map((r) => ({
        key: r.key,
        firstTurn: r.firstTurn,
        share: r.share,
        look: speakerLook(r.speakerId ? speakerById.get(r.speakerId) : undefined, people),
      })),
    [turns, speakerById, people],
  );

  const seekTo =
    playable && src
      ? (ms: number) => {
          player.seek(ms);
          if (!player.playing) player.play();
        }
      : undefined;

  return (
    <div className="nt-transcript">
      <ScrollArea
        ref={scrollRef}
        className="nt-transcript-scroll"
        onScroll={onScroll}
        onWheel={(e) => e.deltaY < 0 && pauseFollowing()}
        onPointerDown={(e) => {
          // Grabbing the scrollbar pauses following too.
          if (e.target === e.currentTarget) pauseFollowing();
        }}
        onKeyDown={(e) => ["ArrowUp", "PageUp", "Home"].includes(e.key) && pauseFollowing()}
      >
        <PageColumn className="nt-transcript-page">
          <AnimatePresence initial={false}>
            {detection && !noticeDismissed && (
              <DetectionNotice detection={detection} onDismiss={() => dismissNotice(noteId)} />
            )}
          </AnimatePresence>
          <div className="nt-transcript-head">
            <SearchField
              ref={findRef}
              keys={findKeys}
              className="nt-grow"
              value={query}
              placeholder="Find in transcript"
              aria-label="Find in transcript"
              onChange={(e) => {
                setQuery(e.target.value);
                setCurrent(0);
              }}
              onKeyDown={onFindKey}
              trailing={
                query.trim() ? (
                  <>
                    <span className="nt-findbar-count" aria-live="polite">
                      {matches.length ? `${current + 1} of ${matches.length}` : "No matches"}
                    </span>
                    <IconButton
                      icon={ChevronUp}
                      size="sm"
                      label="Previous match"
                      shortcut={formatAccelerator("Shift+Enter", isMac)}
                      disabled={!matches.length}
                      onClick={() => step(-1)}
                    />
                    <IconButton
                      icon={ChevronDown}
                      size="sm"
                      label="Next match"
                      shortcut={formatAccelerator("Enter", isMac)}
                      disabled={!matches.length}
                      onClick={() => step(1)}
                    />
                    <IconButton
                      icon={X}
                      iconMotion="x"
                      size="sm"
                      label="Clear"
                      onClick={() => setQuery("")}
                    />
                  </>
                ) : undefined
              }
            />
            {roster.length > 0 && (
              <SpeakersPopover speakers={roster} live={live} onPick={scrollToTurn} />
            )}
            {live && <Chip icon={AudioLines}>Live</Chip>}
          </div>
          <ol
            ref={listRef}
            className="nt-transcript-list"
            style={{ height: listHeight }}
            aria-label="Transcript"
          >
            {virtualizer.getVirtualItems().map((item) => {
              const turn = turns[item.index];
              if (!turn) return null;
              const speaker = turn.speakerId ? speakerById.get(turn.speakerId) : undefined;
              return (
                <li
                  key={item.key}
                  data-index={item.index}
                  data-key={item.key}
                  data-start={item.start - scrollMargin}
                  ref={virtualizer.measureElement}
                  style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
                >
                  <TurnRow
                    noteId={noteId}
                    turn={turn}
                    speaker={speaker}
                    look={
                      !turn.speakerId && pendingSpeakers && !detection
                        ? PENDING_LOOK
                        : speakerLook(speaker, people)
                    }
                    people={people}
                    speakers={speakers}
                    live={live}
                    hit={hitTurn === turn.id}
                    marks={matchesBySegment}
                    first={Boolean(turn.speakerId && firstTurnOf.get(turn.speakerId) === turn.id)}
                    suggestion={
                      turn.speakerId && firstTurnOf.get(turn.speakerId) === turn.id
                        ? suggestionFor.get(turn.speakerId)
                        : undefined
                    }
                    timed={timed}
                    fresh={motion.fresh}
                    arriving={motion.arriving}
                  />
                </li>
              );
            })}
          </ol>
          {!live && quotes.length > 0 && (
            <section className="nt-quotes" aria-label="Lines Cilica kept">
              <span className="nt-quotes-label">Lines worth keeping</span>
              {quotes.map((quote) => {
                const index = turnIndexAt(turns, quote.at_ms);
                const turn = turns[index];
                const speaker = turn?.speakerId ? speakerById.get(turn.speakerId) : undefined;
                const look = speakerLook(speaker, people);
                return (
                  <button
                    key={`${quote.at_ms}-${quote.text}`}
                    type="button"
                    className="nt-quote"
                    title={seekTo ? "Play from here" : "Show in the transcript"}
                    onClick={() => {
                      if (!turn) return;
                      scrollToTurn(index);
                      setHitTurn(turn.id);
                      setTimeout(() => setHitTurn(null), 2600);
                      seekTo?.(quote.at_ms);
                    }}
                  >
                    <span className="nt-quote-text">“{quote.text}”</span>
                    <span className="nt-quote-by">
                      {look.anonymous ? null : look.name}
                      <time>{clock(quote.at_ms)}</time>
                    </span>
                  </button>
                );
              })}
            </section>
          )}
        </PageColumn>
      </ScrollArea>
      <AnimatePresence>
        {live && !following && (
          <div className="nt-jump-dock">
            <JumpChip
              onClick={() => {
                setFollowing(true);
                const el = scrollRef.current;
                el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              }}
            >
              Jump to live
            </JumpChip>
          </div>
        )}
      </AnimatePresence>
      <WordsMenu
        noteId={noteId}
        selection={words.selection}
        segments={segments}
        speakers={speakers}
        people={people}
        onClose={words.clear}
      />
      {/* Side by side, only the focused note holds the band's player. */}
      {showBar &&
        bandSlot &&
        active &&
        createPortal(
          <BandPlayer
            playing={player.playing}
            positionMs={player.positionMs}
            durationMs={player.durationMs}
            onToggle={player.toggle}
          />,
          bandSlot,
        )}
    </div>
  );
}

const TurnRow = memo(function TurnRow({
  noteId,
  turn,
  speaker,
  look,
  people,
  speakers,
  live,
  hit,
  marks,
  suggestion,
  first,
  timed,
  fresh,
  arriving,
}: {
  noteId: string;
  first: boolean;
  timed: boolean;
  turn: Turn;
  speaker: Speaker | undefined;
  look: SpeakerLook;
  people: readonly Person[];
  speakers: readonly Speaker[];
  live: boolean;
  hit: boolean;
  marks: Map<string, { start: number; end: number; current: boolean }[]>;
  suggestion: SpeakerSuggestion | undefined;
  /** Lines that just appeared, and lines that just arrived from "Pending". */
  fresh: ReadonlySet<string>;
  arriving: ReadonlySet<string>;
}) {
  const { link } = useSpeakerActions(noteId);
  const decline = useDeclinedSuggestions((s) => s.decline);
  const swearsIn = useSwearMarks();
  const lines = turn.segments.map((s) => (arriving.has(s.id) ? "arrive" : undefined));
  // A row the person has not seen rises in, and so does a speaker's name over the line that
  // just left "Pending" for them.
  const rowMotion =
    fresh.has(turn.segments[0]?.id ?? "") || lines.every((m) => m === "arrive")
      ? "rise"
      : undefined;
  return (
    <Utterance
      hit={hit}
      motion={rowMotion}
      className={look.pending ? "nt-utt-pending" : undefined}
      avatar={
        look.anonymous ? (
          <span className="nt-utt-noavatar" aria-hidden />
        ) : (
          <Avatar name={look.name} color={look.color} pending={look.pending} />
        )
      }
      name={
        look.anonymous ? null : speaker ? (
          <SpeakerMenu
            noteId={noteId}
            speaker={speaker}
            look={look}
            people={people}
            speakers={speakers}
            suggestedId={suggestion?.person_id}
            showChip={first && !suggestion}
          />
        ) : (
          <span className="nt-utt-name">{look.name}</span>
        )
      }
      time={timed && <TurnTime>{clock(turn.startMs)}</TurnTime>}
      extra={
        <AnimatePresence>
          {suggestion && (
            <InlinePrompt
              key={suggestion.person_id}
              actions={
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      link.mutate({
                        speakerId: suggestion.speaker_id,
                        personId: suggestion.person_id,
                      })
                    }
                  >
                    Yes
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => decline(`${suggestion.speaker_id}:${suggestion.person_id}`)}
                  >
                    No
                  </Button>
                </>
              }
            >
              Is {look.name} {suggestion.person_name}?
            </InlinePrompt>
          )}
        </AnimatePresence>
      }
    >
      {turn.segments.map((s, i) => (
        <SegmentText
          key={s.id}
          text={s.text}
          partial={!s.is_final}
          live={live}
          marks={marks.get(s.id)}
          swears={swearsIn(s)}
          segmentId={s.id}
          motion={lines[i]}
        />
      ))}
    </Utterance>
  );
});

/** Why this meeting's lines have no speakers, and how to label them next time. */
function DetectionNotice({
  detection,
  onDismiss,
}: {
  detection: SpeakerDetection;
  onDismiss: () => void;
}) {
  const off = detection === "off";
  return (
    <TranscriptNotice
      icon={UsersRound}
      title={off ? "Speakers aren't labelled in this meeting" : "Speakers couldn't be told apart"}
      onDismiss={onDismiss}
      action={
        <Button
          size="sm"
          variant="secondary"
          icon={Settings2}
          iconMotion="gear"
          onClick={() => openSettings("transcription")}
        >
          Open transcription settings
        </Button>
      }
    >
      {off
        ? "Speaker labels were off when this was recorded, so Cilica didn't tell voices apart. Turn them on in Settings, Transcription to label everyone in your next meeting."
        : "Cilica's voice model couldn't be loaded while this was recorded. Check the voice models in Settings, Transcription, and your next meeting is labelled by speaker."}
    </TranscriptNotice>
  );
}
