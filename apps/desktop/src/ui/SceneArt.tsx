/**
 * Dithered pixel scenes: the setup window's background and the art behind the scene themes. The
 * ridgeline has drifting clouds, dawn in a light theme and night with stars in a dark one; the pine
 * forest, the desert, the coast, the city and the open water are still. Every scene has a day for a light
 * theme and a night for a dark one. Drawn in code at a third of the window's size and scaled up
 * without smoothing, so they ship no image and cost nothing in the installer.
 *
 * Every colour comes from the theme tokens (`bg-canvas`, `ink`, `scene-tint`), mixed per layer, so
 * a scene repaints itself when the theme changes. Reduce motion keeps it still.
 *
 * `sun` sets how high the sun stands: 0 on the ridges, 1 its usual height, up to 2 well above it.
 * The Windows installer raises it as Cilica installs and lowers it as Cilica is removed. It eases
 * toward a new value.
 *
 * `live` is what a living theme tells its scene (`SceneLive`): where the sun stands across the
 * sky, the season in the pines, a sky of stars that stand for notes, and a sighting passing
 * through the sea. A sighting is the only thing here that plays on its own, once, over the still
 * scene; Reduce motion never starts one.
 */
import { useEffect, useRef } from "react";

type Rgb = [number, number, number];

/** Pixel size: each scene pixel covers this many CSS pixels. */
const SCALE = 3;
/** Repaint at most this often while drifting; the motion is slow. */
const FRAME_MS = 50;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const CLOUDS = [
  { x: 0.12, y: 0.64, r: 0.11 },
  { x: 0.58, y: 0.6, r: 0.08 },
  { x: 0.95, y: 0.67, r: 0.1 },
] as const;
const RIDGES = 5;

