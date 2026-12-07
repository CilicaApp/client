/**
 * Small pixel illustrations for the browser pages (the web editor's gate, shared links, the passkey
 * page) and the achievements: a laptop, a key, a link pulled apart, a bookcase and so on, each in
 * front of a dithered warm sun. Drawn
 * in code on a 24×20 grid, one canvas pixel per art pixel, and scaled up without smoothing, in the
 * same style as the scene behind them (SceneArt). Every colour is mixed from the theme tokens, so
 * they follow the theme.
 *
 * The shared drawings (laptop, laptopCheck, key, lock, note, browserOff, person, hourglass, check)
 * are copied by hand from the server's account pages (cilica-server `src/web/client/art.tsx`); keep
 * the two in step. Decorative: hidden from screen readers, since the heading beside each says the
 * same thing in words.
 */
import { useEffect, useRef } from "react";
import { cn } from "./cn";
import { parseColor } from "./SceneArt";

type Rgb = [number, number, number];

/** Which colour an art pixel takes: outline, fill, shade, grey, warm or strong warm. */
export type PixelInk = "o" | "f" | "s" | "g" | "w" | "W";

/** Width and height of every illustration, in art pixels. */
export const ART_W = 24;
export const ART_H = 20;

// ───────── Palette ─────────

/** The colours for the tokens in effect on `el`, or `null` while they aren't readable. */
export function pixelPalette(el: Element): Record<PixelInk, Rgb> | null {
  const style = getComputedStyle(el);
  const canvas = parseColor(style.getPropertyValue("--bg-canvas"));
  const raised = parseColor(style.getPropertyValue("--bg-raised"));
  const ink = parseColor(style.getPropertyValue("--ink"));
  const warm = parseColor(style.getPropertyValue("--scene-tint"));
  if (!canvas || !raised || !ink || !warm) return null;
  const dark = (canvas[0] + canvas[1] + canvas[2]) / 3 < 128;
  return {
    o: mixRgb(ink, canvas, dark ? 0.15 : 0.08),
    f: dark ? mixRgb(raised, ink, 0.03) : raised,
    s: mixRgb(raised, ink, dark ? 0.14 : 0.1),
    g: mixRgb(raised, ink, dark ? 0.42 : 0.38),
    w: mixRgb(canvas, warm, dark ? 0.32 : 0.3),
    W: mixRgb(canvas, warm, dark ? 0.8 : 0.78),
  };
}

/** `a` moved `t` of the way to `b`. */
export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/**
 * Calls `repaint` whenever the theme changes: `data-theme` and `data-look` on `<html>`, or the
 * system's scheme when neither is set.
 */
export function onThemeChange(repaint: () => void): () => void {
  const attrs = new MutationObserver(repaint);
  attrs.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-look"],
  });
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", repaint);
  return () => {
    attrs.disconnect();
    scheme.removeEventListener("change", repaint);
  };
}

// ───────── Drawing ─────────

/** A grid of art pixels and the few shapes the illustrations are made of. */
export class PixelSketch {
  readonly cells: (PixelInk | null)[] = new Array(ART_W * ART_H).fill(null);

  /** Colours one pixel, ignoring anything off the grid. */
  set(x: number, y: number, c: PixelInk | null): void {
    const i = Math.round(x);
    const j = Math.round(y);
    if (i >= 0 && j >= 0 && i < ART_W && j < ART_H) this.cells[j * ART_W + i] = c;
  }

  /** A filled rectangle. */
  rect(x: number, y: number, w: number, h: number, c: PixelInk | null): void {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.set(i, j, c);
  }

  /** A filled rectangle with a one-pixel outline. */
  box(x: number, y: number, w: number, h: number, c: PixelInk): void {
    this.rect(x, y, w, h, c);
    this.rect(x, y, w, 1, "o");
    this.rect(x, y + h - 1, w, 1, "o");
    this.rect(x, y, 1, h, "o");
    this.rect(x + w - 1, y, 1, h, "o");
  }

  /** A one-pixel line (Bresenham). */
  line(x0: number, y0: number, x1: number, y1: number, c: PixelInk): void {
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let e = dx + dy;
    for (;;) {
      this.set(x0, y0, c);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * e;
      if (e2 >= dy) {
        e += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        e += dx;
        y0 += sy;
      }
    }
  }

  /** Calls `paint` for every pixel with its distance from (cx, cy). */
  around(cx: number, cy: number, paint: (x: number, y: number, d: number) => void): void {
    for (let y = 0; y < ART_H; y++)
      for (let x = 0; x < ART_W; x++) paint(x, y, Math.hypot(x + 0.5 - cx, y + 0.5 - cy));
  }

