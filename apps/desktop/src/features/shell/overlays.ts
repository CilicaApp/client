import { create } from "zustand";

/** The tab switcher (⌃Tab) and the list of every tab (⌘⇧A) are overlays too. */
export type Overlay = "palette" | "cheatsheet" | "switcher" | "tablist";

interface OverlayState {
  open: Overlay | null;
  show: (overlay: Overlay) => void;
  toggle: (overlay: Overlay) => void;
  close: () => void;
}

/** Which full-window overlay is showing. Only one at a time. */
export const useOverlays = create<OverlayState>()((set, get) => ({
  open: null,
  show: (open) => set({ open }),
  toggle: (overlay) => set({ open: get().open === overlay ? null : overlay }),
  close: () => set({ open: null }),
}));