/** Parse a computed colour: `#rgb`, `#rrggbb(aa)` or `rgb(a)(…)`. */
export function parseColor(value: string): Rgb | null {
  const v = value.trim();
  if (v.startsWith("#")) {
    const hex =
      v.length === 4
        ? v
            .slice(1)
            .split("")
            .map((c) => c + c)
            .join("")
        : v.slice(1, 7);
    if (hex.length !== 6) return null;
    const n = Number.parseInt(hex, 16);
    return Number.isNaN(n) ? null : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = v.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

const luminance = ([r, g, b]: Rgb) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

export interface ScenePalette {
  dark: boolean;
  sky: Rgb[];
  sun: Rgb;
  sunCore: Rgb;
  ridges: Rgb[];
  ridgeEdges: Rgb[];
  cloud: Rgb;
  cloudShade: Rgb;
  star: Rgb | null;
  /** A star that stands for a note, and one for a note from today: ink dots on a light page. */
  noteStar: Rgb;
  noteBright: Rgb;
}

/** Derive the scene from three tokens. Far ridges sit in the haze; near ones carry the most ink. */
export function scenePalette(canvas: Rgb, ink: Rgb, warm: Rgb): ScenePalette {
  const dark = luminance(canvas) < 0.5;
  const sky = (dark ? [0, 0.025, 0.06, 0.1, 0.14] : [0, 0.07, 0.16, 0.27, 0.4]).map((t) =>
    mix(canvas, warm, t),
  );
  const ridges = Array.from({ length: RIDGES }, (_, i) => {
    const depth = i / (RIDGES - 1);
    // By day the far ridges take the sky's warmth and the near ones the ink, so each rank reads.
    const t = dark ? 0.22 - depth * 0.1 : 0.12 + depth * 0.3;
    return mix(mix(canvas, warm, dark ? 0.08 : 0.26 + depth * 0.12), ink, t);
  });
  const ridgeEdges = ridges.map((r) => mix(r, dark ? ink : canvas, dark ? 0.07 : 0.14));
  return {
    dark,
    sky,
    sun: dark ? mix(ink, warm, 0.25) : mix(canvas, warm, 0.62),
    sunCore: dark ? mix(ink, warm, 0.1) : mix(canvas, warm, 0.24),
    ridges,
    ridgeEdges,
    cloud: dark ? mix(canvas, ink, 0.12) : mix(canvas, ink, 0.01),
    cloudShade: dark ? mix(canvas, ink, 0.08) : mix(mix(canvas, warm, 0.16), ink, 0.09),
    star: dark ? mix(ink, warm, 0.2) : null,
    noteStar: dark ? mix(ink, warm, 0.2) : mix(canvas, ink, 0.5),
    noteBright: dark ? mix(ink, warm, 0.25) : mix(mix(canvas, ink, 0.85), warm, 0.35),
  };
}

const rnd = (i: number, s: number) => {
  const x = Math.sin(i * 127.1 + s * 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const noise = (x: number, s: number) => {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return rnd(i, s) * (1 - u) + rnd(i + 1, s) * u;
};
const fbm = (x: number, s: number) =>
  noise(x, s) * 0.6 + noise(x * 2.1, s + 3) * 0.27 + noise(x * 4.3, s + 7) * 0.13;

/** How far the sun moves toward a new height each frame. */
const SUN_EASE = 0.12;

/** A star in a sky of notes: where it stands in the sky (0..1 each way) and whether it is from today. */
export interface SkyStar {
  x: number;
  y: number;
  bright: boolean;
}

/** A sky drawn from notes: one star each, with lines joining the notes that link to each other. */
export interface StarSky {
  stars: readonly SkyStar[];
  /** Pairs of indexes into `stars`. */
  lines: readonly (readonly [number, number])[];
}

/** Where a sky of notes sits in the window: under the veil, above the ridges. */
const SKY_BOX = { left: 0.03, right: 0.97, top: 0.4, bottom: 0.84 };

/** What a star-sky pixel is: nothing (0), a line, a star or a bright star. Higher wins. */
const Sky = { Line: 1, Star: 2, Bright: 3 } as const;

/** A sky of notes as a mask over the image: lines first, then stars over them. */
export function skyMask(sky: StarSky, W: number, H: number): Uint8Array {
  const mask = new Uint8Array(W * H);
  const mark = (x: number, y: number, v: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H && (mask[y * W + x] ?? 0) < v) mask[y * W + x] = v;
  };
  const place = (s: SkyStar): [number, number] => [
    Math.round(W * (SKY_BOX.left + (SKY_BOX.right - SKY_BOX.left) * s.x)),
    Math.round(H * (SKY_BOX.top + (SKY_BOX.bottom - SKY_BOX.top) * s.y)),
  ];
  for (const [a, b] of sky.lines) {
    const from = sky.stars[a];
    const to = sky.stars[b];
    if (!from || !to) continue;
    let [x0, y0] = place(from);
    const [x1, y1] = place(to);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let e = dx + dy;
    // A dotted line: every other step, so it reads as a thread and not a wire.
    for (let step = 0; ; step++) {
      if (step % 2 === 0) mark(x0, y0, Sky.Line);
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
  for (const star of sky.stars) {
    const [x, y] = place(star);
    if (!star.bright) {
      mark(x, y, Sky.Star);
      continue;
    }
    mark(x, y, Sky.Bright);
    mark(x - 1, y, Sky.Bright);
    mark(x + 1, y, Sky.Bright);
    mark(x, y - 1, Sky.Bright);
    mark(x, y + 1, Sky.Bright);
  }
  return mask;
}

/** What a painter is told beyond the tokens: the sun, and what a living theme adds. */
export interface SceneOptions {
  /** The ridgeline's sun: 0 on the ridges, 1 its usual height, up to 2 well above it. */
  sun?: number;
  /** The ridgeline's sun across the sky, 0 at the left edge to 1 at the right. */
  sunX?: number;
  /** The season in the pines. Summer is the forest as it always was. */
  season?: Season;
  /** The ridgeline with a star for every note: low ridges and no sun, moon or cloud. */
  sky?: StarSky;
}

export type Season = "spring" | "summer" | "autumn" | "winter";

/**
 * Paint one frame into `img` (width × height scene pixels) at time `t` in ms, the sun at `sun`
 * (0..2) or wherever `options` puts it.
 */
export function paintScene(
  img: ImageData,
  p: ScenePalette,
  t: number,
  sun = 1,
  options: SceneOptions = {},
) {
  const { width: W, height: H, data } = img;
  const drift = t * 0.000012;
  const notes = options.sky ? skyMask(options.sky, W, H) : null;
  const thread = mix(p.sky[2] as Rgb, p.noteStar, 0.4);
  const tops = p.ridges.map((_, L) => {
    // Under a sky of notes the ridges sit low and flat, so the sky has room.
    const base = H * (notes ? 0.87 + L * 0.03 : 0.74 + L * 0.05);
    const amp = H * (notes ? 0.05 - L * 0.005 : 0.1 - L * 0.01);
    const freq = 2.2 + L * 0.9;
    const parallax = 0.15 + L * 0.35;
    return Array.from(
      { length: W },
      (_, x) => base - amp * fbm((x / W) * freq + L * 9.3 + drift * parallax * 40, L + 1),
    );
  });
  const sunX = W * (options.sunX ?? 0.74);
  const sunY = H * (0.88 - 0.16 * Math.min(2, Math.max(0, sun)));
  const sunR = W * 0.06;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = BAYER[(y & 3) * 4 + (x & 3)] ?? 0.5;
      let c: Rgb;
      let layer = -1;
      for (let k = p.ridges.length - 1; k >= 0; k--) {
        if (y >= (tops[k]?.[x] ?? H)) {
          layer = k;
          break;
        }
      }
      if (layer >= 0) {
        const depth = y - (tops[layer]?.[x] ?? H);
        const edge =
          depth < 2 + (b > 0.5 ? 1 : 0) || (layer >= 2 && rnd(x * 7 + y * 13, layer) > 0.93);
        c = (edge ? p.ridgeEdges[layer] : p.ridges[layer]) as Rgb;
      } else {
        const v = (y / (H * 0.86)) * (p.sky.length - 1);
        const i0 = Math.min(p.sky.length - 1, Math.floor(v));
        c = p.sky[Math.min(p.sky.length - 1, v - i0 > b ? i0 + 1 : i0)] as Rgb;
        const dist = Math.hypot(x - sunX, y - sunY);
        const note = notes ? (notes[y * W + x] ?? 0) : 0;
        if (notes) {
          if (note === Sky.Bright) c = p.noteBright;
          else if (note === Sky.Star) c = p.noteStar;
          else if (note === Sky.Line) c = thread;
        } else if (dist < sunR) c = dist < sunR * 0.72 ? p.sunCore : p.sun;
        else if (dist < sunR * 2.4 && (1 - (dist - sunR) / (sunR * 1.4)) * 0.55 > b) c = p.sun;
        if (
          !notes &&
          p.star &&
          y < H * 0.72 &&
          rnd(x * 31 + y * 17, 2) > 0.994 &&
          (rnd(x + y, 5) + t * 0.0004) % 1 > 0.25
        )
          c = p.star;
        for (const cl of notes ? [] : CLOUDS) {
          const cx = (((cl.x + drift * 26) % 1.3) - 0.15) * W;
          const cy = cl.y * H;
          const r = cl.r * W;
          const ex = (x - cx) / (r * 2.2);
          const ey = (y - cy) / r;
          const f =
            Math.max(0, 1 - (ex * ex + ey * ey)) +
            Math.max(
              0,
              1 - (((x - cx - r * 0.9) / (r * 1.3)) ** 2 + ((y - cy + r * 0.35) / (r * 0.8)) ** 2),
            ) +
            Math.max(
              0,
              1 - (((x - cx + r) / (r * 1.1)) ** 2 + ((y - cy + r * 0.15) / (r * 0.7)) ** 2),
            );
          if (f > 0.35 + b * 0.25) c = ey > 0.25 ? p.cloudShade : p.cloud;
        }
      }
      const o = (y * W + x) * 4;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
}

/** The three colours a scene is mixed from: the page, the text and the theme's tint. */
export interface SceneTones {
  canvas: Rgb;
  ink: Rgb;
  tint: Rgb;
  /** A rose, for blossom and the buoy (`speaker-6`). Without it they take the tint. */
  rose?: Rgb;
  /** The theme's bright accent (`home-accent`), for the sea's glow at night. */
  glow?: Rgb;
}

export type SceneKind = "ridgeline" | "pines" | "mesa" | "ocean" | "city" | "open_water";

const at = (a: ArrayLike<number>, i: number) => a[i] ?? 0;
const bayer = (x: number, y: number) => BAYER[(y & 3) * 4 + (x & 3)] ?? 0.5;

/** One of `bands`, dithered between neighbours as `v` runs from 0 to the last index. */
function band(bands: Rgb[], v: number, b: number): Rgb {
  const last = bands.length - 1;
  const i0 = Math.min(last, Math.max(0, Math.floor(v)));
  return bands[Math.min(last, v - i0 > b ? i0 + 1 : i0)] as Rgb;
}

/** A sun: a core, a rim and a dithered halo. `null` outside it. */
function disc(
  x: number,
  y: number,
  b: number,
  cx: number,
  cy: number,
  r: number,
  core: Rgb,
  glow: Rgb,
): Rgb | null {
  const dist = Math.hypot(x - cx, y - cy);
  if (dist < r) return dist < r * 0.72 ? core : glow;
  if (dist < r * 2.4 && (1 - (dist - r) / (r * 1.4)) * 0.55 > b) return glow;
  return null;
}

function put(data: Uint8ClampedArray, o: number, c: Rgb) {
  data[o] = c[0];
  data[o + 1] = c[1];
  data[o + 2] = c[2];
  data[o + 3] = 255;
}

/**
 * A pine forest in mist: four ranks of trees, the far ones lost in haze. Morning in a light theme;
 * in a dark one the near trees are the darkest, under a moon and stars.
 * A season other than summer adds to it: blossom in spring, falling leaves in autumn, and in
 * winter snow on the boughs, on the ground and in the air. The colours follow the look it wears.
 */
export function paintPines(
  img: ImageData,
  { canvas, ink, tint, rose }: SceneTones,
  season: Season = "summer",
) {
  const { width: W, height: H, data } = img;
  const dark = luminance(canvas) < 0.5;
  const unit = H / 267;
  const ranks = 4;
  const colours = Array.from({ length: ranks }, (_, k) =>
    dark
      ? mix(mix(canvas, tint, 0.36 - 0.09 * k), ink, 0.14 - 0.04 * k)
      : mix(mix(canvas, tint, 0.22 + 0.1 * k), ink, 0.06 + 0.09 * k),
  );
  const mist = mix(canvas, tint, dark ? 0.18 : 0.1);
  const hazed = colours.map((c) => mix(c, mist, 0.55));
  const sky = [0, 0.05, 0.12, 0.2, 0.28].map((t) => mix(canvas, tint, dark ? t * 0.9 : t));
  const ridges: Float32Array[] = [];
  const trees: Uint8Array[] = [];
  for (let k = 0; k < ranks; k++) {
    const base = H * (0.69 + k * 0.08);
    const amp = H * (0.06 - k * 0.006);
    const ridge = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      ridge[x] = base - amp * fbm((x / W) * (2 + k * 0.8) + k * 5.1, k + 11);
    }
    const mask = new Uint8Array(W * H);
    let x = -8 * unit;
    for (let i = 0; x < W + 8 * unit; i++) {
      const h = (9 + k * 8) * unit * (0.55 + 0.9 * rnd(i, k + 20));
      const w = Math.max(2, h * 0.34);
      const tx = Math.floor(x);
      const tip = Math.floor(at(ridge, Math.min(W - 1, Math.max(0, tx))) - h) + 1;
      const tier = h / 3;
      for (let p = 0; p < h + 2; p++) {
        const n = Math.min(2, Math.floor(p / tier));
        const f = Math.min(1, (p - n * tier) / tier);
        const half = Math.floor(w * (0.25 + 0.75 * f) * ((n + 1.5) / 3.5));
        const yy = tip + p;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -half; dx <= half; dx++) {
          if (tx + dx >= 0 && tx + dx < W) mask[yy * W + tx + dx] = 1;
        }
      }
      x += w * 1.15 + rnd(i, k + 30) * (7 - k) * unit;
    }
    ridges.push(ridge);
    trees.push(mask);
  }
  const sunCore = dark ? mix(ink, tint, 0.08) : mix(canvas, tint, 0.04);
  const sunGlow = dark ? mix(canvas, ink, 0.28) : mix(canvas, tint, 0.3);
  const snow = dark ? mix(canvas, ink, 0.4) : mix(canvas, [255, 255, 255], 0.75);
  const blossom = mix(canvas, rose ?? tint, dark ? 0.7 : 0.85);
  const leaf = mix(canvas, tint, 0.85);
  const star = dark ? mix(ink, tint, 0.2) : null;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = bayer(x, y);
      let c: Rgb | null = null;
      for (let k = ranks - 1; k >= 0; k--) {
        const top = at(ridges[k] as Float32Array, x);
        const mask = trees[k] as Uint8Array;
        const tree = at(mask, y * W + x) === 1;
        if (y >= top || tree) {
          const depth = y - top;
          const lost = k < ranks - 1 && depth > 0 && depth / (H * 0.07) > b + 0.15;
          c = (lost ? hazed[k] : colours[k]) as Rgb;
          if (season === "winter") {
            // Snow lies on the top of each bough and on the ground between the trunks.
            const bough = tree && y > 0 && at(mask, (y - 1) * W + x) === 0;
            const under = tree && y > 1 && at(mask, (y - 2) * W + x) === 0 && b > 0.5;
            if (bough || under || (!tree && depth >= 0 && depth < 2)) c = snow;
          } else if (
            season === "spring" &&
            tree &&
            k >= 1 &&
            // Blossom in small clusters, two pixels across, so it reads as flowers and not as noise.
            rnd((x >> 1) * 3 + (y >> 1) * 19, k + 40) > 0.86
          ) {
            c = blossom;
          }
          break;
        }
      }
      const drifting = rnd(x * 29 + y * 23, 8);
      if (season === "winter" && drifting > 0.994 && y > H * 0.4) c = snow;
      if (season === "autumn" && drifting > 0.9965 && y > H * 0.5) c = leaf;
      if (season === "spring" && drifting > 0.998 && y > H * 0.5) c = blossom;
      c ??= disc(
        x,
        y,
        b,
        W * 0.3,
        H * (dark ? 0.54 : 0.6),
        W * (dark ? 0.035 : 0.05),
        sunCore,
        sunGlow,
      );
      if (!c && star && y < H * 0.72 && rnd(x * 31 + y * 17, 2) > 0.994) c = star;
      c ??= band(sky, (y / (H * 0.86)) * (sky.length - 1), b);
      put(data, (y * W + x) * 4, c);
    }
  }
}

/**
 * Desert buttes: two ranks of flat-topped rock, dunes and a few cacti. Sunset in a light theme; in
 * a dark one the moon rises warm behind the far rock, under stars.
 */
export function paintMesa(img: ImageData, { canvas, ink, tint }: SceneTones) {
  const { width: W, height: H, data } = img;
  const unit = H / 267;
  const dark = luminance(canvas) < 0.5;
  const colours = Array.from({ length: 4 }, (_, k) =>
    dark
      ? mix(mix(canvas, tint, 0.34 - 0.08 * k), ink, 0.07 - 0.02 * k)
      : mix(mix(canvas, tint, 0.38 + 0.1 * k), ink, 0.05 + 0.1 * k),
  );
  const edges = colours.map((c) => mix(c, dark ? ink : canvas, dark ? 0.1 : 0.22));
  const cactusColour = dark ? mix(canvas, [0, 0, 0], 0.45) : mix(colours[3] as Rgb, ink, 0.4);
  const sky = [0, 0.06, 0.14, 0.24, 0.36].map((t) => mix(canvas, tint, dark ? t * 0.6 : t));
  const star = dark ? mix(ink, tint, 0.2) : null;
  const plateau = (n: number) =>
    Math.min(1, Math.max(0, (n - 0.42) * 9)) * 0.6 +
    Math.min(1, Math.max(0, (n - 0.66) * 12)) * 0.4;
  const tops = [
    (x: number) => H * 0.83 - H * 0.2 * plateau(noise((x / W) * 3.4 + 0.7, 31)),
    (x: number) => H * 0.88 - H * 0.15 * plateau(noise((x / W) * 2.3 + 4.1, 41)),
    (x: number) => H * 0.93 - H * 0.05 * fbm((x / W) * 2.6 + 2.0, 51),
    (x: number) => H * 0.99 - H * 0.04 * fbm((x / W) * 3.4 + 8.0, 61),
  ].map((top) => Float32Array.from({ length: W }, (_, x) => top(x)));
  const strata = Math.max(3, Math.round(6 * unit));
  const cacti = new Uint8Array(W * H);
  const mark = (x: number, y: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H) cacti[y * W + x] = 1;
  };
  const girth = unit > 0.6 ? 1 : 0;
  for (const [fx, scale] of [
    [0.09, 1],
    [0.36, 0.7],
    [0.9, 1.2],
  ] as const) {
    const cx = Math.floor(W * fx);
    const base = Math.floor(at(tops[3] as Float32Array, cx)) + 2;
    const tall = Math.round(18 * scale * unit);
    const reach = Math.round(5 * scale * unit) + 1 + girth;
    for (let y = base - tall; y < base; y++) {
      for (let dx = -girth; dx <= girth; dx++) mark(cx + dx, y);
    }
    const left = base - Math.round(tall * 0.45);
    const right = base - Math.round(tall * 0.3);
    for (let dx = 1; dx <= reach; dx++) {
      mark(cx - dx, left);
      mark(cx + dx, right);
    }
    for (let y = base - Math.round(tall * 0.75); y <= left; y++) {
      for (let dx = 0; dx <= girth; dx++) mark(cx - reach + dx, y);
    }
    for (let y = base - Math.round(tall * 0.62); y <= right; y++) {
      for (let dx = 0; dx <= girth; dx++) mark(cx + reach - dx, y);
    }
  }
  const sunCore = dark ? mix(mix(canvas, tint, 0.6), ink, 0.35) : mix(canvas, tint, 0.2);
  const sunGlow = dark ? mix(canvas, tint, 0.48) : mix(canvas, tint, 0.55);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = bayer(x, y);
      let c: Rgb | null = at(cacti, y * W + x) ? cactusColour : null;
      for (let k = 3; k >= 0 && !c; k--) {
        const depth = y - at(tops[k] as Float32Array, x);
        if (depth < 0) continue;
        const lit =
          depth < 2 + (b > 0.5 ? 1 : 0) ||
          (k < 2
            ? Math.floor(depth) % strata === strata - 1 && b > 0.25
            : rnd(x * 7 + y * 13, k) > 0.94);
        c = (lit ? edges[k] : colours[k]) as Rgb;
      }
      c ??= disc(x, y, b, W * 0.6, H * 0.75, W * (dark ? 0.07 : 0.09), sunCore, sunGlow);
      if (!c && star && y < H * 0.7 && rnd(x * 31 + y * 17, 2) > 0.994) c = star;
      c ??= band(sky, (y / (H * 0.86)) * (sky.length - 1), b);
      put(data, (y * W + x) * 4, c);
    }
  }
}

