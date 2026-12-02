/**
 * The themes Settings › Appearance offers, and what each comes to. A theme is a palette and a
 * pixel scene; light or dark is a separate setting (`appearance.scheme`) that every theme answers.
 * A still theme has a light and a dark "look": a base plus the tokens it changes (`color.looks` in
 * docs/design-system/tokens.json). A living theme has no tokens of its own: it wears one of the
 * looks and changes with something (the clock, the month, your notes, chance). `resolveTheme`
 * works out the base, look and scene for a theme, a scheme and a moment.
 */
import type { AppearanceSettings, ColorScheme, ThemeMode } from "@/ipc/types";
import type { SceneKind, Season } from "@/ui";

export type ThemeShelf = "still" | "living";
export type Scheme = "light" | "dark";

export interface ThemeOption {
  value: ThemeMode;
  label: string;
  shelf: ThemeShelf;
  /** The art behind the window, if any. */
  scene: SceneKind | null;
  /** A still theme's looks. Plain has none: it is the two bases as they are. */
  looks?: Record<Scheme, string>;
  /** A living theme: what it follows, in a few words under its card. */
  follows?: string;
}

export const THEMES: readonly ThemeOption[] = [
  { value: "plain", label: "Plain", shelf: "still", scene: null },
  {
    value: "ridgeline",
    label: "Ridgeline",
    shelf: "still",
    scene: "ridgeline",
    looks: { light: "ridgeline_dawn", dark: "ridgeline_night" },
  },
  {
    value: "dusk",
    label: "Dusk",
    shelf: "still",
    scene: "ridgeline",
    looks: { light: "dusk_light", dark: "dusk" },
  },
  {
    value: "pines",
    label: "Pines",
    shelf: "still",
    scene: "pines",
    looks: { light: "pines", dark: "pines_night" },
  },
  {
    value: "mesa",
    label: "Mesa",
    shelf: "still",
    scene: "mesa",
    looks: { light: "mesa", dark: "mesa_night" },
  },
  {
    value: "ocean",
    label: "Ocean",
    shelf: "still",
    scene: "ocean",
    looks: { light: "ocean", dark: "ocean_night" },
  },
  {
    value: "city",
    label: "City",
    shelf: "still",
    scene: "city",
    looks: { light: "city", dark: "city_night" },
  },
  {
    value: "all_day",
    label: "All day",
    shelf: "living",
    scene: "ridgeline",
    follows: "Follows the clock",
  },
  {
    value: "four_seasons",
    label: "Four seasons",
    shelf: "living",
    scene: "pines",
    follows: "Follows the month",
  },
  {
    value: "night_sky",
    label: "Night sky",
    shelf: "living",
    scene: "ridgeline",
    follows: "A star for every note",
  },
  {
    value: "open_water",
    label: "Open water",
    shelf: "living",
    scene: "open_water",
    follows: "Rare sightings",
  },
];

const PLAIN = THEMES[0] as ThemeOption;

/**
 * Names a theme was stored under before light and dark became a setting of their own, with the
 * scheme each one meant. The app reads these in Rust; the web editor may still be handed one.
 */
const OLD_NAMES: Record<string, [ThemeMode, ColorScheme]> = {
  system: ["plain", "auto"],
  light: ["plain", "light"],
  dark: ["plain", "dark"],
  ridgeline_dawn: ["ridgeline", "light"],
  ridgeline_night: ["ridgeline", "dark"],
  ocean_night: ["ocean", "dark"],
  // Tide went when Ocean covered the same ground.
  tide: ["ocean", "light"],
};

export function themeOption(value: string | undefined): ThemeOption {
  const name = OLD_NAMES[value ?? ""]?.[0] ?? value;
  return THEMES.find((theme) => theme.value === name) ?? PLAIN;
}

/** The theme and the light-or-dark setting in these appearance settings. */
export function themeChoice(
  appearance: Partial<Pick<AppearanceSettings, "theme" | "scheme">> | undefined,
): { theme: ThemeOption; scheme: ColorScheme } {
  const old = OLD_NAMES[appearance?.theme ?? ""];
  return {
    theme: themeOption(appearance?.theme),
    scheme: appearance?.scheme ?? old?.[1] ?? "auto",
  };
}

/** The themes on a shelf. */
export function shelfThemes(shelf: ThemeShelf): ThemeOption[] {
  return THEMES.filter((theme) => theme.shelf === shelf);
}

// ───────── Living themes ─────────

/** The four stretches of All day, each wearing one of the ridgeline looks. */
export type DayPhase = "dawn" | "day" | "dusk" | "night";

/** Where a day turns, in hours: dawn from 5:30, day from 10, dusk from 17:30, night from 20:30. */
const DAWN = 5.5;
const DAY = 10;
const DUSK = 17.5;
const NIGHT = 20.5;

export function dayPhase(hour: number): DayPhase {
  if (hour >= DAWN && hour < DAY) return "dawn";
  if (hour >= DAY && hour < DUSK) return "day";
  if (hour >= DUSK && hour < NIGHT) return "dusk";
  return "night";
}

/** Left to itself, All day is light from dawn until dusk and dark after. */
const PHASE_SCHEME: Record<DayPhase, Scheme> = {
  dawn: "light",
  day: "light",
  dusk: "dark",
  night: "dark",
};

/** What each stretch of the day wears, in light and in dark. */
const PHASE_LOOK: Record<Scheme, Record<DayPhase, string>> = {
  light: { dawn: "ridgeline_dawn", day: "tide", dusk: "dusk_light", night: "tide" },
  dark: { dawn: "ridgeline_night", day: "tide_night", dusk: "dusk", night: "ridgeline_night" },
};

