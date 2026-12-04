/**
 * Sync on screen: the status for the sidebar mark (kept fresh by `sync_changed`, see
 * app/backendEvents.ts), the overview for Settings, Sync now, Back up recordings, and telling the
 * engine which notes are open so their changes arrive live.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { qk } from "@/app/queryKeys";
import { api, errorMessage } from "@/ipc/client";
import { toast } from "@/lib/toast";

/** Where sync stands. No network. */
export function useSyncStatus() {
  return useQuery({ queryKey: qk.sync, queryFn: () => api.syncStatus(), staleTime: Infinity });
}

/** Latched by `useSyncSettledOnce`: once sync has settled, later rounds never take it back. */
let settledOnce = false;

/**
 * Whether sync has settled (synced, offline, a problem or off) at least once since the app
 * started. False only while its first round runs: on a new device, until then the local store
 * can be empty however many notes the account has. A status being fetched again doesn't count:
 * unlocking refetches it, and until then the cached one still says off.
 */
export function useSyncSettledOnce(): boolean {
  const { data, isFetching } = useSyncStatus();
  if (data && !isFetching && data.type !== "syncing") settledOnce = true;
  return settledOnce;
}

/** Sync in full, for Settings. */
export function useSyncOverview() {
  return useQuery({
    queryKey: qk.syncOverview,
    queryFn: () => api.syncOverview(),
    staleTime: 30_000,
  });
}

/** Sync now instead of at the next look. */
export function useSyncNow() {
  return useMutation({
    mutationFn: () => api.syncNow(),
    onError: (error) =>
      toast.error("Cilica couldn't start syncing", { description: errorMessage(error) }),
  });
}

/** Turns Back up recordings on or off for this computer. */
export function useBackUpRecordings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => api.syncSetBackUpRecordings(on),
    onSuccess: (overview) => queryClient.setQueryData(qk.syncOverview, overview),
    onError: (error) =>
      toast.error("The setting didn't change", { description: errorMessage(error) }),
  });
}

/** Tells sync which notes are open in the editor, so their changes from other devices arrive live. */
export function useFollowNotes(noteIds: readonly string[]) {
  const key = noteIds.join(",");
  useEffect(() => {
    const ids = key ? key.split(",") : [];
    void api.syncFollowNotes(ids).catch(() => undefined);
  }, [key]);
}