/**
 * The coast: swell that spreads toward you, a headland with a lighthouse, one sail and foam. A low
 * sun with its glitter on the water in a light theme; a moon, stars and a lit lamp in a dark one.
 */
export function paintOcean(img: ImageData, { canvas, ink, tint }: SceneTones) {
  const { width: W, height: H, data } = img;
  const dark = luminance(canvas) < 0.5;
  const unit = H / 267;
  const horizon = Math.round(H * 0.7);

  // ── Colours ──
  const sky = [0, 0.05, 0.11, 0.18, 0.26].map((t) => mix(canvas, tint, t));
  const sea = Array.from({ length: 5 }, (_, k) =>
    dark
      ? mix(mix(canvas, tint, 0.27 - 0.035 * k), ink, 0.09 - 0.012 * k)
      : mix(mix(canvas, tint, 0.34 + 0.09 * k), ink, 0.08 + 0.08 * k),
  );
  const crest = sea.map((c) => mix(c, dark ? ink : canvas, dark ? 0.12 : 0.26));
  const foam = dark ? mix(sea[4] as Rgb, ink, 0.22) : mix(sea[4] as Rgb, canvas, 0.45);
  const land = dark ? canvas : mix(mix(canvas, tint, 0.24), ink, 0.26);
  const landEdge = mix(land, dark ? ink : canvas, dark ? 0.1 : 0.18);
  // By day the tower is a dark mark against the pale sky, its lamp room white.
  const tower = dark ? mix(canvas, ink, 0.22) : mix(mix(canvas, tint, 0.2), ink, 0.45);
  const lamp = dark ? mix(ink, tint, 0.15) : mix(canvas, [255, 255, 255], 0.85);
  const beam = dark ? mix(mix(canvas, tint, 0.2), ink, 0.14) : null;
  const sunCore = dark ? mix(ink, tint, 0.08) : mix(canvas, [255, 255, 255], 0.85);
  const sunGlow = dark ? mix(canvas, ink, 0.28) : mix(canvas, tint, 0.42);
  const glint = mix(sea[2] as Rgb, dark ? ink : canvas, dark ? 0.22 : 0.4);
  const streak = dark ? mix(canvas, ink, 0.08) : mix(canvas, tint, 0.06);
  const star = dark ? mix(ink, tint, 0.2) : null;
  const sail = dark ? mix(canvas, ink, 0.3) : mix(canvas, [255, 255, 255], 0.85);
  const hull = dark ? mix(canvas, ink, 0.05) : mix(sea[1] as Rgb, ink, 0.45);

  // ── Shapes ──
  const sunX = W * 0.72;
  const sunY = horizon - H * (dark ? 0.16 : 0.07);
  const sunR = W * (dark ? 0.035 : 0.05);
  // The headland rises from the left, clear of the sidebar, and runs into the sea.
  const peak = 0.27;
  const span = 0.24;
  const head = Float32Array.from({ length: W }, (_, x) => {
    const d = Math.abs(x / W - peak) / span;
    if (d >= 1) return H;
    const fall = (1 - d * d) * (x / W < peak ? 1 : 1 - d * 0.35);
    return horizon - H * 0.1 * fall * (0.7 + 0.3 * fbm((x / W) * 9 + 2, 71)) + 1;
  });
  const towerX = Math.round(W * (peak - 0.012));
  const towerBase = at(head, towerX);
  const towerTop = Math.round(towerBase) - Math.round(14 * unit);
  const lampY = towerTop + Math.round(1.5 * unit);
  const towerW = Math.max(1, Math.round(1.6 * unit));
  const boatX = Math.round(W * 0.47);
  const boatY = horizon + Math.round(5 * unit);
  const sailH = Math.max(5, Math.round(16 * unit));
  const hullW = Math.round(6 * unit);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = bayer(x, y);
      let c: Rgb | null = null;

      // The boat: a main sail, a jib and the hull.
      const sy = boatY - y;
      const sx = x - boatX;
      if (sy >= 1 && sy <= sailH && sx >= 0 && sx <= Math.round((sailH - sy) * 0.55)) c = sail;
      else if (
        sy >= 1 &&
        sy <= Math.round(sailH * 0.8) &&
        sx < 0 &&
        sx >= -Math.round((sailH * 0.8 - sy) * 0.35)
      )
        c = sail;
      else if (sy >= -1 && sy <= 0 && Math.abs(sx + 1) <= hullW - (sy === -1 ? 1 : 0)) c = hull;

      // The lighthouse: a tapering tower under its lamp.
      if (!c && y >= towerTop && y <= towerBase + 1) {
        const k = (y - towerTop) / (towerBase - towerTop);
        if (Math.abs(x - towerX) <= towerW * (0.7 + 0.5 * k)) c = k < 0.18 ? lamp : tower;
      }

      // The headland.
      const top = at(head, x);
      if (!c && y >= top && y < horizon + 2) c = y - top < 2 + (b > 0.5 ? 1 : 0) ? landEdge : land;

      // The sea: banded water, dashed crests, the glitter path and a lace of foam.
      if (!c && y >= horizon) {
        const t = (y - horizon) / (H - horizon);
        c = band(sea, t * (sea.length - 1) + 0.2, b);
        const spacing = 2 + t * 8 * unit;
        const row = Math.floor((y - horizon) / spacing);
        const inRow = y - horizon - row * spacing;
        const dash = fbm(x / (W * (0.025 + 0.03 * t)) + row * 3.7, 90 + (row % 7));
        if (inRow < 1 + t && dash > 0.56 + b * 0.16)
          c = crest[Math.min(4, Math.floor(t * 5))] as Rgb;
        const half = sunR * (0.8 + 3 * t);
        const off = Math.abs(x - sunX);
        if (off < half && inRow < 2 && rnd(x * 13 + y * 7, 4) > 0.55 + (off / half) * 0.45)
          c = glint;
        const lace = H * 0.955 - H * 0.02 * fbm(x / (W * 0.08), 97);
        if (y > lace && y < lace + 2 * unit + 1 && b > 0.3) c = foam;
      }

      // The sky: sun or moon, the lamp's beam at night, stars, two thin clouds.
      if (!c && y < horizon) c = disc(x, y, b, sunX, sunY, sunR, sunCore, sunGlow);
      if (!c && beam && y < horizon) {
        const dx = x - towerX;
        const reach = W * 0.34;
        const spread = dx * 0.1 + 1;
        const dy = Math.abs(y - lampY);
        if (dx > 0 && dx < reach && dy < spread && (1 - dx / reach) * (1 - dy / spread) * 0.95 > b)
          c = beam;
      }
      if (!c && star && y < horizon - 4 && rnd(x * 31 + y * 17, 2) > 0.994) c = star;
      if (!c) {
        for (const [cy, cx, len] of [
          [0.5, 0.42, 0.24],
          [0.58, 0.88, 0.18],
        ] as const) {
          const ex = (x / W - cx) / len;
          const ey = (y / H - cy) / 0.012;
          if (ex * ex + ey * ey < 1 - b * 0.35) c = streak;
        }
      }
      c ??= band(sky, (y / (H * 0.86)) * (sky.length - 1), b);
      put(data, (y * W + x) * 4, c);
    }
  }
}