  /** A filled circle. */
  disc(cx: number, cy: number, r: number, c: PixelInk | null): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r) this.set(x, y, c);
    });
  }

  /** A one-pixel circle. */
  ring(cx: number, cy: number, r: number, c: PixelInk): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r && d > r - 1.1) this.set(x, y, c);
    });
  }

  /** The warm sun behind each object, dithered at its edge like the scene's. */
  sun(cx: number, cy: number, r: number): void {
    this.around(cx, cy, (x, y, d) => {
      if (d <= r - 1.5 || (d <= r + 0.5 && ((x + y) & 1) === 0)) this.set(x, y, "w");
    });
  }

  /** A checkerboard of one colour over what's there. */
  dither(x: number, y: number, w: number, h: number, c: PixelInk): void {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) if (((i + j) & 1) === 0) this.set(i, j, c);
  }

  /** A checkerboard of `c` over the pixels that are `over` and nothing else. */
  ditherOver(x: number, y: number, w: number, h: number, c: PixelInk, over: PixelInk): void {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++)
        if (((i + j) & 1) === 0 && this.cells[j * ART_W + i] === over) this.set(i, j, c);
  }

  /** A small warm star: one strong pixel with four soft ones around it. */
  spark(x: number, y: number): void {
    this.set(x, y, "W");
    this.set(x - 1, y, "w");
    this.set(x + 1, y, "w");
    this.set(x, y - 1, "w");
    this.set(x, y + 1, "w");
  }

  /** The laptop several illustrations share, with an empty screen. */
  laptop(): void {
    this.sun(19.5, 5.5, 5);
    this.box(4, 3, 16, 11, "f");
    this.box(1, 14, 22, 3, "s");
    this.rect(9, 15, 6, 1, "g");
  }

  /** The key several illustrations share. */
  key(): void {
    this.sun(18, 5.5, 5);
    this.box(10, 9, 12, 3, "f");
    this.box(15, 11, 2, 4, "f");
    this.box(19, 11, 2, 5, "f");
    this.disc(6.5, 10.5, 5, "o");
    this.disc(6.5, 10.5, 4, "W");
    this.dither(3, 7, 7, 3, "w");
    this.disc(6.5, 10.5, 1.4, "f");
  }

  /** A browser window with an empty page, under its tab strip. */
  browser(): void {
    this.sun(19, 4, 5);
    this.box(2, 3, 20, 15, "f");
    this.rect(3, 4, 18, 2, "s");
    this.set(4, 4, "g");
    this.set(6, 4, "g");
    this.set(8, 4, "g");
    this.rect(2, 6, 20, 1, "o");
  }

  /** Book spines standing on `bottom`, one pixel wide each, from `x`: their heights, with one warm. */
  spines(x: number, bottom: number, heights: readonly number[], warm = -1): void {
    heights.forEach((h, i) => {
      const ink = i === warm ? "W" : i % 2 ? "g" : i % 4 ? "s" : "o";
      this.rect(x + i, bottom - h + 1, 1, h, ink);
    });
  }

  /** A bookcase of `rows` shelves, `w` wide, every shelf full; `warm` books lit per shelf. */
  bookcase(x: number, y: number, w: number, rows: number, warm = 1): void {
    const rowH = 6;
    this.box(x, y, w, rows * rowH + 1, "f");
    for (let r = 0; r < rows; r++) {
      const bottom = y + (r + 1) * rowH - 1;
      const heights = Array.from({ length: w - 2 }, (_, i) => 3 + ((i * 7 + r * 3) % 3));
      this.spines(x + 1, bottom, heights, -1);
      for (let k = 0; k < warm; k++)
        this.rect(x + 1 + ((r * 5 + k * 3 + 2) % (w - 2)), bottom - 3, 1, 4, "W");
      this.rect(x, bottom + 1, w, 1, "o");
    }
  }

  /** A person from the shoulders up: `head` and `body` inks, the head centred on `cx`. */
  bust(cx: number, top: number, head: PixelInk, body: PixelInk): void {
    this.disc(cx, top + 2.5, 2.7, "o");
    this.disc(cx, top + 2.5, 1.7, head);
    this.around(cx, top + 10, (x, y, d) => {
      if (y >= top + 5 && y <= top + 9 && d <= 4.5) this.set(x, y, d > 3.5 ? "o" : body);
    });
  }

  /** One square of a video call: a window with someone in it, warm when they are talking. */
  tile(x: number, y: number, w: number, h: number, warm: boolean): void {
    this.box(x, y, w, h, warm ? "W" : "f");
    const cx = x + w / 2;
    if (w >= 8) {
      this.disc(cx, y + h * 0.42, Math.max(1, w * 0.14), "o");
      this.rect(Math.round(cx - w * 0.25), y + h - 2, Math.round(w * 0.5), 1, "o");
    } else {
      this.set(Math.floor(cx), y + Math.floor(h / 2) - 1, "o");
      this.rect(Math.floor(cx) - 1, y + h - 2, 3, 1, "o");
    }
  }

  /** A speech bubble with its tail at the bottom left (or right). */
  bubble(x: number, y: number, w: number, h: number, c: PixelInk, tailRight = false): void {
    this.box(x, y, w, h, c);
    const tx = tailRight ? x + w - 5 : x + 3;
    this.rect(tx, y + h - 1, 2, 1, c);
    this.line(tx, y + h, tx + (tailRight ? 2 : -1), y + h + 2, "o");
    this.line(tx + 2, y + h - 1, tx + (tailRight ? 2 : -1), y + h + 2, "o");
    this.set(tx + (tailRight ? 1 : 0), y + h, c);
  }

  /** The wall calendar's page: its rings, its header and a grid of grey days. */
  calendarPage(): void {
    this.sun(19, 4, 5);
    this.box(4, 4, 16, 14, "f");
    this.rect(4, 4, 16, 3, "o");
    this.rect(7, 2, 2, 4, "o");
    this.rect(15, 2, 2, 4, "o");
    for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) this.set(7 + i * 3, 9 + j * 3, "g");
  }

  /** A week as seven days in a strip, the ones written on warm. */
  weekStrip(written: readonly boolean[]): void {
    this.sun(19, 4, 5);
    this.box(1, 9, 22, 7, "f");
    written.forEach((on, i) => {
      const x = 2 + i * 3;
      if (on) this.rect(x, 10, 2, 5, "W");
      if (i > 0) this.rect(x - 1, 10, 1, 5, "o");
    });
  }

  /** The swear jar, empty, with a warm tick on it. */
  jar(): void {
    this.box(6, 6, 12, 13, "f");
    this.set(6, 6, null);
    this.set(17, 6, null);
    this.set(6, 18, null);
    this.set(17, 18, null);
    this.box(8, 3, 8, 3, "s");
    this.line(9, 12, 11, 14, "W");
    this.line(9, 13, 11, 15, "W");
    this.line(11, 14, 15, 10, "W");
    this.line(11, 15, 15, 11, "W");
  }

  /** A two-pixel-thick mark over the sun: a tick or a cross, in outline ink. */
  mark(kind: "check" | "cross"): void {
    if (kind === "check") {
      this.line(15, 5, 17, 7, "o");
      this.line(15, 6, 17, 8, "o");
      this.line(17, 7, 21, 3, "o");
      this.line(17, 8, 21, 4, "o");
    } else {
      this.line(15, 3, 20, 8, "o");
      this.line(16, 3, 21, 8, "o");
      this.line(20, 3, 15, 8, "o");
      this.line(21, 3, 16, 8, "o");
    }
  }
}

