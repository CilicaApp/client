import { describe, expect, it } from "vitest";
import {
  paintCity,
  paintMesa,
  paintOcean,
  paintOpenWater,
  paintPines,
  paintScene,
  paintSighting,
  type SceneTones,
  SIGHTING_MS,
  type SightingKind,
  scenePalette,
  skyMask,
} from "@/ui/SceneArt";
import tokens from "../../../../../docs/design-system/tokens.json";
import {
  dayPhase,
  isSouthern,
  resolveTheme,
  seasonOf,
  shelfThemes,
  skyArc,
  THEMES,
  themeChoice,
  themeOption,
} from "./themes";

const looks = tokens.color.looks;
const noon = { now: new Date(2026, 5, 15, 12) };

describe("themes", () => {
  it("falls back to Plain for a theme it does not know", () => {
    expect(themeOption(undefined).value).toBe("plain");
    expect(themeOption("nonsense").value).toBe("plain");
  });

  it("reads a theme stored under an old name with the light or dark it meant", () => {
    const read = (theme: string, scheme?: "auto" | "light" | "dark") => {
      const choice = themeChoice({ theme, scheme } as Parameters<typeof themeChoice>[0]);
      return [choice.theme.value, choice.scheme];
    };
    expect(read("dark")).toEqual(["plain", "dark"]);
    expect(read("system")).toEqual(["plain", "auto"]);
    expect(read("ridgeline_night")).toEqual(["ridgeline", "dark"]);
    expect(read("ocean_night")).toEqual(["ocean", "dark"]);
    expect(read("tide")).toEqual(["ocean", "light"]);
    expect(read("mesa", "dark")).toEqual(["mesa", "dark"]);
    expect(themeChoice(undefined).scheme).toBe("auto");
  });

  it("keeps the shelves balanced: Plain and six landscapes still, four living", () => {
    expect(shelfThemes("still")).toHaveLength(7);
    expect(shelfThemes("living")).toHaveLength(4);
    expect(THEMES).toHaveLength(11);
  });

  it("gives every still theme a light and a dark look that exist, on the right base and scene", () => {
    for (const theme of shelfThemes("still")) {
      if (theme.value === "plain") {
        expect(theme.looks).toBeUndefined();
        continue;
      }
      for (const scheme of ["light", "dark"] as const) {
        const look = looks.find((l) => l.id === theme.looks?.[scheme]);
        expect(look?.base, `${theme.value} ${scheme}`).toBe(scheme);
        expect(look?.scene).toBe(theme.scene);
      }
    }
  });

  it("obeys Light and Dark for every theme", () => {
    for (const theme of THEMES) {
      for (const scheme of ["light", "dark"] as const) {
        for (const hour of [3, 12, 19]) {
          const resolved = resolveTheme(theme, scheme, { now: new Date(2026, 0, 15, hour) });
          expect(resolved.scheme, `${theme.value} ${scheme} at ${hour}`).toBe(scheme);
          if (theme.value === "plain") expect(resolved.look).toBeUndefined();
          else expect(looks.find((l) => l.id === resolved.look)?.base).toBe(scheme);
        }
      }
    }
  });

  it("follows the computer on Auto, and leaves Plain to the system itself", () => {
    const pines = themeOption("pines");
    expect(resolveTheme(pines, "auto", { ...noon, systemDark: true }).look).toBe("pines_night");
    expect(resolveTheme(pines, "auto", { ...noon, systemDark: false }).look).toBe("pines");
    expect(resolveTheme(themeOption("plain"), "auto", noon).scheme).toBeNull();
    // Night sky is dark unless it is told to be light.
    const sky = themeOption("night_sky");
    expect(resolveTheme(sky, "auto", noon).look).toBe("ridgeline_night");
    expect(resolveTheme(sky, "light", noon).look).toBe("ridgeline_dawn");
  });
});