/** The ranks of buildings in the city: far towers in haze, then two nearer and lower. */
const BLOCKS = 3;

/**
 * A city skyline: three ranks of buildings, the far towers tallest and lost in haze. By day, in a
 * light theme, the windows are glass that catches the low sun here and there. In a dark theme the
 * same windows are lit (most warm, a few cool, many dark), the masts carry red beacons, street
 * lamps run along the bottom and the sky glows above the roofs under a moon and a few stars.
 */
export function paintCity(img: ImageData, { canvas, ink, tint, rose, glow }: SceneTones) {
  const { width: W, height: H, data } = img;
  const dark = luminance(canvas) < 0.5;
  const unit = Math.max(1, Math.round(H / 267));
  const warm = glow ?? tint;

  // ── Colours ──
  const sky = (dark ? [0, 0.06, 0.15, 0.28, 0.44] : [0, 0.06, 0.14, 0.24, 0.36]).map((t) =>
    mix(canvas, tint, t),
  );
  const wall = Array.from({ length: BLOCKS }, (_, k) =>
    dark
      ? mix(mix(canvas, tint, 0.36 - 0.13 * k), [0, 0, 0], 0.12 * k)
      : mix(mix(canvas, tint, 0.46 + 0.1 * k), ink, 0.08 + 0.14 * k),
  );
  const edge = wall.map((c) => mix(c, dark ? ink : canvas, dark ? 0.1 : 0.3));
  const pane = wall.map((c) => (dark ? mix(c, [0, 0, 0], 0.25) : mix(c, ink, 0.2)));
  const flash = wall.map((c) => mix(c, [255, 255, 255], 0.7));
  const lit = [0.45, 0.62, 0.8].map((t) => mix(canvas, warm, t));
  const cool = mix(canvas, mix(tint, ink, 0.4), 0.7);
  const beacon = mix(rose ?? warm, [255, 60, 60], 0.5);
  const mastColour = dark ? mix(canvas, ink, 0.25) : mix(wall[1] as Rgb, ink, 0.3);
  const sunCore = dark ? mix(ink, tint, 0.08) : mix(canvas, [255, 255, 255], 0.9);
  const sunGlow = dark ? mix(canvas, ink, 0.26) : mix(canvas, tint, 0.12);
  const star = dark ? mix(ink, tint, 0.2) : null;
  const cloud = dark ? null : mix(canvas, [255, 255, 255], 0.6);
  const street = dark ? mix(canvas, [0, 0, 0], 0.4) : mix(wall[2] as Rgb, ink, 0.25);

  // ── Shapes: for each rank, the roof line and which building stands at each column ──
  const roofs = Array.from({ length: BLOCKS }, () => new Float32Array(W).fill(H));
  const lefts = Array.from({ length: BLOCKS }, () => new Int32Array(W));
  const ids = Array.from({ length: BLOCKS }, () => new Int32Array(W));
  const masts = new Uint8Array(W * H);
  const ground = H - 3 * unit;
  for (let k = 0; k < BLOCKS; k++) {
    let x = -Math.round(rnd(k, 300) * 10 * unit);
    for (let i = 0; x < W; i++) {
      const wide = Math.round((9 + rnd(i, 301 + k) * 15) * unit * (0.8 + 0.25 * k));
      const tall = rnd(i, 311 + k);
      // A tower now and then in the far rank; the near rank stays low so the others show over it.
      const reach =
        k === 0
          ? 0.2 + 0.2 * tall + (rnd(i, 321) > 0.8 ? 0.1 : 0)
          : k === 1
            ? 0.13 + 0.15 * tall
            : 0.05 + 0.1 * tall;
      const top = Math.round(ground - H * reach);
      const crown = rnd(i, 331 + k) > 0.6 ? Math.round(wide * 0.2) : 0;
      for (let dx = 0; dx < wide; dx++) {
        const px = x + dx;
        if (px < 0 || px >= W) continue;
        const stepped = crown && (dx < crown || dx >= wide - crown) ? 4 * unit : 0;
        (roofs[k] as Float32Array)[px] = top + stepped;
        (lefts[k] as Int32Array)[px] = x;
        (ids[k] as Int32Array)[px] = i + 1;
      }
      if (k < 2 && rnd(i, 341 + k) > 0.7) {
        const mx = x + Math.floor(wide / 2);
        const rise = Math.round((6 + rnd(i, 351) * 9) * unit);
        for (let dy = 1; dy <= rise; dy++) {
          if (mx >= 0 && mx < W && top - dy >= 0) masts[(top - dy) * W + mx] = dy === rise ? 2 : 1;
        }
      }
      x += wide + (rnd(i, 361 + k) > 0.75 ? Math.round(3 * unit) : 0);
    }
  }
  const sunX = W * (dark ? 0.24 : 0.7);
  const sunY = H * (dark ? 0.52 : 0.68);
  const sunR = W * (dark ? 0.03 : 0.055);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = bayer(x, y);
      let c: Rgb | null = null;

      // The street, with a lamp every so often after dark.
      if (y >= ground) {
        c = street;
        if (dark && y === ground + unit && x % (16 * unit) < unit) c = lit[2] as Rgb;
      }

      // Buildings, nearest first: a lighter edge at the roof and one side, then rows of windows.
      for (let k = BLOCKS - 1; k >= 0 && !c; k--) {
        const top = at(roofs[k] as Float32Array, x);
        if (y < top) continue;
        const lx = x - at(lefts[k] as Int32Array, x);
        const ly = y - top;
        const id = at(ids[k] as Int32Array, x);
        const gx = (k === 0 ? 2 : 3) * unit;
        const gy = (k === 0 ? 3 : 4) * unit;
        const window =
          ly > unit && lx % gx >= gx - unit && ly % gy >= unit && ly % gy < gy - unit && lx > 0;
        if (window) {
          const cell = rnd(id * 131 + Math.floor(lx / gx) * 17 + Math.floor(ly / gy) * 29, 370 + k);
          if (dark) {
            const hazed = k === 0 ? 0 : k === 1 ? 1 : 2;
            c = cell < 0.34 ? (lit[hazed] as Rgb) : cell < 0.4 ? cool : (pane[k] as Rgb);
          } else c = cell > 0.9 ? (flash[k] as Rgb) : (pane[k] as Rgb);
        } else c = ly < 1 || lx === 0 ? (edge[k] as Rgb) : (wall[k] as Rgb);
      }

      // Masts and their beacons stand clear of the roofs.
      const mast = at(masts, y * W + x);
      if (!c && mast) c = mast === 2 && dark ? beacon : mastColour;

      // The sky: sun or moon, stars, two thin clouds by day.
      c ??= disc(x, y, b, sunX, sunY, sunR, sunCore, sunGlow);
      if (!c && star && y < H * 0.6 && rnd(x * 31 + y * 17, 2) > 0.996) c = star;
      if (!c && cloud) {
        for (const [cy, cx, len] of [
          [0.5, 0.3, 0.2],
          [0.57, 0.86, 0.16],
        ] as const) {
          const ex = (x / W - cx) / len;
          const ey = (y / H - cy) / 0.014;
          if (ex * ex + ey * ey < 1 - b * 0.35) c = cloud;
        }
      }
      c ??= band(sky, (y / (H * 0.86)) * (sky.length - 1), b);
      put(data, (y * W + x) * 4, c);
    }
  }
}

