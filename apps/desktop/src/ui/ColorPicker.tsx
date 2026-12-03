/**
 * A colour picker for a popover: a saturation and brightness field, a hue slider and a hex field,
 * then Cancel and Use colour. Every change is reported as it happens (`onChange`), so the caller
 * can preview it; `onApply` keeps it and `onCancel` puts the old one back.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useId,
  useRef,
  useState,
} from "react";
import { Button } from "./Button";
import { type Hsv, hexToHsv, hsvToHex, readColor } from "./color";
import { Field } from "./Field";

export interface ColorPickerProps {
  /** The colour it opens on, `#rrggbb`. */
  value: string;
  /** Each new colour while picking, `#rrggbb` in lowercase. */
  onChange: (hex: string) => void;
  onApply: (hex: string) => void;
  onCancel: () => void;
}

const HEX_ERROR = "Use 3 or 6 hex digits, like 3B82F6.";
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const digits = (hex: string) => hex.slice(1).toUpperCase();

export function ColorPicker({ value, onChange, onApply, onCancel }: ColorPickerProps) {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value));
  const [text, setText] = useState(() => digits(value));
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<"field" | "hue" | null>(null);
  const hexId = useId();
  const hex = hsvToHex(hsv);
  // The last colour picked, read by the drag handlers between renders.
  const latest = useRef(hsv);

  const pick = (next: Hsv, { fromText = false } = {}) => {
    latest.current = next;
    setHsv(next);
    const nextHex = hsvToHex(next);
    if (!fromText) setText(digits(nextHex));
    setError(null);
    onChange(nextHex);
  };

  // A typed or pasted colour keeps the hue it had when it is a grey.
  const pickHex = (nextHex: string, options?: { fromText?: boolean }) => {
    const next = hexToHsv(nextHex);
    pick(next.s === 0 ? { ...next, h: latest.current.h } : next, options);
  };

  // Drag in the field or along the slider: follows the pointer 1:1 from where it went down.
  const drag = (which: "field" | "hue") => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const el = event.currentTarget;
    el.focus();
    el.setPointerCapture(event.pointerId);
    setDragging(which);
    const move = (e: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect();
      const x = clamp01((e.clientX - r.left) / r.width);
      const y = clamp01((e.clientY - r.top) / r.height);
      pick(
        which === "field"
          ? { ...latest.current, s: x, v: 1 - y }
          : { ...latest.current, h: x * 360 },
      );
    };
    move(event);
    el.onpointermove = move;
    el.onpointerup = el.onpointercancel = () => {
      el.onpointermove = null;
      el.onpointerup = el.onpointercancel = null;
      setDragging(null);
    };
  };

  // Arrows nudge by 1% (hue by 2°); Shift by 10% (15°).
  const onFieldKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.01;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    pick({ ...hsv, s: clamp01(hsv.s + move[0]), v: clamp01(hsv.v + move[1]) });
  };
  const onHueKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 15 : 2;
    const by = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step }[event.key];
    if (by === undefined) return;
    event.preventDefault();
    pick({ ...hsv, h: (hsv.h + by + 360) % 360 });
  };

  // The hex field previews once it holds a whole colour, and only complains on Enter or blur.
  const onText = (next: string) => {
    setText(next);
    setError(null);
    const parsed = readColor(next);
    if (!parsed) return;
    const plain = next.trim().replace(/^#/, "");
    if (plain.length === 3) return; // wait: it may be the start of six
    if (!/^[0-9a-f]{6}$/i.test(plain)) setText(digits(parsed)); // a pasted rgb() or "#…"
    pickHex(parsed, { fromText: /^[0-9a-f]{6}$/i.test(plain) });
  };
  const settleText = (): string | null => {
    const parsed = readColor(text);
    if (!parsed) {
      setError(HEX_ERROR);
      return null;
    }
    if (parsed !== hex) pickHex(parsed);
    else setText(digits(parsed));
    return parsed;
  };

  const apply = () => {
    const parsed = settleText();
    if (parsed) onApply(parsed);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Enter anywhere in the picker applies it
    <div
      className="nt-color-picker"
      style={{ "--hue": `hsl(${hsv.h} 100% 50%)`, "--picked": hex } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || (event.target as HTMLElement).closest("button")) return;
        event.preventDefault();
        apply();
      }}
    >
      <div
        className="nt-color-field"
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.s * 100)}
        aria-valuetext={`Saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%`}
        data-dragging={dragging === "field" || undefined}
        onPointerDown={drag("field")}
        onKeyDown={onFieldKey}
      >
        <span
          className="nt-color-thumb"
          style={{ "--x": hsv.s, "--y": 1 - hsv.v } as CSSProperties}
        />
      </div>
      <div
        className="nt-color-hue"
        role="slider"
        tabIndex={0}
        aria-label="Hue"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        data-dragging={dragging === "hue" || undefined}
        onPointerDown={drag("hue")}
        onKeyDown={onHueKey}
      >
        <span className="nt-color-thumb" style={{ "--x": hsv.h / 360 } as CSSProperties} />
      </div>
      <Field
        id={hexId}
        size="sm"
        aria-label="Hex colour"
        className="nt-color-picker-field"
        leading={
          <span className="nt-color-picker-hash" aria-hidden>
            #
          </span>
        }
        value={text}
        maxLength={24}
        error={error}
        onChange={(e) => onText(e.target.value)}
        onBlur={() => text.trim() && settleText()}
        onFocus={(e) => e.target.select()}
      />
      <div className="nt-color-picker-actions">
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" shortcut={["↩"]} onClick={apply}>
          Use colour
        </Button>
      </div>
    </div>
  );
}
