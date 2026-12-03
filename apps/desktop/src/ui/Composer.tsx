/**
 * The assistant's input (Composer doc): a box holding, top to bottom, the chips for what the next
 * message points at, a field that grows to 8 lines, an optional status line (dictation) and a row
 * of tools ending in the round Send.
 *
 * ↩ sends, ⇧↩ adds a line. While Cilica works, Send with an empty field is Stop (Esc does the
 * same); with words in the field it sends them to wait their turn.
 */
import { ArrowUp, ChevronDown, type LucideIcon, Square, X } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { cn } from "./cn";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  working: boolean;
  placeholder: string;
  disabled?: boolean;
  /** Above the field: what the next message points at (a selection, mentions, attachments). */
  chips?: ReactNode;
  /** Under the field: one line about something in progress (dictation). */
  status?: ReactNode;
  /** The tool row, left of Send. */
  tools?: ReactNode;
  /** Sees keys before the field does; return true when it handled one (an open menu). */
  onKey?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Bumped on every send: the arrow flies up and comes back. */
  fired?: number;
  ref?: Ref<HTMLTextAreaElement>;
}

const MAX_LINES = 8;
const LINE = 22;

export function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  working,
  placeholder,
  disabled,
  chips,
  status,
  tools,
  onKey,
  fired = 0,
  ref,
}: ComposerProps) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const fitHeight = useCallback(() => {
    const el = inner.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, MAX_LINES * LINE)}px`;
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
  useLayoutEffect(fitHeight, [value]);
  // The field can mount before it has its final width (a panel sliding in), and wraps differently
  // once it does: re-measure whenever the width changes.
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitHeight();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitHeight]);

  const hasText = value.trim().length > 0;
  const state = working && !hasText ? "stop" : hasText && !disabled ? "ready" : "idle";

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (onKey?.(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (hasText) onSubmit();
    } else if (event.key === "Escape" && working) {
      event.preventDefault();
      event.stopPropagation();
      onStop();
    }
  };

  return (
    <div className="nt-composer nt-composer-app" data-working={working || undefined}>
      {chips && <div className="nt-composer-chips">{chips}</div>}
      <textarea
        ref={(el) => {
          inner.current = el;
          if (typeof ref === "function") ref(el);
          else if (ref) ref.current = el;
        }}
        rows={1}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="Message Cilica"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {status && <div className="nt-composer-status">{status}</div>}
      <div className="nt-composer-tools">
        {tools}
        <span className="nt-composer-grow" />
        <Tooltip
          label={state === "stop" ? "Stop" : working ? "Send when Cilica finishes" : "Send"}
          shortcut={state === "stop" ? ["esc"] : ["↩"]}
          side="top"
          enabled={state !== "idle"}
        >
          <button
            type="button"
            className="nt-send nt-send-app"
            data-state={state}
            aria-label={state === "stop" ? "Stop" : "Send"}
            aria-keyshortcuts={state === "stop" ? "Escape" : undefined}
            disabled={state === "idle"}
            onClick={state === "stop" ? onStop : onSubmit}
          >
            {/* Remounting on `fired` replays the arrow's flight. */}
            <Icon
              key={fired}
              icon={ArrowUp}
              size="sm"
              className={cn("nt-send-arrow", fired > 0 && "nt-send-fired")}
            />
            <Icon icon={Square} size="sm" className="nt-send-stop-glyph" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** A labelled pill in the tool row that opens a menu (how much Cilica may do, which model). */
export function ComposerPill({
  icon,
  children,
  className,
  type = "button",
  ref,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button ref={ref} type={type} className={cn("nt-composer-pill", className)} {...props}>
      {icon && <Icon icon={icon} size="sm" />}
      <span>{children}</span>
      <Icon icon={ChevronDown} size="sm" className="nt-composer-pill-chevron" />
    </button>
  );
}

/** One thing the next message points at. `onRemove` takes it off again. */
export function ComposerChip({
  icon,
  dot,
  tone = "neutral",
  children,
  onRemove,
}: {
  icon?: LucideIcon;
  /** A colour dot instead of an icon (a person's speaker colour). */
  dot?: string;
  /** `quote` is the text selected in the note. */
  tone?: "neutral" | "quote";
  children: string;
  onRemove: () => void;
}) {
  return (
    <span className={cn("nt-composer-chip", tone === "quote" && "nt-composer-chip-quote")}>
      {dot ? (
        <i className="nt-composer-chip-dot" style={{ "--dot": dot } as CSSProperties} />
      ) : (
        icon && <Icon icon={icon} size="sm" />
      )}
      <span>{children}</span>
      <button type="button" aria-label={`Remove ${children}`} onClick={onRemove}>
        <Icon icon={X} size="sm" />
      </button>
    </span>
  );
}

/**
 * A small mark in the tool row that explains itself on hover or focus, such as "Images not
 * included". Clicking does nothing: it only says something about the next message.
 */
export function ComposerMark({
  icon,
  label,
  detail,
}: {
  icon: LucideIcon;
  /** What it means, in a few words (the accessible name). */
  label: string;
  /** The longer explanation in the tooltip. */
  detail: string;
}) {
  return (
    <Tooltip
      side="top"
      align="start"
      label={
        <span className="nt-tip-text">
          <b>{label}.</b> {detail}
        </span>
      }
    >
      {/* A button only so it can take focus and show its tooltip to keyboard users. */}
      <button type="button" className="nt-composer-mark" aria-label={`${label}. ${detail}`}>
        <Icon icon={icon} size="sm" />
      </button>
    </Tooltip>
  );
}