/** Where Open water's horizon sits, as a share of the window's height. Sightings share it. */
const OPEN_HORIZON = 0.62;
/** The ranks of swell between the horizon and you. */
const SWELLS = 5;

/**
 * Open water: nothing but sea. A high horizon, five ranks of swell that grow as they near, a bank
 * of cloud far off and one buoy riding the third swell. A high sun and its glitter in a light
 * theme; in a dark one a moon, stars, the buoy's lamp and the crests glowing in the theme's accent.
 */
export function paintOpenWater(img: ImageData, { canvas, ink, tint, rose, glow }: SceneTones) {
  const { width: W, height: H, data } = img;
  const dark = luminance(canvas) < 0.5;
  const unit = H / 267;
  const horizon = Math.round(H * OPEN_HORIZON);

  // ── Colours ──
  const sky = [0, 0.04, 0.1, 0.17, 0.25].map((t) => mix(canvas, tint, dark ? t * 0.7 : t));
  const far = dark
    ? [0.32, 0.3].map((t) => mix(mix(canvas, tint, t), ink, 0.05))
    : [0.34, 0.42].map((t) => mix(mix(canvas, tint, t), ink, 0.05));
  const swell = Array.from({ length: SWELLS }, (_, k) =>
    dark
      ? mix(mix(canvas, tint, 0.28 - 0.045 * k), ink, 0.06 - 0.009 * k)
      : mix(mix(canvas, tint, 0.48 + 0.08 * k), ink, 0.1 + 0.09 * k),
  );
  const lip = swell.map((c) => mix(c, dark ? ink : canvas, dark ? 0.16 : 0.34));
  const grain = swell.map((c) => mix(c, dark ? ink : canvas, dark ? 0.06 : 0.14));
  const foam = dark ? mix(canvas, ink, 0.45) : mix(canvas, [255, 255, 255], 0.6);
  const spark = dark ? mix(glow ?? tint, ink, 0.15) : null;
  const sunCore = dark ? mix(ink, tint, 0.08) : mix(canvas, tint, 0.06);
  const sunGlow = dark ? mix(canvas, ink, 0.26) : mix(canvas, tint, 0.2);
  const glint = dark ? mix(canvas, ink, 0.34) : mix(canvas, tint, 0.08);
  const star = dark ? mix(ink, tint, 0.2) : null;
  const cloud = dark ? mix(canvas, ink, 0.09) : mix(canvas, [255, 255, 255], 0.5);
  const cloudShade = dark ? mix(canvas, ink, 0.05) : mix(mix(canvas, tint, 0.14), ink, 0.04);
  const buoy = mix(rose ?? tint, ink, dark ? 0.1 : 0.2);
  const buoyDark = mix(canvas, ink, dark ? 0.12 : 0.75);
  const lamp = dark ? mix(ink, glow ?? tint, 0.3) : buoyDark;

  // ── Shapes ──
  const sunX = W * 0.3;
  const sunY = horizon - H * (dark ? 0.13 : 0.1);
  const sunR = W * (dark ? 0.03 : 0.042);
  // Each swell is a row of crests, sharper at the top than in the trough, and bigger as it nears.
  const crest = Array.from({ length: SWELLS }, () => new Float32Array(W));
  const tops = Array.from({ length: SWELLS }, (_, k) => {
    const base = horizon + (H - horizon) * (0.16 + 0.19 * k);
    const amp = H * (0.014 + 0.011 * k);
    const waves = 8.5 - 1.3 * k;
    return Float32Array.from({ length: W }, (_, x) => {
      const u = x / W;
      // The crests wander a little, so no two ranks line up.
      const wander = 2.4 * fbm(u * 2.3 + k * 3.1, 190 + k);
      const peak = (1 - Math.abs(Math.sin(u * waves * Math.PI + k * 1.9 + wander))) ** 1.5;
      const lift = peak * (0.45 + 0.75 * fbm(u * 3.1 + k * 4.7, 140 + k));
      (crest[k] as Float32Array)[x] = lift;
      return base - amp * (lift + 0.35 * fbm(u * 2.2 + k * 7.3, 150 + k));
    });
  });
  const bank = [
    [0.58, 0.035],
    [0.64, 0.06],
    [0.72, 0.045],
    [0.8, 0.075],
    [0.89, 0.05],
    [0.96, 0.065],
  ] as const;
  const buoyX = Math.round(W * 0.86);
  const buoyY = Math.round(at(tops[2] as Float32Array, buoyX)) + 1;
  const buoyW = Math.max(1, Math.round(2.4 * unit));
  const buoyH = Math.max(2, Math.round(5 * unit));
  const mast = Math.max(3, Math.round(8 * unit));

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const b = bayer(x, y);
      let c: Rgb | null = null;

      // The buoy: a float, a band round it, a mast and its lamp.
      const by = buoyY - y;
      const bx = Math.abs(x - buoyX);
      if (by >= 0 && by < buoyH && bx <= buoyW) c = by === Math.floor(buoyH / 2) ? buoyDark : buoy;
      else if (by >= buoyH && by < buoyH + mast && bx === 0) c = buoyDark;
      else if (by >= buoyH + mast && by <= buoyH + mast + 1 && bx <= (unit > 0.6 ? 1 : 0)) c = lamp;
      const afloat = c !== null;

      // The swell, nearest first.
      for (let k = SWELLS - 1; k >= 0 && !c; k--) {
        const depth = y - at(tops[k] as Float32Array, x);
        if (depth < 0) continue;
        const high = at(crest[k] as Float32Array, x);
        if (high > 0.62 && depth < 1 + (2 + k) * unit * (high - 0.62) * 2.6 && b > 0.2) c = foam;
        else if (depth < 1 + (b > 0.5 ? 1 : 0)) c = lip[k] as Rgb;
        else if (spark && depth < (5 + 2 * k) * unit && rnd(x * 17 + y * 29, 160 + k) > 0.975)
          c = spark;
        else if (fbm(x / (W * (0.03 + 0.012 * k)) + depth * 0.9, 170 + k) > 0.6 + b * 0.22)
          c = grain[k] as Rgb;
        else c = swell[k] as Rgb;
      }

      // Far water under the horizon: flat, dashed, with the glitter path.
      if (!c && y >= horizon) {
        const t = (y - horizon) / ((H - horizon) * 0.2);
        c = band(far, t, b);
        if (
          fbm(x / (W * 0.02) + (y - horizon) * 3.7, 180) > 0.6 + b * 0.15 &&
          (y - horizon) % 2 === 0
        )
          c = lip[0] as Rgb;
      }
      if (c && y >= horizon && c !== foam && c !== spark && !afloat) {
        const t = (y - horizon) / (H - horizon);
        const half = sunR * (0.6 + 2.2 * t);
        const off = Math.abs(x - sunX);
        if (off < half && y % 2 === 0 && rnd(x * 13 + y * 7, 4) > 0.62 + (off / half) * 0.38)
          c = glint;
      }

      // The sky: sun or moon, the cloud bank on the horizon, stars.
      if (!c) {
        for (const [cx, r] of bank) {
          const ex = (x / W - cx) / r;
          const ey = (horizon - y) / (r * W * 0.85);
          const d = ex * ex + ey * ey;
          if (d < 1 - b * 0.3) c = ey < 0.3 + b * 0.2 ? cloudShade : cloud;
        }
      }
      c ??= disc(x, y, b, sunX, sunY, sunR, sunCore, sunGlow);
      if (!c && star && y < horizon - 4 && rnd(x * 31 + y * 17, 2) > 0.994) c = star;
      c ??= band(sky, (y / (H * 0.8)) * (sky.length - 1), b);
      put(data, (y * W + x) * 4, c);
    }
  }
}

