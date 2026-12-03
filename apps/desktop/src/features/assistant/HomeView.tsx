/**
 * The panel at rest: Cilica's mark, "What are we working on?", and one suggested prompt whose
 * words change every few seconds (the old line lifts away, the new one rises word by word and the
 * pill takes its width). It holds still while you point at it. A conversation still working sits
 * under it as one row.
 */
import { ChevronRight, CornerDownRight } from "lucide-react";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { GhostChip, Icon, Shimmer, ThreadItem, WorkingIcon, type WorkKind } from "@/ui";
import { type HomePrompt, PROMPT_BEAT_MS } from "./home";

export interface LiveConversation {
  id: string;
  title: string;
  line: string;
  kind: WorkKind;
}

export function HomeView({
  prompts,
  onPrompt,
  live,
  onOpen,
}: {
  /** Empty while Cilica is not set up: there is nothing to press. */
  prompts: HomePrompt[];
  onPrompt: (prompt: string) => void;
  live: LiveConversation | null;
  onOpen: (threadId: string) => void;
}) {
  return (
    <div className="nt-assistant-body nt-assistant-home">
      <div className="nt-quiet">
        <WorkingIcon kind="think" />
        <h3 className="nt-quiet-title">What are we working on?</h3>
        {prompts.length > 0 && <PromptPill prompts={prompts} onPrompt={onPrompt} />}
      </div>
      {live && (
        <ThreadItem>
          <button type="button" className="nt-live-row" onClick={() => onOpen(live.id)}>
            <WorkingIcon kind={live.kind} live />
            <span className="nt-live-row-text">
              <b>{live.title}</b>
              <Shimmer>{live.line}</Shimmer>
            </span>
            <Icon icon={ChevronRight} size="sm" />
          </button>
        </ThreadItem>
      )}
    </div>
  );
}

/** How long the outgoing line takes to lift away before it is removed. */
const LEAVE_MS = 190;

function PromptPill({
  prompts,
  onPrompt,
}: {
  prompts: HomePrompt[];
  onPrompt: (prompt: string) => void;
}) {
  // `index` only ever counts up, so each line that enters is a new element.
  const [index, setIndex] = useState(0);
  const prev = useRef({ index, label: "" });
  const [leaving, setLeaving] = useState<{ key: number; label: string } | null>(null);
  const [width, setWidth] = useState<number | undefined>(undefined);
  const hold = useRef(false);
  const line = useRef<HTMLSpanElement>(null);
  const shown = index % prompts.length;
  const current = prompts[shown] as HomePrompt;

  // A new set of prompts (another note, fresh suggestions) starts from its first.
  const signature = prompts.map((p) => p.label).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: restart when the prompts change
  useEffect(
    () => setIndex((i) => i - (i % prompts.length) + (i % prompts.length ? prompts.length : 0)),
    [signature],
  );

  const many = prompts.length > 1;
  useEffect(() => {
    if (!many) return;
    const timer = setInterval(() => {
      if (!hold.current && !document.hidden) setIndex((i) => i + 1);
    }, PROMPT_BEAT_MS);
    return () => clearInterval(timer);
  }, [many]);

  // The line that was showing lifts away as the next one comes in.
  useEffect(() => {
    const was = prev.current;
    prev.current = { index, label: current.label };
    if (was.index !== index && was.label && was.label !== current.label)
      setLeaving({ key: was.index, label: was.label });
  }, [index, current.label]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(null), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  // The pill springs to the new line's width (fonts loading can change it, so watch the line).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure for each line
  useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    const measure = () => setWidth(Math.ceil(el.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [index, signature]);

  const words = current.label.split(" ");
  return (
    <>
      <GhostChip
        icon={CornerDownRight}
        className="nt-ghost-chip-lg nt-prompt"
        aria-label={`Ask: ${current.label}`}
        onClick={() => onPrompt(current.prompt)}
        onMouseEnter={() => {
          hold.current = true;
        }}
        onMouseLeave={() => {
          hold.current = false;
        }}
        onFocus={() => {
          hold.current = true;
        }}
        onBlur={() => {
          hold.current = false;
        }}
      >
        <span className="nt-prompt-words" style={{ width }} aria-hidden>
          {leaving && (
            <span key={`out-${leaving.key}`} className="nt-prompt-line" data-leaving>
              {leaving.label}
            </span>
          )}
          <span
            key={index}
            ref={line}
            className="nt-prompt-line"
            style={{ "--lead": leaving ? "90ms" : "0ms" } as CSSProperties}
          >
            {words.map((word, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: the words of one fixed line
                key={i}
                className="nt-prompt-word"
                style={{ "--i": i } as CSSProperties}
              >
                {i < words.length - 1 ? `${word} ` : word}
              </span>
            ))}
          </span>
        </span>
      </GhostChip>
      {prompts.length > 1 && (
        <span className="nt-prompt-dots" aria-hidden>
          {prompts.map((p, i) => (
            <i
              key={p.label}
              className="nt-dot-pop"
              style={{ "--i": i } as CSSProperties}
              data-on={i === shown || undefined}
            />
          ))}
        </span>
      )}
    </>
  );
}
