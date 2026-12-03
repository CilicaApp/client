/**
 * Note summaries for previews (gists): Settings › AI › Summarise existing notes, kept fresh by
 * the backend's `gist_progress` events, and the call that lets Cilica summarise a note you just
 * left. The backend decides whether a note gets one (see `crates/agent/src/gists.rs`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { qk } from "@/app/queryKeys";
import { api, errorMessage } from "@/ipc/client";
import type { GistStatus } from "@/ipc/types";
import { toast } from "@/lib/toast";

/** How many notes have no summary yet, and how summarising them is going. */
export function useGistStatus(enabled = true) {
  const client = useQueryClient();
  useBackendEvent("gist_progress", (event) => {
    client.setQueryData<GistStatus>(qk.gistStatus, event.status);
  });
  return useQuery({ queryKey: qk.gistStatus, queryFn: () => api.getGistStatus(), enabled });
}

export function useGistActions() {
  const client = useQueryClient();
  const start = useMutation({
    mutationFn: () => api.startGistBackfill(),
    onSuccess: (status) => client.setQueryData(qk.gistStatus, status),
    onError: (error) =>
      toast.error("Cilica could not start summarising", { description: errorMessage(error) }),
  });
  const stop = useMutation({ mutationFn: () => api.cancelGistBackfill() });
  return { start, stop };
}

/**
 * Tell the backend when the editor leaves a note (switching notes, closing the pane), with the
 * note's `updated_at` from when it opened, so a note you only read is never sent.
 */
export function useNoteLeft(noteId: string, updatedAt: string) {
  const openedAt = useRef(updatedAt);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `updatedAt` is read once, at open
  useEffect(() => {
    openedAt.current = updatedAt;
    return () => {
      void api.noteLeft(noteId, openedAt.current).catch(() => {
        // A preview summary is a nicety: nothing to tell anyone if it can't be asked for.
      });
    };
  }, [noteId]);
}
