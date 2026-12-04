import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/app/queryKeys";
import { api } from "@/ipc/client";
import type { SyncStatus } from "@/ipc/types";
import { useKnownNotes } from "./hooks";

afterEach(() => vi.restoreAllMocks());

/** Sync on a round, as it is for the whole of a new device's first one. */
const SYNCING: SyncStatus = { type: "syncing", done: null };

describe("useKnownNotes", () => {
  it("keeps an empty list loading until sync first settles, then never again", async () => {
    // A new device: nothing stored yet, sync on its first round
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(qk.sync, SYNCING);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useKnownNotes(), { wrapper });
    // Queries tell their hooks on the next tick, so each change is waited for
    const setSync = async (status: SyncStatus) => {
      await act(async () => {
        queryClient.setQueryData(qk.sync, status);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    // The list came back empty, but the notes may still be on their way
    await waitFor(() => expect(result.current.notes).toEqual([]));
    expect(result.current.isLoading).toBe(true);

    // Sync settled with nothing to bring: the account really has no notes
    await setSync({ type: "synced" });
    expect(result.current.isLoading).toBe(false);

    // A later round doesn't take that back
    await setSync(SYNCING);
    expect(result.current.isLoading).toBe(false);
  });
});