/** How each illustration is drawn. */
const ARTS = {
  laptop: (s: PixelSketch) => {
    s.laptop();
    s.rect(6, 7, 2, 3, "g");
    s.rect(9, 7, 2, 3, "g");
    s.rect(12, 8, 1, 1, "g");
    s.rect(13, 7, 2, 3, "g");
    s.rect(16, 7, 2, 3, "W");
  },
  laptopCheck: (s: PixelSketch) => {
    s.laptop();
    s.line(8, 8, 10, 10, "W");
    s.line(8, 9, 10, 11, "W");
    s.line(10, 10, 15, 5, "W");
    s.line(10, 11, 15, 6, "W");
  },
  key: (s: PixelSketch) => s.key(),
  /** A key with a tick over its sun: a passkey added, or keys that work. */
  keyCheck: (s: PixelSketch) => {
    s.key();
    s.mark("check");
  },
  /** A key with a cross over its sun: keys that don't match. */
  keyCross: (s: PixelSketch) => {
    s.key();
    s.mark("cross");
  },
  lock: (s: PixelSketch) => {
    s.sun(18, 4.5, 5);
    s.ring(12, 9, 5.5, "o");
    s.ring(12, 9, 4.5, "o");
    s.box(5, 9, 15, 10, "W");
    s.dither(6, 10, 13, 3, "w");
    s.disc(12.5, 13, 1.5, "o");
    s.rect(12, 14, 1, 3, "o");
  },
  note: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    s.box(5, 2, 13, 17, "f");
    s.rect(14, 2, 4, 4, null);
    s.line(14, 2, 17, 5, "o");
    s.rect(14, 2, 1, 4, "o");
    s.rect(14, 5, 4, 1, "o");
    s.rect(7, 7, 7, 1, "g");
    s.rect(7, 10, 8, 1, "g");
    s.rect(7, 13, 5, 1, "g");
    s.rect(7, 15, 3, 1, "W");
  },
  /** Cilica Cloud: a cloud in front of the sun, light on its edge and its shadow on the ground. */
  cloud: (s: PixelSketch) => {
    s.sun(19.5, 2.5, 4);
    // Row by row, from its left edge to its right; each end is outline
    const rows: readonly [y: number, from: number, to: number][] = [
      [3, 8, 15],
      [4, 7, 16],
      [5, 4, 21],
      [6, 3, 22],
      [7, 3, 22],
      [8, 3, 22],
      [9, 3, 22],
      [10, 4, 21],
    ];
    for (const [y, from, to] of rows) {
      s.rect(from, y, to - from + 1, 1, "f");
      s.set(from, y, "o");
      s.set(to, y, "o");
    }
    s.rect(9, 2, 6, 1, "o");
    s.rect(16, 4, 4, 1, "o");
    s.rect(4, 5, 3, 1, "o");
    s.rect(5, 11, 16, 1, "o");
    s.rect(6, 8, 2, 1, "W");
    s.rect(6, 9, 14, 1, "s");
    s.rect(8, 13, 8, 1, "g");
  },
  /** The server that keeps notes it can't read: two stacked units, one light on. */
  server: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    s.box(3, 2, 18, 7, "f");
    s.box(3, 10, 18, 7, "f");
    s.rect(5, 5, 2, 1, "W");
    s.rect(5, 13, 2, 1, "g");
    s.rect(10, 5, 8, 1, "s");
    s.rect(10, 13, 8, 1, "s");
    s.rect(11, 17, 2, 2, "o");
    s.rect(6, 19, 12, 1, "o");
  },
  /** This browser: a window with a globe on its page. */
  browser: (s: PixelSketch) => {
    s.browser();
    s.ring(12, 12, 4.5, "W");
    s.rect(8, 11, 9, 1, "W");
    s.rect(11, 8, 1, 8, "w");
    s.rect(13, 8, 1, 8, "w");
  },
  /** A browser window with a slashed circle: this browser couldn't start. */
  browserOff: (s: PixelSketch) => {
    s.browser();
    s.ring(12, 12.5, 4.5, "W");
    s.ring(12, 12.5, 3.5, "W");
    s.line(9, 15, 15, 9, "W");
    s.line(9, 16, 15, 10, "W");
  },
  /** A browser window holding a single warm key: the only copy of the keys is here. */
  browserKey: (s: PixelSketch) => {
    s.browser();
    s.disc(8, 12, 3, "o");
    s.disc(8, 12, 2, "W");
    s.set(8, 12, "f");
    s.rect(11, 11, 8, 2, "W");
    s.rect(15, 13, 1, 2, "W");
    s.rect(17, 13, 1, 3, "W");
  },
  /** A blank page with warm sparks around it: notes started over. */
  noteFresh: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    s.box(6, 2, 12, 17, "f");
    s.rect(14, 2, 4, 4, null);
    s.line(14, 2, 17, 5, "o");
    s.rect(14, 2, 1, 4, "o");
    s.rect(14, 5, 4, 1, "o");
    s.dither(8, 8, 7, 1, "s");
    s.dither(8, 11, 8, 1, "s");
    s.dither(8, 14, 5, 1, "s");
    for (const [x, y] of [
      [3, 6],
      [2, 13],
      [21, 11],
      [20, 16],
    ] as const) {
      s.set(x, y, "W");
      s.set(x - 1, y, "w");
      s.set(x + 1, y, "w");
      s.set(x, y - 1, "w");
      s.set(x, y + 1, "w");
    }
  },
  /** A fingerprint: a passkey's touch. Broken rings around one warm core. */
  touch: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    s.around(10.5, 11, (x, y, d) => {
      const band = Math.round(d);
      const angle = Math.atan2(y + 0.5 - 11, x + 0.5 - 10.5);
      if (d > 8.4 || band % 2 === 1 || band === 0) return;
      if (angle > 0.5 + band * 0.12 && angle < 1.3 + band * 0.1) return;
      s.set(x, y, band <= 2 ? "W" : "o");
    });
    s.disc(10.5, 11, 0.9, "W");
  },
  /** Two links of a chain pulled apart, with a warm snap between them. */
  linkOff: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(1, 9, 9, 6, "f");
    s.rect(3, 11, 5, 2, null);
    s.rect(3, 11, 5, 1, "s");
    s.box(14, 9, 9, 6, "f");
    s.rect(16, 11, 5, 2, null);
    s.rect(16, 11, 5, 1, "s");
    s.set(11, 7, "W");
    s.set(12, 6, "W");
    s.set(12, 17, "W");
    s.set(11, 18, "W");
    s.set(11, 12, "w");
    s.set(12, 11, "w");
  },
  /** Someone to share with: a person with a warm plus. */
  person: (s: PixelSketch) => {
    s.sun(18, 5, 5);
    s.disc(9.5, 7.5, 3.8, "o");
    s.disc(9.5, 7.5, 2.8, "f");
    s.around(9.5, 19.5, (x, y, d) => {
      if (y >= 12 && d <= 7.5) s.set(x, y, d > 6.5 ? "o" : "f");
    });
    s.rect(2, 19, 16, 1, "o");
    s.rect(19, 11, 2, 7, "W");
    s.rect(16.5, 13.5, 7, 2, "W");
  },
  /** An hourglass with the sand settled: something that runs later, or a wait. */
  hourglass: (s: PixelSketch) => {
    s.sun(18, 5, 5);
    // The glass, widest at the ends, with sand settled at the bottom
    for (let y = 4; y <= 16; y++) {
      const half = Math.abs(y - 10) * 0.7 + 0.8;
      const a = Math.round(11.5 - half);
      const b = Math.round(11.5 + half);
      s.rect(a, y, b - a + 1, 1, y >= 13 ? "W" : y === 5 || y === 6 ? "w" : "f");
      s.set(a, y, "o");
      s.set(b, y, "o");
    }
    s.rect(11, 10, 2, 3, "W");
    s.box(5, 2, 14, 2, "g");
    s.box(5, 17, 14, 2, "g");
  },
  /** A warm tick in a ring: done, or everything on. */
  check: (s: PixelSketch) => {
    s.disc(11.5, 10.5, 8.5, "o");
    s.disc(11.5, 10.5, 7.5, "W");
    s.dither(5, 4, 13, 4, "w");
    s.line(7, 10, 10, 13, "f");
    s.line(7, 11, 10, 14, "f");
    s.line(10, 13, 16, 7, "f");
    s.line(10, 14, 16, 8, "f");
  },
  /** A plug pulled from its socket, with sparks: the server didn't answer. */
  unplugged: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(15, 6, 7, 11, "f");
    s.rect(17, 9, 1, 2, "o");
    s.rect(19, 9, 1, 2, "o");
    s.rect(18, 13, 1, 1, "g");
    s.box(4, 8, 6, 7, "s");
    s.rect(10, 9, 2, 1, "g");
    s.rect(10, 13, 2, 1, "g");
    s.rect(1, 11, 3, 1, "o");
    s.rect(1, 11, 1, 8, "o");
    s.dither(12, 8, 2, 6, "w");
    s.set(13, 7, "W");
    s.set(13, 15, "W");
    s.set(12, 11, "W");
  },
  // ── Achievements (Settings › Achievements) ──
  /** Three notes in a pile: fifty of them. */
  stack: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    s.box(9, 2, 12, 13, "s");
    s.box(7, 4, 12, 13, "s");
    s.box(4, 6, 13, 13, "f");
    s.rect(6, 9, 8, 1, "g");
    s.rect(6, 12, 9, 1, "g");
    s.rect(6, 15, 5, 1, "W");
  },
  /** A warm crescent moon with stars: writing after midnight. It is its own light, so no sun. */
  moon: (s: PixelSketch) => {
    s.disc(10.5, 10.5, 7.5, "o");
    s.disc(10.5, 10.5, 6.5, "W");
    s.ditherOver(3, 12, 14, 5, "w", "W");
    // Bite the crescent out, then give the bite its own edge
    s.disc(14, 7.5, 6.6, null);
    s.around(14, 7.5, (x, y, d) => {
      if (d > 5.6 && d <= 6.6 && Math.hypot(x + 0.5 - 10.5, y + 0.5 - 10.5) <= 7.5)
        s.set(x, y, "o");
    });
    s.spark(18, 5);
    s.spark(21, 14);
    s.set(15, 9, "W");
  },
  /** The sun half up over the horizon, with rays: writing before six. */
  sunrise: (s: PixelSketch) => {
    s.disc(12, 14, 6.5, "o");
    s.disc(12, 14, 5.5, "W");
    s.ditherOver(6, 9, 12, 3, "w", "W");
    s.rect(0, 14, 24, 6, null);
    s.rect(2, 14, 20, 1, "o");
    // Rays, then the light on the ground
    s.rect(12, 3, 1, 3, "W");
    s.line(5, 6, 6, 7, "W");
    s.line(19, 6, 18, 7, "W");
    s.rect(2, 11, 2, 1, "W");
    s.rect(20, 11, 2, 1, "W");
    s.rect(5, 16, 14, 1, "w");
    s.rect(8, 18, 8, 1, "w");
  },
  /** An empty jar with a warm tick: a week with no coins. */
  jar: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    s.jar();
  },
  /** The empty jar with sparks around it: four clean weeks in a row. */
  jarStars: (s: PixelSketch) => {
    s.jar();
    s.spark(3, 5);
    s.spark(20, 4);
    s.spark(21, 13);
    s.spark(2, 14);
  },
  /** Two links of a chain joined, one warm: notes linked together. */
  chain: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    // One link behind, one warm link through it
    s.box(2, 5, 12, 8, "f");
    s.rect(4, 7, 8, 4, null);
    s.rect(4, 7, 8, 1, "o");
    s.rect(4, 10, 8, 1, "o");
    s.rect(4, 7, 1, 4, "o");
    s.rect(11, 7, 1, 4, "o");
    s.box(10, 9, 12, 8, "W");
    s.rect(12, 11, 8, 4, null);
    s.rect(12, 11, 8, 1, "o");
    s.rect(12, 14, 8, 1, "o");
    s.rect(12, 11, 1, 4, "o");
    s.rect(19, 11, 1, 4, "o");
    // The first link passes over the second where they cross
    s.rect(12, 9, 2, 2, "f");
    s.rect(11, 9, 1, 2, "o");
    s.rect(13, 9, 1, 1, "o");
  },
  /** A pencil at work on a line: ten thousand words. */
  pencil: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    for (let i = 0; i < 9; i++) {
      s.set(6 + i, 13 - i, "o");
      s.set(7 + i, 13 - i, "W");
      s.set(7 + i, 14 - i, "W");
      s.set(8 + i, 14 - i, "W");
      s.set(8 + i, 15 - i, "o");
    }
    // The tip, then the ferrule and rubber at the other end
    s.set(5, 14, "o");
    s.set(6, 14, "f");
    s.set(6, 15, "f");
    s.set(7, 15, "f");
    s.set(7, 16, "o");
    s.set(5, 15, "o");
    s.set(5, 16, "o");
    s.set(6, 16, "o");
    s.rect(15, 4, 2, 2, "g");
    s.rect(16, 5, 2, 2, "g");
    s.set(15, 3, "o");
    s.set(16, 3, "o");
    s.set(17, 4, "o");
    s.set(18, 5, "o");
    s.set(18, 6, "o");
    s.rect(9, 18, 11, 1, "g");
  },
  /** A voice as bars, one of them warm and the rest quiet: listening more than talking. */
  voices: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    [4, 10, 6, 14, 8, 4].forEach((h, i) => {
      s.rect(3 + i * 3, 11 - Math.floor(h / 2), 2, h, i === 3 ? "W" : "o");
    });
  },
  /** A microphone on its stand with one warm light: transcribed on this computer. */
  mic: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    s.box(9, 2, 6, 10, "f");
    s.dither(10, 3, 4, 4, "s");
    s.rect(11, 8, 2, 2, "W");
    s.around(12, 9, (x, y, d) => {
      if (d <= 6.2 && d > 5 && y >= 9) s.set(x, y, "o");
    });
    s.rect(11, 15, 2, 3, "o");
    s.rect(8, 18, 8, 1, "o");
  },
  /** Three people shoulder to shoulder, the one in front warm: a full meeting. */
  crowd: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    for (const x of [5.5, 18.5]) {
      s.disc(x, 7.5, 2.7, "o");
      s.disc(x, 7.5, 1.7, "s");
    }
    s.box(2, 11, 7, 8, "s");
    s.box(15, 11, 7, 8, "s");
    s.disc(12, 5.5, 3.5, "o");
    s.disc(12, 5.5, 2.5, "W");
    s.box(7, 10, 10, 9, "f");
  },
  /** A wall calendar with one warm day: a year in. */
  calendar: (s: PixelSketch) => {
    s.calendarPage();
    s.rect(13, 12, 2, 2, "W");
  },
  /** The calendar with two warm days: two years in. */
  calendarTwo: (s: PixelSketch) => {
    s.calendarPage();
    s.rect(7, 9, 2, 2, "W");
    s.rect(13, 12, 2, 2, "W");
  },
  /** The calendar with five warm days: five years in. */
  calendarFive: (s: PixelSketch) => {
    s.calendarPage();
    for (const [x, y] of [
      [7, 9],
      [13, 9],
      [10, 12],
      [16, 12],
      [7, 15],
    ] as const)
      s.rect(x, y, 2, 2, "W");
  },
  /** Seven days in a row, all written on: a week in. */
  week: (s: PixelSketch) => s.weekStrip([true, true, true, true, true, true, true]),
  /** A week with its Saturday and Sunday written on. */
  weekend: (s: PixelSketch) => {
    s.weekStrip([false, false, false, false, false, true, true]);
    s.spark(17, 5);
  },
  /** A firework over the night: the first of January. */
  firework: (s: PixelSketch) => {
    s.sun(4.5, 4.5, 4);
    for (let a = 0; a < 8; a++) {
      const t = (a * Math.PI) / 4;
      s.line(
        Math.round(13 + Math.cos(t) * 2),
        Math.round(8 + Math.sin(t) * 2),
        Math.round(13 + Math.cos(t) * 6),
        Math.round(8 + Math.sin(t) * 6),
        a % 2 ? "W" : "o",
      );
    }
    s.set(13, 8, "W");
    s.dither(12, 15, 2, 5, "g");
    s.spark(20, 16);
    s.spark(4, 14);
  },
  /** A frog sitting, eyes up: the 29th of February. */
  frog: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    for (const x of [4.5, 19.5]) {
      s.disc(x, 15.5, 3, "o");
      s.disc(x, 15.5, 2, "W");
    }
    s.around(12, 13.5, (x, y) => {
      const e = Math.hypot((x + 0.5 - 12) / 8, (y + 0.5 - 13.5) / 5.5);
      if (e <= 1) s.set(x, y, e > 0.84 ? "o" : "W");
    });
    s.ditherOver(5, 15, 14, 4, "w", "W");
    for (const x of [8, 16]) {
      s.disc(x, 8, 2.6, "o");
      s.disc(x, 8, 1.6, "f");
      s.set(x, 8, "o");
    }
    s.line(9, 14, 15, 14, "o");
    s.rect(7, 19, 3, 1, "o");
    s.rect(14, 19, 3, 1, "o");
  },
  // ── Ladders: notes ──
  /** Two notes, one behind the other: ten of them. */
  pages: (s: PixelSketch) => {
    s.sun(19, 4.5, 5);
    s.box(10, 2, 11, 15, "s");
    s.box(5, 5, 12, 14, "f");
    s.rect(7, 9, 7, 1, "g");
    s.rect(7, 12, 8, 1, "g");
    s.rect(7, 15, 4, 1, "W");
  },
  /** A ream of paper seen from the side: a hundred notes. */
  pile: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(3, 8, 18, 11, "f");
    for (let y = 10; y < 18; y += 2) s.rect(4, y, 16, 1, "s");
    s.box(5, 5, 17, 4, "f");
    s.rect(8, 6, 7, 1, "W");
  },
  /** One shelf of books: 250 notes. */
  shelf: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.spines(3, 15, [8, 6, 9, 7, 7, 10, 6, 8, 9, 5, 7, 8, 6, 9, 7, 8], 5);
    s.rect(1, 16, 22, 2, "o");
    s.rect(3, 18, 2, 2, "o");
    s.rect(19, 18, 2, 2, "o");
  },
  /** A bookcase of three shelves: 500 notes. */
  bookcase: (s: PixelSketch) => {
    s.sun(19.5, 3.5, 4.5);
    s.bookcase(5, 1, 14, 3);
  },
  /** Two bookcases side by side: a library. */
  library: (s: PixelSketch) => {
    s.sun(12, 3, 4);
    s.bookcase(1, 1, 10, 3, 1);
    s.bookcase(13, 1, 10, 3, 1);
  },
  /** A filing cabinet, one drawer warm: an archive. */
  cabinet: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(5, 2, 13, 18, "f");
    for (const [y, warm] of [
      [3, false],
      [8, true],
      [13, false],
    ] as const) {
      s.box(6, y, 11, 5, warm ? "W" : "s");
      s.rect(9, y + 2, 5, 1, "o");
    }
  },
  /** Aisles of bookcases going back: the stacks. */
  aisles: (s: PixelSketch) => {
    s.sun(12, 3, 4);
    s.bookcase(0, 7, 7, 2, 1);
    s.bookcase(8, 1, 8, 3, 1);
    s.bookcase(17, 7, 7, 2, 1);
  },
  /** A bookcase lit through, with sparks: ten thousand notes. */
  libraryLit: (s: PixelSketch) => {
    s.sun(12, 10, 10);
    s.bookcase(5, 1, 14, 3, 4);
    s.spark(2, 4);
    s.spark(21, 15);
    s.spark(2, 16);
  },

  // ── Ladders: words ──
  /** A page full of writing: a short story. */
  writtenPage: (s: PixelSketch) => {
    s.sun(18.5, 4.5, 5);
    s.box(5, 1, 13, 19, "f");
    for (let y = 4; y < 17; y += 2) s.rect(7, y, y % 4 ? 9 : 8, 1, "g");
    s.rect(7, 17, 5, 1, "W");
  },
  /** A closed book, warm: novel length. */
  book: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(6, 3, 12, 16, "W");
    s.rect(7, 4, 2, 14, "o");
    s.rect(11, 7, 5, 1, "f");
    s.rect(11, 9, 4, 1, "f");
    s.rect(16, 4, 1, 14, "w");
  },
  /** Two books standing: a hundred thousand words. */
  books: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(4, 5, 7, 14, "f");
    s.rect(5, 8, 5, 1, "g");
    s.rect(5, 15, 5, 1, "g");
    s.box(11, 3, 7, 16, "W");
    s.rect(12, 6, 5, 1, "o");
    s.rect(12, 15, 5, 1, "o");
  },
  /** Three books lying in a pile: a quarter of a million words. */
  bookPile: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(3, 15, 18, 4, "f");
    s.rect(18, 16, 2, 2, "s");
    s.box(5, 11, 15, 4, "W");
    s.rect(17, 12, 2, 2, "w");
    s.box(4, 7, 16, 4, "s");
    s.rect(6, 8, 2, 2, "o");
  },
  /** An open book with sparks over it: a million words. */
  openBook: (s: PixelSketch) => {
    s.sun(12, 3, 4);
    s.box(1, 8, 11, 10, "f");
    s.box(12, 8, 11, 10, "f");
    s.rect(11, 8, 2, 11, "o");
    for (let y = 10; y < 16; y += 2) {
      s.rect(3, y, 7, 1, "g");
      s.rect(14, y, 7, 1, y === 14 ? "W" : "g");
    }
    s.spark(4, 3);
    s.spark(20, 4);
  },

  // ── Ladders: links ──
  /** Two notes joined by a warm thread: the first links. */
  thread: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(2, 9, 7, 9, "f");
    s.rect(3, 12, 4, 1, "g");
    s.box(14, 3, 7, 9, "f");
    s.rect(15, 6, 4, 1, "g");
    s.line(8, 12, 14, 8, "W");
    s.line(8, 13, 14, 9, "W");
  },
  /** Notes joined to several others: a network. */
  network: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    const nodes = [
      [4, 4],
      [11, 9],
      [4, 15],
      [18, 15],
      [19, 6],
    ] as const;
    for (const [a, b] of [
      [0, 1],
      [1, 2],
      [1, 3],
      [1, 4],
      [2, 3],
    ] as const)
      s.line(nodes[a][0], nodes[a][1], nodes[b][0], nodes[b][1], "o");
    nodes.forEach(([x, y], i) => {
      s.disc(x + 0.5, y + 0.5, 2.2, "o");
      s.disc(x + 0.5, y + 0.5, 1.2, i === 1 ? "W" : "f");
    });
  },
  /** A web of links around a warm middle: a thousand links. */
  web: (s: PixelSketch) => {
    s.sun(12, 10, 9);
    for (let a = 0; a < 8; a++) {
      const t = (a * Math.PI) / 4;
      s.line(12, 10, Math.round(12 + Math.cos(t) * 10), Math.round(10 + Math.sin(t) * 9), "o");
    }
    s.ring(12, 10, 4.5, "o");
    s.ring(12, 10, 8, "o");
    s.disc(12, 10, 1.6, "W");
  },
  /** One warm note with links coming in from all sides: a hub. */
  hub: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    for (const [x, y] of [
      [3, 3],
      [3, 17],
      [12, 1],
      [21, 17],
      [2, 10],
      [21, 10],
    ] as const) {
      s.line(12, 10, x, y, "g");
      s.disc(x + 0.5, y + 0.5, 1.6, "o");
    }
    s.box(8, 6, 8, 9, "W");
    s.rect(10, 9, 4, 1, "o");
    s.rect(10, 11, 3, 1, "o");
  },

  // ── Writing ──
  /** A long scroll, unrolled: a long read. */
  scroll: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(7, 2, 10, 16, "f");
    s.box(5, 1, 14, 3, "s");
    s.box(5, 17, 14, 3, "s");
    for (let y = 5; y < 16; y += 2) s.rect(9, y, y === 15 ? 3 : 6, 1, y === 15 ? "W" : "g");
  },
  /** Drafts fanned out, the front one scribbled over: fifty drafts. */
  drafts: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(12, 1, 9, 12, "s");
    s.box(8, 4, 9, 12, "s");
    s.box(4, 7, 10, 13, "f");
    s.rect(6, 10, 6, 1, "g");
    s.rect(6, 13, 6, 1, "g");
    s.line(6, 14, 11, 12, "W");
    s.rect(6, 16, 4, 1, "W");
  },
  /** A note with a warm arrow curling back to it: back to it. */
  returnNote: (s: PixelSketch) => {
    s.box(2, 7, 11, 13, "f");
    s.rect(4, 10, 6, 1, "g");
    s.rect(4, 13, 7, 1, "g");
    s.rect(4, 16, 4, 1, "g");
    // An arrow up from the bottom right and back left over the note
    s.sun(19.5, 15, 4.5);
    s.rect(19, 3, 2, 12, "W");
    s.rect(16, 3, 3, 2, "W");
    for (let i = 0; i < 3; i++) s.rect(13 + i, 3 - i, 1, 2 + 2 * i, "W");
  },
  /** A framed picture of hills under a sun: fifty images. */
  picture: (s: PixelSketch) => {
    s.box(2, 3, 20, 15, "s");
    s.rect(4, 5, 16, 11, "f");
    s.disc(16, 8, 2.2, "W");
    s.dither(13, 6, 6, 5, "w");
    for (let x = 4; x < 20; x++) {
      const h = Math.max(0, 6 - Math.abs(x - 9));
      if (h) s.rect(x, 16 - h, 1, h, x === 9 ? "o" : "g");
    }
    s.rect(4, 15, 16, 1, "o");
  },
  /** A table: a warm header over rows and columns. */
  table: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(2, 5, 20, 13, "f");
    s.rect(3, 6, 18, 3, "W");
    for (const y of [9, 12, 15]) s.rect(2, y, 20, 1, "o");
    for (const x of [8, 15]) s.rect(x, 5, 1, 13, "o");
  },
  /** A moving box with its flaps open: moved in. */
  box: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(4, 8, 16, 11, "s");
    s.rect(11, 8, 2, 11, "W");
    s.line(4, 8, 1, 5, "o");
    s.line(19, 8, 22, 5, "o");
    s.line(1, 5, 7, 5, "o");
    s.line(22, 5, 16, 5, "o");
    s.box(7, 3, 6, 5, "f");
    s.rect(8, 5, 4, 1, "g");
  },

  // ── Ladders: meetings ──
  /** A call with one person in it: the first meeting. */
  callOne: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(2, 4, 20, 15, "s");
    s.tile(5, 6, 14, 11, true);
  },
  /** A call of four: ten meetings. */
  callFour: (s: PixelSketch) => {
    s.sun(19, 3, 4);
    s.box(2, 3, 20, 16, "s");
    s.tile(3, 4, 9, 7, true);
    s.tile(12, 4, 9, 7, false);
    s.tile(3, 11, 9, 7, false);
    s.tile(12, 11, 9, 7, false);
  },
  /** A call of nine: a hundred meetings. */
  callNine: (s: PixelSketch) => {
    s.sun(19, 3, 4);
    s.box(2, 2, 20, 17, "s");
    for (let j = 0; j < 3; j++)
      for (let i = 0; i < 3; i++) s.tile(3 + i * 6, 3 + j * 5, 6, 5, i === 1 && j === 1);
  },
  /** A headset with its microphone lit: five hundred meetings. */
  headset: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.around(12, 11, (x, y, d) => {
      if (y <= 11 && d > 6.5 && d <= 8) s.set(x, y, "o");
    });
    s.box(2, 10, 5, 7, "f");
    s.box(17, 10, 5, 7, "f");
    s.line(5, 17, 9, 19, "o");
    s.rect(9, 18, 4, 2, "W");
  },
  /** A warm cup on a stand: a thousand meetings. */
  trophy: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.around(12, 4, (x, y, d) => {
      if (y >= 3 && d <= 7) s.set(x, y, d > 6 ? "o" : "W");
    });
    s.rect(5, 3, 15, 1, "o");
    s.ditherOver(6, 4, 4, 5, "w", "W");
    s.ring(4.5, 6.5, 2.5, "o");
    s.ring(19.5, 6.5, 2.5, "o");
    s.rect(11, 11, 2, 4, "o");
    s.box(7, 15, 10, 4, "f");
  },

  // ── Ladders: hours ──
  /** A cassette: ten hours. */
  cassette: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(2, 6, 20, 12, "f");
    s.rect(4, 7, 16, 3, "W");
    s.box(7, 11, 10, 5, "s");
    s.ring(9.5, 13.5, 2, "o");
    s.ring(14.5, 13.5, 2, "o");
  },
  /** A long waveform with the loud parts warm: five hundred hours. */
  waveform: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    [2, 4, 7, 3, 9, 12, 6, 4, 10, 14, 8, 5, 3, 7, 11, 6, 2, 4, 6, 3, 2].forEach((h, i) => {
      s.rect(1 + i, 12 - Math.floor(h / 2), 1, h, h >= 10 ? "W" : "o");
    });
  },
  /** A reel of tape with its end running off warm: a thousand hours. */
  reel: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.disc(10, 10, 8.5, "o");
    s.disc(10, 10, 7.5, "s");
    s.ring(10, 10, 5.5, "g");
    s.disc(10, 10, 3, "f");
    s.disc(10, 10, 1.2, "o");
    s.rect(10, 18, 13, 1, "W");
    s.rect(10, 19, 13, 1, "w");
  },
  // ── Meetings ──
  /** A stopwatch with its first quarter warm: short and sweet. */
  stopwatch: (s: PixelSketch) => {
    s.sun(4.5, 4.5, 4);
    s.disc(12, 12, 7.5, "o");
    s.disc(12, 12, 6.5, "f");
    s.around(12, 12, (x, y, d) => {
      if (d <= 6.5 && x >= 12 && y < 12) s.set(x, y, "W");
    });
    s.rect(11, 2, 3, 2, "o");
    s.rect(18, 4, 2, 2, "o");
    s.line(12, 12, 12, 7, "o");
    s.line(12, 12, 16, 12, "o");
  },
  /** A name badge with a warm band: someone saved by name. */
  nameTag: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(3, 6, 18, 12, "f");
    s.rect(4, 7, 16, 3, "W");
    s.rect(6, 12, 9, 1, "g");
    s.rect(6, 14, 6, 1, "g");
    s.rect(11, 3, 2, 3, "o");
  },
  /** Two people side by side, one warm: the same person again. */
  pair: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.bust(7, 7, "s", "s");
    s.bust(16, 8, "W", "f");
    s.rect(1, 19, 22, 1, "o");
  },

  // ── Cilica ──
  /** A speech bubble with a question in it: the first question. */
  question: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.bubble(3, 2, 17, 13, "f");
    s.rect(9, 5, 5, 1, "W");
    s.rect(13, 6, 1, 3, "W");
    s.rect(11, 8, 2, 1, "W");
    s.rect(11, 9, 1, 2, "W");
    s.rect(11, 12, 1, 1, "W");
  },
  /** A wand over a note, throwing sparks: Cilica's first edit. */
  wand: (s: PixelSketch) => {
    s.box(2, 9, 11, 11, "f");
    s.rect(4, 12, 6, 1, "g");
    s.rect(4, 15, 5, 1, "g");
    s.line(9, 18, 18, 7, "o");
    s.line(10, 18, 19, 7, "o");
    s.spark(20, 5);
    s.spark(16, 3);
    s.spark(22, 10);
    s.dither(17, 3, 5, 6, "w");
  },
  /** A warm bookmark ribbon: an answer kept. */
  bookmark: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.box(7, 1, 10, 18, "W");
    s.dither(8, 2, 8, 4, "w");
    for (let i = 0; i < 4; i++) {
      s.rect(8 + i, 18 - i, 8 - i * 2, 1, null);
    }
    s.line(7, 18, 11, 14, "o");
    s.line(16, 18, 12, 14, "o");
  },
  /** Two speech bubbles, back and forth: a hundred conversations. */
  bubbles: (s: PixelSketch) => {
    s.sun(19, 3, 4);
    s.bubble(1, 2, 14, 9, "s");
    s.bubble(8, 8, 15, 9, "f", true);
    for (const x of [12, 15, 18]) s.rect(x, 12, 2, 1, x === 18 ? "W" : "g");
  },
  /** A broom sweeping: scheduled tasks at work. */
  broom: (s: PixelSketch) => {
    s.sun(19, 4, 5);
    s.line(18, 1, 10, 12, "o");
    s.line(19, 2, 11, 12, "o");
    s.around(8, 20, (x, y, d) => {
      if (y >= 12 && y <= 18 && d <= 8) s.set(x, y, d > 7 ? "o" : "W");
    });
    for (let x = 3; x < 14; x += 2) s.set(x, 18, "o");
    s.dither(14, 16, 8, 3, "g");
  },
} satisfies Record<string, (s: PixelSketch) => void>;

