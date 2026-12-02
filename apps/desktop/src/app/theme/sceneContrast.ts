/**
 * How a look's scene sits behind the page, worked out from tokens.json and the painters alone:
 * how far the art stands out from the page, and how readable secondary text stays over it once
 * `scene-dim` and the veil have washed it. Used by the tests that hold every theme to the rule in
 * the design system's Themes section.
 */
import {
  paintCity,
  paintMesa,
  paintOcean,
  paintOpenWater,
  paintPines,
  paintScene,
  parseColor,
  type SceneKind,
  type SceneOptions,
  type SceneTones,
  scenePalette,
} from "@/ui/SceneArt";
import tokens from "../../../../../docs/design-system/tokens.json";

type Rgb = [number, number, number];
type Scheme = "light" | "dark";

const base = (name: string, scheme: Scheme): string => {
  const token = tokens.color.tokens.find((t) => t.name === name);
  return (token?.value as Record<Scheme, string> | undefined)?.[scheme] ?? "#000000";
};

/** A token as a look has it: its own value, or its base's. */
export function lookToken(lookId: string, name: string): string {
  const look = tokens.color.looks.find((l) => l.id === lookId);
  if (!look) throw new Error(`no look ${lookId}`);
  const own = (look.tokens as Record<string, string | undefined>)[name];
  return own ?? base(name, look.base as Scheme);
}

const rgb = (lookId: string, name: string) => parseColor(lookToken(lookId, name)) as Rgb;

const luminance = (c: Rgb) => {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast ratio. */
export function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const paint = (scene: SceneKind, img: ImageData, tones: SceneTones, options: SceneOptions) => {
  if (scene === "ridgeline") {
    const palette = scenePalette(tones.canvas, tones.ink, tones.tint);
    return paintScene(img, palette, 0, options.sun ?? 1, options);
  }
  if (scene === "pines") return paintPines(img, tones, options.season);
  if (scene === "mesa") return paintMesa(img, tones);
  if (scene === "ocean") return paintOcean(img, tones);
  if (scene === "city") return paintCity(img, tones);
  return paintOpenWater(img, tones);
};

export interface SceneReading {
  /** How far the art stands out from the page where it shows most (90th percentile, lower 40%). */
  stands: number;
  /** The strongest the art gets anywhere, as a contrast with the page. */
  strongest: number;
  /** `ink-2` and `ink-3` over the art, at the worst 1% of pixels (single specks are let off). */
  ink2: number;
  ink3: number;
}

/** Paint `scene` under `lookId` and read it as the window shows it: dimmed, under the veil. */
export function readScene(
  lookId: string,
  scene: SceneKind,
  options: SceneOptions = {},
): SceneReading {
  const [W, H] = [320, 200];
  const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) } as ImageData;
  const canvas = rgb(lookId, "bg-canvas");
  const tones: SceneTones = {
    canvas,
    ink: rgb(lookId, "ink"),
    tint: rgb(lookId, "scene-tint"),
    rose: rgb(lookId, "speaker-6"),
    glow: rgb(lookId, "home-accent"),
  };
  paint(scene, img, tones, options);
  const dim = Number(lookToken(lookId, "scene-dim"));
  const [ink2, ink3] = [rgb(lookId, "ink-2"), rgb(lookId, "ink-3")];
  const stands: number[] = [];
  const over2: number[] = [];
  const over3: number[] = [];
  let strongest = 1;
  for (let y = Math.floor(H * 0.4); y < H; y++) {
    const fy = y / H;
    // The veil: the plain page down to 40%, clear from 82%.
    const veil = fy > 0.82 ? 0 : 1 - (fy - 0.4) / 0.42;
    const wash = 1 - (1 - dim) * (1 - veil);
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const shown = [0, 1, 2].map(
        (i) => (img.data[o + i] ?? 0) + ((canvas[i] ?? 0) - (img.data[o + i] ?? 0)) * wash,
      ) as Rgb;
      const from = contrast(shown, canvas);
      if (fy > 0.6) stands.push(from);
      strongest = Math.max(strongest, from);
      over2.push(contrast(ink2, shown));
      over3.push(contrast(ink3, shown));
    }
  }
  const at = (values: number[], f: number) =>
    values.sort((a, b) => a - b)[Math.floor(values.length * f)] ?? 0;
  return { stands: at(stands, 0.9), strongest, ink2: at(over2, 0.01), ink3: at(over3, 0.01) };
}

/** Every look with each scene it is ever worn over, and what that scene is told. */
export const WORN: readonly { look: string; scene: SceneKind; options?: SceneOptions }[] = [
  ...["ridgeline_dawn", "ridgeline_night", "tide", "tide_night", "dusk_light", "dusk"].flatMap(
    (look) => [0, 1, 2].map((sun) => ({ look, scene: "ridgeline" as const, options: { sun } })),
  ),
  ...["ridgeline_dawn", "ridgeline_night"].map((look) => ({
    look,
    scene: "ridgeline" as const,
    options: {
      sky: {
        stars: Array.from({ length: 60 }, (_, i) => ({
          x: (i * 0.137) % 1,
          y: (i * 0.291) % 1,
          bright: i % 9 === 0,
        })),
        lines: [
          [0, 1],
          [1, 2],
        ] as [number, number][],
      },
    },
  })),
  ...(["spring", "summer"] as const).flatMap((season) =>
    ["pines", "pines_night"].map((look) => ({
      look,
      scene: "pines" as const,
      options: { season },
    })),
  ),
  ...["mesa", "mesa_night"].map((look) => ({
    look,
    scene: "pines" as const,
    options: { season: "autumn" as const },
  })),
  ...["tide", "tide_night"].map((look) => ({
    look,
    scene: "pines" as const,
    options: { season: "winter" as const },
  })),
  { look: "mesa", scene: "mesa" },
  { look: "mesa_night", scene: "mesa" },
  { look: "ocean", scene: "ocean" },
  { look: "ocean_night", scene: "ocean" },
  { look: "city", scene: "city" },
  { look: "city_night", scene: "city" },
  { look: "open_water", scene: "open_water" },
  { look: "open_water_night", scene: "open_water" },
];
