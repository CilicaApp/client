/**
 * The theme in Settings as it comes out right now. A living theme is looked at again each minute,
 * so All day and Open water turn with the clock while the window stays open, and a theme on Auto
 * turns when the computer goes light or dark.
 */
import { useEffect, useMemo, useState } from "react";
import { useSettings } from "@/features/settings/hooks";
import type { ColorScheme } from "@/ipc/types";
import {
  type ResolvedTheme,
  resolveTheme,
  type ThemeMoment,
  type ThemeOption,
  themeChoice,
} from "./themes";

const MINUTE = 60_000;

const timeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
};

/** The current minute, kept up to date only while `ticking`. */
function useMinute(ticking: boolean): number {
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / MINUTE));
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setMinute(Math.floor(Date.now() / MINUTE));
    tick();
    const timer = setInterval(tick, MINUTE / 2);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [ticking]);
  return minute;
}

const DARK = "(prefers-color-scheme: dark)";

/** Whether the computer is set to dark. */
function useSystemDark(): boolean {
  const [dark, setDark] = useState(() => matchMedia(DARK).matches);
  useEffect(() => {
    const query = matchMedia(DARK);
    const change = () => setDark(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return dark;
}

/** This minute, this time zone and the computer's light or dark, for `resolveTheme`. */
export function useThemeMoment(ticking = true): ThemeMoment {
  const minute = useMinute(ticking);
  const systemDark = useSystemDark();
  return useMemo(
    () => ({ now: new Date(minute * MINUTE), timeZone: timeZone(), systemDark }),
    [minute, systemDark],
  );
}

export function useResolvedTheme(): {
  theme: ThemeOption;
  scheme: ColorScheme;
  resolved: ResolvedTheme;
} {
  const { data: settings } = useSettings();
  const { theme, scheme } = themeChoice(settings?.appearance);
  const moment = useThemeMoment(theme.shelf === "living");
  const resolved = useMemo(() => resolveTheme(theme, scheme, moment), [theme, scheme, moment]);
  return { theme, scheme, resolved };
}