/** The illustrations there are. */
export type PixelArtName = keyof typeof ARTS;

/** Every illustration's name, for tests and galleries. */
export const PIXEL_ART_NAMES = Object.keys(ARTS) as PixelArtName[];

/** The art pixels of one illustration. */
export function pixelSketch(name: PixelArtName): PixelSketch {
  const sketch = new PixelSketch();
  ARTS[name](sketch);
  return sketch;
}

/**
 * The ink each one becomes in a locked picture: the outline turns grey, everything warm turns to
 * shade, and the soft warm of the sun goes, so the object is there but not lit yet.
 */
export const LOCKED_INK: Record<PixelInk, PixelInk | null> = {
  o: "g",
  f: "f",
  s: "s",
  g: "s",
  W: "s",
  w: null,
};

/**
 * Paints `name` onto `cv` (24×20) in the colours of the tokens in effect there; `locked` paints
 * it grey with no sun.
 */
function paint(cv: HTMLCanvasElement, name: PixelArtName, locked: boolean): void {
  const ctx = cv.getContext("2d");
  const palette = pixelPalette(cv);
  if (!ctx || !palette) return;
  const img = ctx.createImageData(ART_W, ART_H);
  pixelSketch(name).cells.forEach((cell, i) => {
    const ink = cell && locked ? LOCKED_INK[cell] : cell;
    if (ink) img.data.set([...palette[ink], 255], i * 4);
  });
  ctx.putImageData(img, 0, 0);
}

// ───────── Component ─────────

/**
 * One illustration, repainted when the theme changes. `lg` over a heading or in a card's preview,
 * `card` leading a card or banner, `md` in a row, `sm` inline. `locked` draws it grey with no sun,
 * for something not earned yet.
 */
export function PixelArt({
  name,
  size = "lg",
  locked = false,
  className,
}: {
  name: PixelArtName;
  size?: "lg" | "card" | "md" | "sm";
  locked?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const repaint = () => paint(cv, name, locked);
    repaint();
    return onThemeChange(repaint);
  }, [name, locked]);
  return (
    <canvas
      ref={ref}
      className={cn("nt-pixel-art", className)}
      data-size={size}
      data-locked={locked || undefined}
      width={ART_W}
      height={ART_H}
      aria-hidden
    />
  );
}
