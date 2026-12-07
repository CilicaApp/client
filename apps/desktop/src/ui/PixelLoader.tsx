/**
 * Pixel loaders, drawn from the same illustrations and palette as PixelArt: large on the browser
 * pages' Wait screens, or `inline` at one illustration's size (96×80) beside a line in a card
 * (setting up sync). Both are decorative (the line beside them says what's happening) and still
 * under reduce motion, showing their first finished shape.
 *
 * - `AssembleLoader`: warm pixels rise from below and fly into place, cooling to their true colours,
 *   hold, then fall away; then the next shape. The web editor's gate and the passkey page.
 * - `DecryptLoader`: one illustration starts as flickering noise and settles top down, holds, then
 *   scrambles again. Shared links, whose note is decrypted in the browser.
 */
import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "./cn";
import {
  ART_H,
  ART_W,
  mixRgb,
  onThemeChange,
  type PixelArtName,
  type PixelInk,
  pixelPalette,
  pixelSketch,
} from "./PixelArt";

type Palette = NonNullable<ReturnType<typeof pixelPalette>>;

/** Whether motion should stay still. */
function reduced(): boolean {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Runs `draw(seconds)` every frame until unmount, with the palette kept current through theme
 * changes; under reduce motion draws once at time zero.
 */
function useLoop(
  ref: React.RefObject<HTMLCanvasElement | null>,
  draw: (ctx: CanvasRenderingContext2D, palette: Palette, t: number) => void,
) {
  const drawRef = useRef(draw);
  drawRef.current = draw;
  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    let palette = pixelPalette(cv);
    const still = reduced();
    const t0 = performance.now();
    let raf = 0;
    const frame = (now: number) => {
      if (palette) drawRef.current(ctx, palette, (now - t0) / 1000);
      if (!still) raf = requestAnimationFrame(frame);
    };
    const stopTheme = onThemeChange(() => {
      palette = pixelPalette(cv);
      if (still && palette) drawRef.current(ctx, palette, 0);
    });
    if (still) frame(t0);
    else raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      stopTheme();
    };
  }, [ref]);
}

// ───────── Assemble ─────────

/** The loader's grid: wider and taller than one illustration, so pixels have room to fly. */
const GRID_W = 48;
const GRID_H = 32;
const OFFSET_X = (GRID_W - ART_W) / 2;
const OFFSET_Y = 4;
/** Seconds to fly in, to hold, and to fall away. */
const RISE = 1.7;
const HOLD = 1.3;
const FALL = 0.9;

/** One art pixel on its way: where it starts, where it lands, and its own timing. */
interface Particle {
  ink: PixelInk;
  tx: number;
  ty: number;
  sx: number;
  sy: number;
  delay: number;
  drift: number;
  lag: number;
}

/** The particles for one shape, from random places just below the grid. */
function particlesFor(name: PixelArtName): Particle[] {
  const out: Particle[] = [];
  pixelSketch(name).cells.forEach((ink, i) => {
    if (!ink) return;
    const ty = OFFSET_Y + Math.floor(i / ART_W);
    out.push({
      ink,
      tx: OFFSET_X + (i % ART_W),
      ty,
      sx: Math.random() * GRID_W,
      sy: GRID_H + Math.random() * 8,
      // The bottom of the shape arrives first, as if built upward
      delay: Math.random() * 0.55 + (ART_H - (ty - OFFSET_Y)) * 0.025,
      drift: (Math.random() - 0.5) * 6,
      lag: Math.random() * 0.3,
    });
  });
  return out;
}

const easeOut = (t: number) => 1 - (1 - t) ** 3;