/**
 * Where the sun (by day) or the moon (by night) stands at `hour`: `x` across the sky from 0 to 1
 * and `height` from 0 on the ridges to 2 at its highest, the scale `SceneArt` takes.
 */
export function skyArc(hour: number): { x: number; height: number } {
  const up = hour >= DAWN && hour < NIGHT;
  const f = up ? (hour - DAWN) / (NIGHT - DAWN) : ((hour - NIGHT + 24) % 24) / (24 - NIGHT + DAWN);
  return { x: 0.18 + 0.64 * f, height: (up ? 2 : 1.6) * Math.sin(Math.PI * f) };
}

const NORTHERN: readonly Season[] = [
  "winter",
  "winter",
  "spring",
  "spring",
  "spring",
  "summer",
  "summer",
  "summer",
  "autumn",
  "autumn",
  "autumn",
  "winter",
];
const OPPOSITE: Record<Season, Season> = {
  spring: "autumn",
  summer: "winter",
  autumn: "spring",
  winter: "summer",
};

/** The season in `month` (0 for January), turned round south of the equator. */
export function seasonOf(month: number, south: boolean): Season {
  const season = NORTHERN[month] ?? "summer";
  return south ? OPPOSITE[season] : season;
}

/** Time zones south of the equator, by IANA name or its start. Seasons are turned round there. */
const SOUTHERN_ZONES = [
  "Australia/",
  "Antarctica/",
  "Pacific/Auckland",
  "Pacific/Chatham",
  "Pacific/Fiji",
  "Pacific/Tongatapu",
  "Pacific/Apia",
  "Pacific/Noumea",
  "Pacific/Port_Moresby",
  "America/Argentina/",
  "America/Sao_Paulo",
  "America/Santiago",
  "America/Punta_Arenas",
  "America/Montevideo",
  "America/Asuncion",
  "America/La_Paz",
  "America/Lima",
  "Africa/Johannesburg",
  "Africa/Maputo",
  "Africa/Harare",
  "Africa/Windhoek",
  "Africa/Gaborone",
  "Africa/Lusaka",
  "Africa/Maseru",
  "Africa/Mbabane",
  "Indian/Mauritius",
  "Indian/Reunion",
  "Indian/Antananarivo",
];

export function isSouthern(timeZone: string): boolean {
  return SOUTHERN_ZONES.some((zone) => timeZone.startsWith(zone));
}

/** The look each season of Four seasons wears: Pines' greens, Mesa's rust, Tide's cool greys. */
const SEASON_LOOK: Record<Scheme, Record<Season, string>> = {
  light: { spring: "pines", summer: "pines", autumn: "mesa", winter: "tide" },
  dark: {
    spring: "pines_night",
    summer: "pines_night",
    autumn: "mesa_night",
    winter: "tide_night",
  },
};

/** Open water is the sea by day from 6 until 18:30, and by night otherwise. */
export function isSeaDay(hour: number): boolean {
  return hour >= 6 && hour < 18.5;
}

/** What a theme comes to right now: what goes on `<html>` and what the scene is told. */
export interface ResolvedTheme {
  /** `data-theme`. `null` follows the system (Plain on Auto). */
  scheme: Scheme | null;
  /** `data-look`. */
  look: string | undefined;
  scene: SceneKind | null;
  /** All day's stretch of the day and where its sun or moon stands. */
  phase?: DayPhase;
  sky?: { x: number; height: number };
  /** Four seasons' season. */
  season?: Season;
  /** Open water: whether it is day at sea. */
  seaDay?: boolean;
}

/** What a moment is like, for the themes that ask. */
export interface ThemeMoment {
  /** Local time. */
  now: Date;
  /** IANA time zone, for which half of the world the seasons are in. */
  timeZone?: string;
  /** Whether the computer is set to dark. */
  systemDark?: boolean;
}

/**
 * A theme under a light-or-dark setting at a moment. Light and Dark are always obeyed. Auto
 * follows the computer, except that All day and Open water follow the clock and Night sky is dark.
 */
export function resolveTheme(
  theme: ThemeOption,
  setting: ColorScheme,
  { now, timeZone = "", systemDark = false }: ThemeMoment,
): ResolvedTheme {
  const hour = now.getHours() + now.getMinutes() / 60;
  const pick = (auto: Scheme): Scheme => (setting === "auto" ? auto : setting);
  const system: Scheme = systemDark ? "dark" : "light";
  const scene = theme.scene;
  switch (theme.value) {
    case "all_day": {
      const phase = dayPhase(hour);
      const scheme = pick(PHASE_SCHEME[phase]);
      return { scheme, look: PHASE_LOOK[scheme][phase], scene, phase, sky: skyArc(hour) };
    }
    case "four_seasons": {
      const season = seasonOf(now.getMonth(), isSouthern(timeZone));
      const scheme = pick(system);
      return { scheme, look: SEASON_LOOK[scheme][season], scene, season };
    }
    case "night_sky": {
      const scheme = pick("dark");
      return { scheme, look: scheme === "dark" ? "ridgeline_night" : "ridgeline_dawn", scene };
    }
    case "open_water": {
      const scheme = pick(isSeaDay(hour) ? "light" : "dark");
      return {
        scheme,
        look: scheme === "light" ? "open_water" : "open_water_night",
        scene,
        seaDay: scheme === "light",
      };
    }
    default: {
      if (!theme.looks)
        return { scheme: setting === "auto" ? null : setting, look: undefined, scene };
      const scheme = pick(system);
      return { scheme, look: theme.looks[scheme], scene };
    }
  }
}