describe("scene painters", () => {
  const tones: SceneTones = { canvas: [244, 247, 241], ink: [27, 36, 28], tint: [95, 154, 107] };
  const blank = (width: number, height: number) =>
    ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData;

  it.each([
    ["pines", paintPines],
    ["mesa", paintMesa],
    ["ocean", paintOcean],
    ["city", paintCity],
    ["open water", paintOpenWater],
  ] as const)("%s fills every pixel and leaves the top row the page colour", (_, paint) => {
    const img = blank(120, 75);
    paint(img, tones);
    for (let o = 3; o < img.data.length; o += 4) expect(img.data[o]).toBe(255);
    expect([...img.data.slice(0, 3)]).toEqual(tones.canvas);
  });

  it.each([
    ["pines", paintPines],
    ["mesa", paintMesa],
    ["ocean", paintOcean],
    ["city", paintCity],
    ["open water", paintOpenWater],
  ] as const)("%s by night under a dark theme: a sky lit only by its stars", (_, paint) => {
    const night: SceneTones = { canvas: [14, 24, 32], ink: [227, 237, 242], tint: [60, 143, 196] };
    const [W, H] = [240, 150];
    const img = blank(W, H);
    paint(img, night);
    for (let o = 3; o < img.data.length; o += 4) expect(img.data[o]).toBe(255);
    // The upper sky stays dark but for a scatter of stars.
    let stars = 0;
    for (let o = 0; o < W * Math.floor(H * 0.4) * 4; o += 4) {
      if ((img.data[o] ?? 0) + (img.data[o + 1] ?? 0) > 200) stars++;
    }
    expect(stars).toBeGreaterThan(0);
    expect(stars).toBeLessThan(W * H * 0.4 * 0.02);
  });

  it("lights the city's windows only after dark", () => {
    const warm = [239, 181, 81] as [number, number, number];
    const day: SceneTones = { canvas: [245, 246, 249], ink: [23, 26, 38], tint: [111, 124, 196] };
    const night: SceneTones = { canvas: [16, 17, 26], ink: [233, 233, 241], tint: [85, 96, 180] };
    const count = (tones: SceneTones) => {
      const img = blank(240, 150);
      paintCity(img, { ...tones, glow: warm });
      // A lit window is far warmer than anything else on the page: much more red than blue.
      // Counted in the left of the picture, clear of the low sun on the right.
      let lit = 0;
      for (let y = 0; y < 150; y++) {
        for (let x = 0; x < 96; x++) {
          const o = (y * 240 + x) * 4;
          if ((img.data[o] ?? 0) - (img.data[o + 2] ?? 0) > 90) lit++;
        }
      }
      return lit;
    };
    expect(count(night)).toBeGreaterThan(40);
    expect(count(day)).toBe(0);
  });

  it("paints open water and the coast as different seas", () => {
    const day: SceneTones = { canvas: [238, 243, 247], ink: [14, 28, 44], tint: [31, 90, 156] };
    const [coast, open] = [blank(240, 150), blank(240, 150)];
    paintOcean(coast, day);
    paintOpenWater(open, day);
    let differs = 0;
    for (let o = 0; o < coast.data.length; o += 4) {
      if (coast.data[o] !== open.data[o] || coast.data[o + 2] !== open.data[o + 2]) differs++;
    }
    expect(differs).toBeGreaterThan(240 * 150 * 0.25);
  });
});

describe("living scenes", () => {
  const light: SceneTones = { canvas: [244, 247, 241], ink: [27, 36, 28], tint: [95, 154, 107] };
  const night: SceneTones = { canvas: [14, 24, 32], ink: [227, 237, 242], tint: [60, 143, 196] };
  const blank = (width: number, height: number) =>
    ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData;
  const differs = (a: ImageData, b: ImageData) => {
    let n = 0;
    for (let o = 0; o < a.data.length; o += 4) {
      if (a.data[o] !== b.data[o] || a.data[o + 1] !== b.data[o + 1]) n++;
    }
    return n;
  };

  it("leaves summer as the forest always was, and changes it in the other seasons", () => {
    const plain = blank(160, 100);
    paintPines(plain, light);
    const summer = blank(160, 100);
    paintPines(summer, light, "summer");
    expect(differs(plain, summer)).toBe(0);
    for (const season of ["spring", "autumn", "winter"] as const) {
      const img = blank(160, 100);
      paintPines(img, light, season);
      expect(differs(plain, img)).toBeGreaterThan(10);
      for (let o = 3; o < img.data.length; o += 4) expect(img.data[o]).toBe(255);
    }
  });

  it("draws a sky of notes: lines under stars, bright stars as a cross", () => {
    const mask = skyMask(
      {
        stars: [
          { x: 0.2, y: 0.2, bright: false },
          { x: 0.8, y: 0.6, bright: true },
        ],
        lines: [[0, 1]],
      },
      200,
      120,
    );
    const count = (v: number) => mask.reduce((n, cell) => n + (cell === v ? 1 : 0), 0);
    expect(count(2)).toBe(1);
    expect(count(3)).toBe(5);
    expect(count(1)).toBeGreaterThan(20);
    // Nothing is drawn in the top of the window, which the veil keeps for the page.
    expect(mask.slice(0, 200 * 40).some((cell) => cell !== 0)).toBe(false);
  });

  it("draws the sky of notes in ink on a light page", () => {
    const palette = scenePalette(light.canvas, light.ink, light.tint);
    const img = blank(200, 120);
    paintScene(img, palette, 0, 1, {
      sky: { stars: [{ x: 0.5, y: 0.5, bright: false }], lines: [] },
    });
    const empty = blank(200, 120);
    paintScene(empty, palette, 0, 1, { sky: { stars: [], lines: [] } });
    expect(differs(img, empty)).toBe(1);
  });

  it("paints a star for a note instead of the moon and clouds", () => {
    const palette = scenePalette(night.canvas, night.ink, night.tint);
    const img = blank(200, 120);
    paintScene(img, palette, 0, 1, {
      sky: { stars: [{ x: 0.5, y: 0.5, bright: true }], lines: [] },
    });
    const empty = blank(200, 120);
    paintScene(empty, palette, 0, 1, { sky: { stars: [], lines: [] } });
    expect(differs(img, empty)).toBe(5);
  });

  it("paints every sighting over the sea part of the way through, and nothing once it is past", () => {
    for (const kind of Object.keys(SIGHTING_MS) as SightingKind[]) {
      const tones = kind === "shooting_star" || kind === "aurora" ? night : light;
      const sea = blank(240, 150);
      paintOpenWater(sea, tones);
      const during = blank(240, 150);
      during.data.set(sea.data);
      paintSighting(during, tones, kind, 0.4);
      expect(differs(sea, during)).toBeGreaterThan(0);
      for (let o = 3; o < during.data.length; o += 4) expect(during.data[o]).toBe(255);
      // The top of the window stays the page.
      expect([...during.data.slice(0, 240 * 4 * 30)]).toEqual([...sea.data.slice(0, 240 * 4 * 30)]);
    }
  });
});