/** Something rare that passes through the sea of Open water. */
export type SightingKind =
  | "whale"
  | "dolphins"
  | "gulls"
  | "fishing_boat"
  | "shooting_star"
  | "aurora";

/** How long each sighting takes to pass, in ms. */
export const SIGHTING_MS: Record<SightingKind, number> = {
  whale: 7000,
  dolphins: 5200,
  gulls: 11000,
  fishing_boat: 16000,
  shooting_star: 1500,
  aurora: 12000,
};

/**
 * Paint a sighting over a finished sea (`paintOpenWater`'s output), `f` of the way through (0..1).
 * It only adds pixels, so the caller restores the still sea before each frame.
 */
export function paintSighting(
  img: ImageData,
  { canvas, ink, tint }: SceneTones,
  kind: SightingKind,
  f: number,
) {
  const { width: W, height: H, data } = img;
  const dark = luminance(canvas) < 0.5;
  const unit = H / 267;
  const horizon = Math.round(H * OPEN_HORIZON);
  const dot = (x: number, y: number, c: Rgb) => {
    const i = Math.round(x);
    const j = Math.round(y);
    if (i >= 0 && i < W && j >= 0 && j < H) put(data, (j * W + i) * 4, c);
  };
  const body = dark ? mix(canvas, ink, 0.32) : mix(mix(canvas, tint, 0.5), ink, 0.62);
  const spray = dark ? mix(canvas, ink, 0.6) : mix(canvas, [255, 255, 255], 0.5);
  const u = Math.max(1, unit);
  const arc = Math.sin(Math.PI * f);

  if (kind === "whale") {
    // A back rolls up out of the water and under again, blows once, and the flukes follow it down.
    const cx = W * (0.6 + 0.04 * f);
    const sea = horizon + H * 0.13;
    const half = 16 * u;
    const rise = Math.sin(Math.PI * Math.min(1, f / 0.7));
    for (let dx = -half; dx <= half; dx++) {
      const h = Math.round(6 * u * rise * (1 - (dx / half) ** 2));
      for (let dy = 0; dy < h; dy++) dot(cx + dx, sea - dy, body);
    }
    if (f > 0.25 && f < 0.5) {
      const up = (f - 0.25) / 0.25;
      for (let k = 0; k < 9 * u * up; k++) {
        const spread = (k / (9 * u)) * 3 * u;
        if (bayer(Math.round(cx + k), k) > 0.3) dot(cx - 7 * u - spread, sea - 6 * u - k, spray);
        if (bayer(Math.round(cx - k), k) > 0.3) dot(cx - 7 * u + spread, sea - 6 * u - k, spray);
      }
    }
    if (f > 0.62) {
      const lift = Math.sin((Math.PI * (f - 0.62)) / 0.38);
      const tx = cx + half + 3 * u;
      const reach = Math.round(9 * u * lift);
      for (let k = 0; k < reach; k++) {
        dot(tx, sea - k, body);
        dot(tx + 1, sea - k, body);
      }
      for (let k = 0; k <= 4 * u && reach > 3 * u; k++) {
        dot(tx - k, sea - reach - k * 0.5, body);
        dot(tx + 1 + k, sea - reach - k * 0.5, body);
      }
    }
    for (let dx = -half - 4 * u; dx <= half + 8 * u; dx++) {
      if (rise > 0.1 && rnd(Math.round(dx), 3) > 0.45) dot(cx + dx, sea + 1, spray);
    }
  } else if (kind === "dolphins") {
    // Three of them, one after another, each leaping the same low curve.
    const sea = horizon + H * 0.1;
    for (let n = 0; n < 3; n++) {
      const start = n * 0.16;
      const g = (f - start) / 0.55;
      if (g <= 0 || g >= 1) continue;
      const x = W * (0.5 + 0.2 * g) + n * 9 * u;
      const y = sea - 11 * u * Math.sin(Math.PI * g);
      const lean = Math.cos(Math.PI * g);
      for (let dx = -4 * u; dx <= 4 * u; dx++) {
        const thick = Math.round(1.6 * u * (1 - (dx / (4 * u)) ** 2));
        for (let dy = -thick; dy <= thick; dy++) dot(x + dx, y + dy - dx * lean * 0.45, body);
      }
      dot(x - u, y - 2.4 * u, body);
      if (g < 0.12 || g > 0.88) {
        for (let dx = -5 * u; dx <= 5 * u; dx++) {
          if (rnd(Math.round(dx), n + 6) > 0.4) dot(x + dx, sea + 1, spray);
        }
      }
    }
  } else if (kind === "gulls") {
    // A few gulls cross the sky, wings up then level.
    const ink2 = mix(canvas, ink, dark ? 0.5 : 0.55);
    for (let n = 0; n < 4; n++) {
      const x = W * (-0.08 + 1.16 * f) - n * 13 * u - (n % 2) * 5 * u;
      const y = H * (0.5 + 0.035 * (n % 3)) + Math.sin(f * 14 + n) * 2 * u;
      const up = Math.sin(f * 60 + n * 1.7) > 0;
      const span = Math.max(2, Math.round(2.4 * u));
      for (let k = 0; k <= span; k++) {
        const dy = up ? -k * 0.6 : k < span / 2 ? 0 : 0.5;
        dot(x - k, y + dy, ink2);
        dot(x + k, y + dy, ink2);
      }
    }
  } else if (kind === "fishing_boat") {
    // A small boat works its way along the horizon, a lamp at the masthead after dark.
    const x = W * (1.05 - 0.6 * f);
    const y = horizon + Math.round(2 * u);
    const hull = dark ? mix(canvas, ink, 0.2) : mix(mix(canvas, tint, 0.4), ink, 0.6);
    const cabin = mix(canvas, ink, dark ? 0.34 : 0.12);
    for (let dx = -5 * u; dx <= 5 * u; dx++) {
      dot(x + dx, y, hull);
      if (Math.abs(dx) < 4 * u) dot(x + dx, y + 1, hull);
    }
    for (let dx = -1 * u; dx <= 2 * u; dx++) {
      for (let dy = 1; dy <= 2 * u; dy++) dot(x + dx, y - dy, cabin);
    }
    for (let dy = 1; dy <= 7 * u; dy++) dot(x - 3 * u, y - dy, hull);
    if (dark) dot(x - 3 * u, y - 7 * u - 1, mix(ink, tint, 0.2));
  } else if (kind === "shooting_star") {
    const head = mix(ink, tint, dark ? 0.1 : 0.6);
    const x = W * (0.5 + 0.3 * f);
    const y = H * (0.44 + 0.12 * f);
    const tail = Math.round(18 * u);
    for (let k = 0; k < tail; k++) {
      const px = Math.round(x - k * 1.6);
      const py = Math.round(y - k * 0.64);
      if (k < 2 || (1 - k / tail) * arc > bayer(px, py)) dot(px, py, head);
    }
  } else {
    // Aurora: curtains of the theme's own tint, rising and fading over the dark sea.
    const glow = mix(canvas, tint, 0.55);
    const faint = mix(canvas, tint, 0.3);
    for (let x = 0; x < W; x++) {
      const sway = fbm((x / W) * 3 + f * 1.4, 113);
      const top = H * (0.42 + 0.07 * sway);
      const len = H * (0.1 + 0.08 * fbm((x / W) * 5 - f, 127));
      for (let y = Math.round(top); y < Math.min(horizon - 2, top + len); y++) {
        const fade = (1 - (y - top) / len) * arc * (0.35 + 0.65 * fbm((x / W) * 11, 131));
        const b = bayer(x, y);
        if (fade > b + 0.25) dot(x, y, glow);
        else if (fade > b * 0.7) dot(x, y, faint);
      }
    }
  }
}

