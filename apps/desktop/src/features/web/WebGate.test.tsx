import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/app/queryKeys";
import { api } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { READY, signedIn } from "../services/fixtures";
import { WebGate } from "./WebGate";

// The drawings paint on a canvas, which jsdom doesn't have
vi.mock("@/ui/PixelArt", async (original) => ({
  ...(await original<typeof import("@/ui/PixelArt")>()),
  PixelArt: () => null,
}));

afterEach(() => vi.restoreAllMocks());

/** The web editor unlocked, with its notes open behind the gate. */
function openNotes() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.account, signedIn([]));
  queryClient.setQueryData(qk.encryption, READY);
  render(
    <QueryClientProvider client={queryClient}>
      <WebGate>
        <p>Your notes</p>
      </WebGate>
    </QueryClientProvider>,
  );
  const set = (status: EncryptionStatus) =>
    act(() => {
      queryClient.setQueryData(qk.encryption, status);
    });
  return { set, user: userEvent.setup() };
}

describe("the web editor once its notes are open", () => {
  it("asks over the notes to unlock again when the keys moved on without this browser", async () => {
    const { set, user } = openNotes();
    expect(screen.getByText("Your notes")).toBeInTheDocument();
    set({
      type: "needs_unlock",
      has_recovery_key: true,
      has_passkey: false,
      has_password: false,
      problem: "Your account moved to new keys and none were left for this browser.",
    });

    // The notes stay; the dialog says what happened and can't be waved away
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Unlock this browser again");
    expect(dialog).toHaveTextContent("none were left for this browser");
    expect(screen.getByText("Your notes")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Unlocked again: the dialog goes, the notes were never closed
    set(READY);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Your notes")).toBeInTheDocument();
  });

  it("checks again in the page when the keys don't check out", async () => {
    const { set, user } = openNotes();
    const refresh = vi.spyOn(api, "encryptionRefresh").mockResolvedValue(READY);
    set({ type: "keys_changed", server_name: "Cilica Cloud" });
    await user.click(await screen.findByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Your notes")).toBeInTheDocument();
  });

  it("asks to sign in again when the session ended", async () => {
    const { set } = openNotes();
    set({ type: "off" });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This browser was signed out");
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });
});

describe("the web editor while it opens", () => {
  it("says it's opening only once the check takes a noticeable moment", () => {
    vi.useFakeTimers();
    try {
      // The check never finishes here, as on a slow connection
      vi.spyOn(api, "encryptionStatus").mockReturnValue(new Promise(() => {}));
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={queryClient}>
          <WebGate>
            <p>Your notes</p>
          </WebGate>
        </QueryClientProvider>,
      );

      // A quick check, such as after signing in, finishes before anything shows
      act(() => vi.advanceTimersByTime(399));
      expect(screen.queryByText("Opening your notes")).not.toBeInTheDocument();

      // A slow one says what's happening
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByText("Opening your notes")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