describe("living themes", () => {
  const at = (hour: number, minute = 0, month = 5) => new Date(2026, month, 15, hour, minute);
  const ids = new Set(tokens.color.looks.map((look) => look.id));

  it("takes All day through dawn, Tide, Dusk and night by the clock", () => {
    const allDay = themeOption("all_day");
    const wears = (hour: number, minute = 0) =>
      resolveTheme(allDay, "auto", { now: at(hour, minute) }).look;
    expect(wears(5, 29)).toBe("ridgeline_night");
    expect(wears(5, 30)).toBe("ridgeline_dawn");
    expect(wears(12)).toBe("tide");
    expect(wears(17, 30)).toBe("dusk");
    expect(wears(20, 30)).toBe("ridgeline_night");
    expect(resolveTheme(allDay, "auto", { now: at(12) }).scheme).toBe("light");
    expect(resolveTheme(allDay, "auto", { now: at(19) }).scheme).toBe("dark");
    expect(dayPhase(0)).toBe("night");
  });

  it("keeps All day turning with the clock when it is held light or dark", () => {
    const allDay = themeOption("all_day");
    expect(resolveTheme(allDay, "dark", { now: at(12) }).look).toBe("tide_night");
    expect(resolveTheme(allDay, "light", { now: at(19) }).look).toBe("dusk_light");
    expect(resolveTheme(allDay, "light", { now: at(19) }).sky).toBeDefined();
  });

  it("only ever wears a look that exists, with the base that look is built on", () => {
    for (const theme of shelfThemes("living")) {
      for (const setting of ["auto", "light", "dark"] as const) {
        for (let month = 0; month < 12; month++) {
          for (let hour = 0; hour < 24; hour++) {
            const resolved = resolveTheme(theme, setting, {
              now: at(hour, 0, month),
              timeZone: "Australia/Brisbane",
              systemDark: hour % 2 === 0,
            });
            expect(ids.has(resolved.look ?? "")).toBe(true);
            const look = tokens.color.looks.find((l) => l.id === resolved.look);
            expect(resolved.scheme).toBe(look?.base);
            expect(resolved.scene).toBe(theme.scene);
          }
        }
      }
    }
  });

  it("puts the sun on the ridges at dawn and nightfall and highest in between", () => {
    expect(skyArc(5.5).height).toBeCloseTo(0);
    expect(skyArc(13).height).toBeCloseTo(2);
    expect(skyArc(13).x).toBeCloseTo(0.5);
    expect(skyArc(1).height).toBeCloseTo(1.6);
    expect(skyArc(20.5).x).toBeCloseTo(0.18);
  });

  it("turns the seasons round south of the equator", () => {
    expect(seasonOf(11, false)).toBe("winter");
    expect(seasonOf(11, true)).toBe("summer");
    expect(seasonOf(3, false)).toBe("spring");
    expect(seasonOf(3, true)).toBe("autumn");
    expect(isSouthern("Australia/Brisbane")).toBe(true);
    expect(isSouthern("Europe/Ljubljana")).toBe(false);
    const fourSeasons = themeOption("four_seasons");
    const wears = (month: number, timeZone: string, systemDark = false) =>
      resolveTheme(fourSeasons, "auto", { now: at(12, 0, month), timeZone, systemDark });
    expect(wears(0, "Europe/Ljubljana").look).toBe("tide");
    expect(wears(0, "Europe/Ljubljana", true).look).toBe("tide_night");
    expect(wears(0, "Australia/Brisbane").season).toBe("summer");
    expect(wears(9, "Europe/Ljubljana").look).toBe("mesa");
  });

  it("gives Open water its own sea, by day until half past six and by night after", () => {
    const sea = themeOption("open_water");
    expect(sea.scene).toBe("open_water");
    expect(resolveTheme(sea, "auto", { now: at(9) }).look).toBe("open_water");
    expect(resolveTheme(sea, "auto", { now: at(18, 30) }).look).toBe("open_water_night");
    expect(resolveTheme(sea, "auto", { now: at(3) }).scheme).toBe("dark");
    // Held light, it is day at sea all night, so only the day's sightings come.
    expect(resolveTheme(sea, "light", { now: at(3) }).seaDay).toBe(true);
  });
});
