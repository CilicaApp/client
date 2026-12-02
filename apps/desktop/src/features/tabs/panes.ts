/** Two tabs shown side by side: which notes the canvas splits between, and which side is focused. */
import { useRouter } from "@/app/router";
import * as M from "./model";
import { useTabs } from "./store";

export interface PaneSide {
  tabId: string;
  noteId: string;
  panel?: M.Panel;
  /** The side you last clicked: it answers the keyboard and the router shows it. */
  active: boolean;
}

/** The pair on screen, or null when the canvas shows one view. */
export function useBesidePair(): { left: PaneSide; right: PaneSide } | null {
  const on = useTabs((s) => Boolean(s.settings?.enabled));
  const desk = useTabs((s) => M.deskOf(s));
  const view = useRouter((s) => s.view);
  if (!on || !desk.beside || view.name !== "note") return null;
  const { left, right } = desk.beside;
  if (desk.selected !== left && desk.selected !== right) return null;
  const side = (id: string): PaneSide | null => {
    const tab = desk.tabs.find((t) => t.id === id);
    const place = tab ? M.placeOf(tab) : null;
    return place
      ? { tabId: id, noteId: place.noteId, panel: place.panel, active: id === desk.selected }
      : null;
  };
  const a = side(left);
  const b = side(right);
  // The router must be showing the focused side (not a note opened some other way).
  const focused = a?.active ? a : b;
  if (!a || !b || focused?.noteId !== view.noteId) return null;
  return { left: a, right: b };
}