/** Shapes built from rising pixels, one after another, in a loop. */
export function AssembleLoader({
  shapes,
  inline = false,
  className,
}: {
  shapes: readonly PixelArtName[];
  /** At one illustration's size, cropped to the art. */
  inline?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const cycle = RISE + HOLD + FALL;
  const state = useRef<{ index: number; parts: Particle[] }>({
    index: -1,
    parts: [],
  });

  useLoop(ref, (ctx, palette, t) => {
    const index = Math.floor(t / cycle) % shapes.length;
    const s = state.current;
    const shape = shapes[index];
    if (index !== s.index && shape) {
      s.index = index;
      s.parts = particlesFor(shape);
    }
    const local = t % cycle;
    ctx.clearRect(0, 0, GRID_W, GRID_H);

    // Still: the first shape, finished
    if (reduced()) {
      for (const p of s.parts) {
        ctx.fillStyle = rgb(palette[p.ink]);
        ctx.fillRect(p.tx, p.ty, 1, 1);
      }
      return;
    }

    for (const p of s.parts) {
      let x: number;
      let y: number;
      let colour = palette[p.ink];
      let alpha = 1;
      if (local < RISE + HOLD) {
        // Flying in warm, cooling to its own colour as it lands
        const k = Math.min(1, Math.max(0, (local - p.delay) / (RISE - 0.6)));
        const e = easeOut(k);
        x = p.sx + (p.tx - p.sx) * e;
        y = p.sy + (p.ty - p.sy) * e;
        alpha = Math.min(1, k * 3);
        if (k < 1) colour = mixRgb(palette.W, palette[p.ink], Math.max(0, k * 1.4 - 0.4));
      } else {
        // Falling away, warming and fading into the scene
        const k = Math.max(0, (local - RISE - HOLD - p.lag) / (FALL - 0.3));
        x = p.tx + p.drift * k;
        y = p.ty + 14 * k * k;
        alpha = Math.max(0, 1 - k);
        colour = mixRgb(palette[p.ink], palette.w, Math.min(1, k * 2));
      }
      ctx.fillStyle = rgb(colour, alpha);
      ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
    }
  });

  return (
    <InlineFrame inline={inline}>
      <canvas
        ref={ref}
        className={cn("nt-pixel-loader", className)}
        data-kind="assemble"
        width={GRID_W}
        height={GRID_H}
        aria-hidden
      />
    </InlineFrame>
  );
}

// ───────── Decrypt ─────────

/** Seconds to settle, to hold clean, and to scramble again. */
const RESOLVE = 2.6;
const KEEP = 1.6;
const SCRAMBLE = 0.7;
/** How often the noise changes, in seconds. */
const FLICKER = 0.07;
/** What a scrambled pixel may show; nulls leave holes. */
const NOISE: readonly (PixelInk | null)[] = ["o", "s", "g", "w", "f", "W", null, null];

/** One illustration resolving out of noise, top down, in a loop. */
export function DecryptLoader({
  art,
  inline = false,
  className,
}: {
  art: PixelArtName;
  /** At one illustration's size. */
  inline?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({
    round: -1,
    order: [] as number[],
    tick: -1,
    noise: [] as (PixelInk | null)[],
  });

  useLoop(ref, (ctx, palette, t) => {
    const target = pixelSketch(art).cells;
    const s = state.current;
    const cycle = RESOLVE + KEEP + SCRAMBLE;
    const round = Math.floor(t / cycle);

    // Each round, every pixel gets the moment it settles: higher rows first, with some scatter
    if (round !== s.round) {
      s.round = round;
      s.order = target.map((_, i) => (Math.floor(i / ART_W) / ART_H) * 0.55 + Math.random() * 0.45);
    }
    const tick = Math.floor(t / FLICKER);
    if (tick !== s.tick) {
      s.tick = tick;
      s.noise = target.map(() => NOISE[Math.floor(Math.random() * NOISE.length)] ?? null);
    }

    const local = reduced() ? RESOLVE : t % cycle;
    const img = ctx.createImageData(ART_W, ART_H);
    target.forEach((ink, i) => {
      const settles = s.order[i] ?? 0;
      const noise = s.noise[i] ?? null;
      let shown: PixelInk | null;
      if (local < RESOLVE) shown = local / RESOLVE > settles ? ink : noise;
      else if (local < RESOLVE + KEEP) shown = ink;
      else shown = (local - RESOLVE - KEEP) / SCRAMBLE > 1 - settles ? noise : ink;
      if (shown) img.data.set([...palette[shown], 255], i * 4);
    });
    ctx.putImageData(img, 0, 0);
  });

  return (
    <InlineFrame inline={inline}>
      <canvas
        ref={ref}
        className={cn("nt-pixel-loader", className)}
        data-kind="decrypt"
        width={ART_W}
        height={ART_H}
        aria-hidden
      />
    </InlineFrame>
  );
}

/** The 96×80 frame an inline loader is cropped to; nothing around a full-size one. */
function InlineFrame({ inline, children }: { inline: boolean; children: ReactNode }) {
  return inline ? (
    <span className="nt-pixel-loader-inline" aria-hidden>
      {children}
    </span>
  ) : (
    children
  );
}

/** A canvas fill style. */
function rgb([r, g, b]: [number, number, number], alpha = 1): string {
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