/** Paints a scene at time `t` in ms. The ridgeline has a sun that moves; the pines take a season. */
type Painter = (img: ImageData, tones: SceneTones, t: number, options: SceneOptions) => void;

const PAINTERS: Record<SceneKind, Painter> = {
  ridgeline: (img, { canvas, ink, tint }, t, options) =>
    paintScene(img, scenePalette(canvas, ink, tint), t, options.sun ?? 1, options),
  pines: (img, tones, _t, options) => paintPines(img, tones, options.season),
  mesa: paintMesa,
  ocean: paintOcean,
  city: paintCity,
  open_water: paintOpenWater,
};

/** The tokens in effect on `el`, so a preview inside a themed element paints that theme. */
function readTones(el: Element): SceneTones | null {
  const style = getComputedStyle(el);
  const canvas = parseColor(style.getPropertyValue("--bg-canvas"));
  const ink = parseColor(style.getPropertyValue("--ink"));
  const tint =
    parseColor(style.getPropertyValue("--scene-tint")) ??
    parseColor(style.getPropertyValue("--home-accent"));
  const rose = parseColor(style.getPropertyValue("--speaker-6")) ?? undefined;
  const glow = parseColor(style.getPropertyValue("--home-accent")) ?? undefined;
  return canvas && ink && tint ? { canvas, ink, tint, rose, glow } : null;
}

