/**
 * What a living theme tells its scene right now (`SceneLive`): All day's sun or moon, Four seasons'
 * season, Night sky's stars from the notes and their links, and Open water's sighting.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { qk } from "@/app/queryKeys";
import type { ResolvedTheme, ThemeOption } from "@/app/theme/themes";
import { useResolvedTheme } from "@/app/theme/useResolvedTheme";
import { useNotes } from "@/features/notes/hooks";
import { api } from "@/ipc/client";
import { type SceneKind, type SceneLive, SIGHTING_MS, type SightingKind } from "@/ui";
import { comesNow, LOOK_EVERY_MS, pickSighting, useSightings } from "./sightings";
import { buildSky } from "./sky";

/** The sky of notes, built only while a theme that shows it is in use. */
function useNoteSky(enabled: boolean) {
  const { data: notes } = useNotes();
  const { data: graph } = useQuery({
    queryKey: qk.linkGraph(null, 1),
    queryFn: () => api.getLinkGraph(null, 1),
    enabled,
    staleTime: 0,
  });
  // The day, so yesterday's bright stars settle when the date turns.
  const day = new Date().toDateString();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `day` rebuilds the sky at midnight
  return useMemo(() => {
    if (!enabled || !notes) return undefined;
    const links: [string, string][] = [];
    for (const edge of graph?.edges ?? []) {
      if (edge.kind !== "link" && edge.kind !== "embed") continue;
      const from = graph?.nodes[edge.source]?.note_id;
      const to = graph?.nodes[edge.target]?.note_id;
      if (from && to) links.push([from, to]);
    }
    return buildSky(
      notes.filter((note) => !note.deleted_at),
      links,
      new Date(),
    );
  }, [enabled, notes, graph, day]);
}

/** What the scene of `theme` is told, without sightings: enough for a preview card. */
export function useSceneLive(theme: ThemeOption, resolved: ResolvedTheme): SceneLive | undefined {
  const sky = useNoteSky(theme.value === "night_sky");
  return useMemo(() => {
    if (theme.value === "all_day" && resolved.sky) {
      // A light page shows a sun and a dark one a moon, whatever the hour: after dark under Light
      // the sun keeps the moon's place.
      return { sun: resolved.sky.height, sunX: resolved.sky.x };
    }
    if (theme.value === "four_seasons") return { season: resolved.season };
    if (theme.value === "night_sky") return sky ? { sky } : undefined;
    return undefined;
  }, [theme.value, resolved.sky, resolved.season, sky]);
}

/** Looks at the sea now and then while Open water is up, and lets something pass when it is time. */
function useSightingWatch(active: boolean, day: boolean) {
  useEffect(() => {
    if (!active) return;
    const since = Date.now();
    const look = () => {
      if (document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const { seen, appear } = useSightings.getState();
      const seenAny = Object.keys(seen).length > 0;
      if (comesNow(Math.random(), seenAny, Date.now() - since)) {
        appear(pickSighting(day, Math.random()));
      }
    };
    const timer = setInterval(look, seenAnyYet() ? LOOK_EVERY_MS : 60_000);
    return () => clearInterval(timer);
  }, [active, day]);

  // While developing, `__cilicaSighting("whale")` in the console sends one through.
  useEffect(() => {
    if (!active || !import.meta.env.DEV) return;
    const hook = window as unknown as { __cilicaSighting?: (kind: SightingKind) => void };
    hook.__cilicaSighting = (kind) => useSightings.getState().appear(kind);
    return () => {
      hook.__cilicaSighting = undefined;
    };
  }, [active]);
}

const seenAnyYet = () => Object.keys(useSightings.getState().seen).length > 0;

/** The window's scene and what it is told, for the theme in Settings. */
export function useLiveScene(): { scene: SceneKind | null; live: SceneLive | undefined } {
  const { theme, resolved } = useResolvedTheme();
  const base = useSceneLive(theme, resolved);
  const sea = theme.value === "open_water";
  useSightingWatch(sea, resolved.seaDay ?? true);
  const current = useSightings((s) => s.current);
  const passed = useSightings((s) => s.passed);
  // A sighting that could not play (another theme, a scene that went away) makes room for the next.
  useEffect(() => {
    if (!current) return;
    const { missed } = useSightings.getState();
    if (!sea) return missed(current.id);
    const timer = setTimeout(() => missed(current.id), SIGHTING_MS[current.kind] + 4000);
    return () => clearTimeout(timer);
  }, [current, sea]);
  const live = useMemo<SceneLive | undefined>(
    () => (sea ? { sighting: current, onSightingEnd: passed } : base),
    [sea, current, passed, base],
  );
  return { scene: resolved.scene, live };
}
