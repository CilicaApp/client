/**
 * Small pixel illustrations for the browser pages (the web editor's gate, shared links, the passkey
 * page): a laptop, a key, a link pulled apart and so on, each in front of a dithered warm sun. Drawn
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
  /** A pile of notes: a hundred of them. */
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
    s.box(6, 6, 12, 13, "f");
    s.set(6, 6, null);
    s.set(17, 6, null);
    s.set(6, 18, null);
    s.set(17, 18, null);
    s.box(8, 3, 8, 3, "s");
    s.line(9, 12, 11, 14, "W");
    s.line(9, 13, 11, 15, "W");
    s.line(11, 14, 15, 10, "W");
    s.line(11, 15, 15, 11, "W");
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
    s.sun(19, 4, 5);
    s.box(4, 4, 16, 14, "f");
    s.rect(4, 4, 16, 3, "o");
    s.rect(7, 2, 2, 4, "o");
    s.rect(15, 2, 2, 4, "o");
    for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) s.set(7 + i * 3, 9 + j * 3, "g");
    s.rect(13, 12, 2, 2, "W");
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
 * One illustration, repainted when the theme changes. `lg` over a heading, `md` in a row, `sm`
 * inline. `locked` draws it grey with no sun, for something not earned yet.
 */
export function PixelArt({
  name,
  size = "lg",
  locked = false,
  className,
}: {
  name: PixelArtName;
  size?: "lg" | "md" | "sm";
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
