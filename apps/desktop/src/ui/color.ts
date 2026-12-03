/** Colour maths for the colour picker: hex ↔ HSV, and reading what people type or paste. */

/** Hue 0–360, saturation and value 0–1. */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** `#rrggbb` in lowercase from 0–255 channels. */
export function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b]
    .map((c) =>
      Math.round(clamp(c, 0, 255))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** `#rrggbb` for a colour in HSV. */
export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255;
  };
  return rgbToHex(f(5), f(3), f(1));
}

/** HSV for `#rrggbb`. A grey has hue 0; keep the old hue yourself if it matters. */
export function hexToHsv(hex: string): Hsv {
  const channel = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16) / 255;
  const [r, g, b] = [channel(1), channel(3), channel(5)];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max };
}

/**
 * `"#3B82F6"`, `"3b82f6"` or `"#38f"` → `"#3b82f6"` (`"#3388ff"` for the short form), as the store
 * keeps it. Anything else is null.
 */
export function normalizeHex(input: string): string | null {
  const text = input.trim().toLowerCase();
  const digits = text.startsWith("#") ? text.slice(1) : text;
  if (/^[0-9a-f]{6}$/.test(digits)) return `#${digits}`;
  if (/^[0-9a-f]{3}$/.test(digits)) return `#${[...digits].map((c) => c + c).join("")}`;
  return null;
}

/**
 * What someone typed or pasted as a colour → `#rrggbb` in lowercase, or null: a hex colour as
 * `normalizeHex` takes it, or `rgb(r, g, b)`.
 */
export function readColor(input: string): string | null {
  const rgb = input
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .match(/^rgba?\((\d{1,3}),(\d{1,3}),(\d{1,3})[,)]/);
  if (!rgb) return normalizeHex(input.replace(/\s+/g, ""));
  const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return r <= 255 && g <= 255 && b <= 255 ? rgbToHex(r, g, b) : null;
}
