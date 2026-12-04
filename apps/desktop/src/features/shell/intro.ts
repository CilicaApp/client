/**
 * The launch intro. The window opens on the empty page alone (`hold`); once its face has been on
 * screen for HOLD_MS, the band and floating controls come in (`reveal`), then the intro
 * steps aside (`done`). It runs once per launch.
 *
 * The controls never come in ahead of the page they belong to: while the page on screen is still
 * loading (home's face, a tab's note), it holds the reveal back (`useHoldIntro`), up to CEILING_MS.
 */
import { useEffect } from "react";
import { create } from "zustand";

export type IntroPhase = "hold" | "reveal" | "done";

/** How long the empty page stands alone once its face is showing. */
export const HOLD_MS = 1500;
/** How long into the reveal the band and the tab bar come in (ui.css waits the same). */
export const CONTROLS_DELAY_MS = 120;
/** Reveal anyway if the page never reports its face (another view), once nothing is loading. */
const FALLBACK_MS = 3000;
/** Reveal even while a page is still loading, so the controls never stay hidden for long. */
const CEILING_MS = 8000;
/** Long enough for the staggered fades to finish at launch speed. */
const REVEAL_MS = 1400;
/**
 * The opening plays a little slower than everyday motion: springs started during the intro run
 * this much longer (the CSS side stretches `--spring-gentle-dur` to match in ui.css).
 */
export const LAUNCH_SLOWDOWN = 1.4;

interface IntroState {
  phase: IntroPhase;
  /** The empty page's face (or the welcome) is on screen. */
  faceShown: boolean;
  /** Pages on screen that are still loading; the reveal waits for them. */
  loading: number;
  /** A reveal came while a page was loading: it happens once none is. */
  due: boolean;
  showFace: () => void;
  /** Starts the reveal now, or once no page is loading. */
  reveal: () => void;
  /** Starts the reveal even while a page is loading. */
  forceReveal: () => void;
  settle: () => void;
}

export const useIntro = create<IntroState>()((set, get) => ({
  phase: "hold",
  faceShown: false,
  loading: 0,
  due: false,
  showFace: () => {
    if (!get().faceShown) set({ faceShown: true });
  },
  reveal: () => {
    const { phase, loading } = get();
    if (phase !== "hold") return;
    if (loading > 0) set({ due: true });
    else set({ phase: "reveal" });
  },
  forceReveal: () => {
    if (get().phase === "hold") set({ phase: "reveal" });
  },
  settle: () => set({ phase: "done" }),
}));

/** True while the empty page is holding the window alone. */
export function useIntroHolding(): boolean {
  return useIntro((s) => s.phase === "hold");
}

/**
 * Holds the reveal back while `loading` is true, so the band and controls don't come in ahead of
 * the page. Does nothing once the intro has moved on.
 */
export function useHoldIntro(loading: boolean): void {
  useEffect(() => {
    if (!loading || useIntro.getState().phase !== "hold") return;
    useIntro.setState((s) => ({ loading: s.loading + 1 }));
    return () => {
      useIntro.setState((s) => ({ loading: s.loading - 1 }));
      // A reveal that waited on this page happens now
      const { loading: left, due, reveal } = useIntro.getState();
      if (left === 0 && due) reveal();
    };
  }, [loading]);
}

/** Drives the phases; mount once, in the shell. */
export function useLaunchIntro(): IntroPhase {
  const phase = useIntro((s) => s.phase);
  const faceShown = useIntro((s) => s.faceShown);

  // A fallback for views that never report a face, and a ceiling, so the chrome never stays hidden.
  useEffect(() => {
    const fallback = setTimeout(useIntro.getState().reveal, FALLBACK_MS);
    const ceiling = setTimeout(useIntro.getState().forceReveal, CEILING_MS);
    return () => {
      clearTimeout(fallback);
      clearTimeout(ceiling);
    };
  }, []);

  // The hold starts when the face appears, so the whole 1.5s is spent reading it.
  useEffect(() => {
    if (!faceShown) return;
    const t = setTimeout(useIntro.getState().reveal, HOLD_MS);
    return () => clearTimeout(t);
  }, [faceShown]);

  useEffect(() => {
    if (phase !== "reveal") return;
    const t = setTimeout(useIntro.getState().settle, REVEAL_MS);
    return () => clearTimeout(t);
  }, [phase]);

  return phase;
}