/** What a living theme tells its scene. Everything is optional: a still theme passes none of it. */
export interface SceneLive extends SceneOptions {
  /**
   * A sighting to play once over the sea. A new `id` plays a new one; `onSightingEnd` is called
   * when it has passed.
   */
  sighting?: { kind: SightingKind; id: number } | null;
  onSightingEnd?: () => void;
}

export interface SceneArtProps {
  /** Which scene to paint. Only the ridgeline drifts; the others are always still. */
  scene?: SceneKind;
  /** Paint once and on resize or theme change, never on a timer. */
  still?: boolean;
  /** CSS pixels covered by each scene pixel. Small previews use 1. */
  pixel?: number;
  /** The ridgeline's sun: 0 on the ridges, 1 its usual height, up to 2 well above it. */
  sun?: number;
  /** What a living theme adds. */
  live?: SceneLive;
}

export function SceneArt({
  scene = "ridgeline",
  still = false,
  pixel = SCALE,
  sun = 1,
  live,
}: SceneArtProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const sunTarget = useRef(sun);
  const liveNow = useRef(live);
  const repaintNow = useRef<(() => void) | null>(null);
  const playSighting = useRef<((kind: SightingKind, done: () => void) => () => void) | null>(null);
  useEffect(() => {
    sunTarget.current = sun;
    repaintNow.current?.();
  }, [sun]);
  const { sun: liveSun, sunX, season, sky } = live ?? {};
  // biome-ignore lint/correctness/useExhaustiveDependencies: the parts that change the painting
  useEffect(() => {
    liveNow.current = live;
    repaintNow.current?.();
  }, [liveSun, sunX, season, sky]);
  const sightingId = live?.sighting?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new id is a new sighting
  useEffect(() => {
    const sighting = live?.sighting;
    if (!sighting || !playSighting.current) return;
    return playSighting.current(sighting.kind, () => live?.onSightingEnd?.());
  }, [sightingId, scene]);
  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const paint = PAINTERS[scene];
    const reduced =
      still || scene !== "ridgeline" || matchMedia("(prefers-reduced-motion: reduce)").matches;
    const t0 = performance.now();
    let tones = readTones(cv);
    let raf = 0;
    let last = 0;
    let img: ImageData | null = null;
    let sunNow = sunTarget.current;

    const size = () => {
      const w = Math.max(1, Math.round(cv.clientWidth / pixel));
      const h = Math.max(1, Math.round(cv.clientHeight / pixel));
      if (cv.width !== w || cv.height !== h || !img) {
        cv.width = w;
        cv.height = h;
        img = ctx.createImageData(w, h);
      }
    };
    const draw = (now: number) => {
      if (!tones || !img) return;
      sunNow = reduced ? sunTarget.current : sunNow + (sunTarget.current - sunNow) * SUN_EASE;
      const { sun: liveSun, sunX, season, sky } = liveNow.current ?? {};
      paint(img, tones, now - t0, { sun: liveSun ?? sunNow, sunX, season, sky });
      ctx.putImageData(img, 0, 0);
    };
    // A sighting plays over a copy of the still sea, restored before each frame and at the end.
    let sighting = 0;
    playSighting.current =
      scene === "open_water" && !matchMedia("(prefers-reduced-motion: reduce)").matches
        ? (kind, done) => {
            cancelAnimationFrame(sighting);
            const began = performance.now();
            let sea: Uint8ClampedArray | null = null;
            let lastFrame = 0;
            const step = (now: number) => {
              if (!tones || !img) return;
              if (!sea || sea.length !== img.data.length) {
                draw(now);
                sea = new Uint8ClampedArray(img.data);
              }
              const f = (now - began) / SIGHTING_MS[kind];
              if (f >= 1) {
                img.data.set(sea);
                ctx.putImageData(img, 0, 0);
                done();
                return;
              }
              sighting = requestAnimationFrame(step);
              if (now - lastFrame < FRAME_MS || document.hidden) return;
              lastFrame = now;
              img.data.set(sea);
              paintSighting(img, tones, kind, f);
              ctx.putImageData(img, 0, 0);
            };
            sighting = requestAnimationFrame(step);
            return () => cancelAnimationFrame(sighting);
          }
        : null;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (now - last < FRAME_MS) return;
      last = now;
      draw(now);
    };
    const repaint = () => {
      tones = readTones(cv);
      size();
      draw(performance.now());
    };

    repaint();
    // Still scenes repaint when the sun is moved; moving ones pick it up on the next frame.
    repaintNow.current = reduced ? () => draw(performance.now()) : null;
    if (!reduced) raf = requestAnimationFrame(frame);
    const resize = new ResizeObserver(repaint);
    resize.observe(cv);
    // The theme lives on <html> (`data-theme` and `data-look`), or follows the system when absent.
    const themeAttr = new MutationObserver(repaint);
    themeAttr.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-look"],
    });
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", repaint);
    const visibility = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden && !reduced) raf = requestAnimationFrame(frame);
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      repaintNow.current = null;
      playSighting.current = null;
      cancelAnimationFrame(raf);
      cancelAnimationFrame(sighting);
      resize.disconnect();
      themeAttr.disconnect();
      scheme.removeEventListener("change", repaint);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [scene, still, pixel]);
  return <canvas ref={ref} />;
}

/**
 * A scene theme's art behind the whole window: the still scene, washed towards the page by the
 * look's `scene-dim`, under a veil that keeps the top clear.
 */
export function SceneBackdrop({ scene, live }: { scene: SceneKind; live?: SceneLive }) {
  return (
    <div className="nt-scene" aria-hidden>
      <SceneArt scene={scene} still live={live} />
      <div className="nt-scene-dim" />
      <div className="nt-scene-veil" />
    </div>
  );
}
