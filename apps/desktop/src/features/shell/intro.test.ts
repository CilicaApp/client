import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_MS, useHoldIntro, useIntro, useLaunchIntro } from "./intro";

beforeEach(() => {
  vi.useFakeTimers();
  useIntro.setState({ phase: "hold", faceShown: false, loading: 0, due: false });
});
afterEach(() => vi.useRealTimers());

/** The shell driving the intro, with one page on screen that may still be loading. */
function launch(loading: boolean) {
  const shell = renderHook(() => useLaunchIntro());
  const page = renderHook(({ busy }) => useHoldIntro(busy), { initialProps: { busy: loading } });
  return { phase: () => useIntro.getState().phase, page, shell };
}

describe("the launch intro", () => {
  it("reveals once the face has been on screen for the hold", () => {
    const { phase } = launch(false);
    act(() => useIntro.getState().showFace());
    act(() => vi.advanceTimersByTime(HOLD_MS - 1));
    expect(phase()).toBe("hold");
    act(() => vi.advanceTimersByTime(1));
    expect(phase()).toBe("reveal");
  });

  it("keeps the controls back until a page that is still loading is ready", () => {
    const { phase, page } = launch(true);

    // The fallback passes while a tab's note is still loading
    act(() => vi.advanceTimersByTime(5000));
    expect(phase()).toBe("hold");

    // The note arrives: the controls come in with it
    page.rerender({ busy: false });
    expect(phase()).toBe("reveal");
  });

  it("reveals anyway when a page never finishes loading", () => {
    const { phase } = launch(true);
    act(() => vi.advanceTimersByTime(8000));
    expect(phase()).toBe("reveal");
  });
});
