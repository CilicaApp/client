import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIntro } from "@/features/shell/intro";
import { api } from "@/ipc/client";
import type { NoteSummary, TabSettings } from "@/ipc/types";
import { TooltipProvider } from "@/ui";
import * as M from "./model";
import { OpenTabs } from "./OpenTabs";
import { useTabs } from "./store";

/** Tabs on, with nothing else turned on. */
const TABS_ON: TabSettings = {
  enabled: true,
  preview: false,
  earlier: false,
  earlier_after_minutes: 60,
  forget_after_minutes: 1440,
  peek: false,
  share_with_cilica: false,
  desks: false,
};

beforeEach(() => {
  // The bar measures itself, which jsdom can't
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useIntro.setState({ phase: "hold", faceShown: false, loading: 0, due: false });
  // One note left open in a tab last time
  const { model } = M.open(M.emptyModel(), { noteId: "note-1" }, "work", {
    now: Date.now(),
    newId: "tab-1",
    preview: false,
    meeting: null,
  });
  useTabs.setState({ ...model, settings: TABS_ON });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the tab bar at launch", () => {
  it("holds the intro until its tabs can be named, and only then takes its space", async () => {
    // The notes the tabs are titled from are still on their way
    let arrive: (notes: NoteSummary[]) => void = () => {};
    vi.spyOn(api, "listNotes").mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <OpenTabs />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(useIntro.getState().loading).toBe(1);

    // They arrive: the intro may go on, but the bar stays out until it reveals the controls
    await act(async () => {
      arrive([{ id: "note-1", title: "Planning" } as NoteSummary]);
    });
    await waitFor(() => expect(useIntro.getState().loading).toBe(0));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    // The reveal: the bar arrives with its tab named
    act(() => useIntro.getState().reveal());
    expect(await screen.findByRole("tab", { name: /Planning/ })).toBeInTheDocument();
  });
});
