/**
 * The open note's Yjs document (see `noteDoc.ts`), wired to the app: saves go through the IPC
 * and update the query cache; blur, hiding or closing the window, quitting and leaving the note
 * save at once; a body that changed elsewhere (the cache refetched after an assistant edit, a
 * restore, an import) is pulled into the document.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { qk } from "@/app/queryKeys";
import { touchNote } from "@/features/tabs/store";
import { api, errorMessage } from "@/ipc/client";
import type { Note, NoteBodySaved, NoteSummary } from "@/ipc/types";
import { refsSignature } from "@/lib/links";
import { toast } from "@/lib/toast";
import { type NoteDocBackend, NoteDocSession } from "./noteDoc";

const backend: NoteDocBackend = {
  load: (noteId, stateVector) => api.getNoteDocUpdate(noteId, stateVector),
  save: (noteId, update) => api.applyNoteDocUpdate(noteId, update),
};

/**
 * The note's document session, once loaded (`null` until then, or when it could not load).
 * `body` is the note's body as the cache has it: when it changes to something this editor did
 * not save, the document catches up. `onRemoteChange` runs after a change from elsewhere lands.
 */
export function useNoteDoc(
  noteId: string,
  body: string,
  onRemoteChange: () => void,
): NoteDocSession | null {
  const queryClient = useQueryClient();
  const [session, setSession] = useState<NoteDocSession | null>(null);
  // The body last saved or pulled here: a cache update carrying it needs no pull.
  const known = useRef(body);
  const remote = useRef(onRemoteChange);
  remote.current = onRemoteChange;

  // Open the document; save and close it when leaving the note
  // biome-ignore lint/correctness/useExhaustiveDependencies: `body` seeds `known` once per note
  useEffect(() => {
    known.current = body;
    const next = new NoteDocSession(noteId, backend, {
      onSaved: (saved: NoteBodySaved) => {
        // The graph and backlinks only need a refetch when the links themselves changed.
        const linksChanged = refsSignature(known.current) !== refsSignature(saved.body_md);
        known.current = saved.body_md;
        // Written in: the note's tab stays when another note opens.
        touchNote(noteId);
        if (linksChanged) void queryClient.invalidateQueries({ queryKey: qk.links });
        queryClient.setQueryData<Note>(qk.note(noteId), (note) =>
          note ? { ...note, ...saved.summary, body_md: saved.body_md } : note,
        );
        queryClient.setQueryData<NoteSummary[]>(qk.notes, (list) =>
          list?.map((n) => (n.id === saved.summary.id ? saved.summary : n)),
        );
        void queryClient.invalidateQueries({ queryKey: qk.versions(noteId) });
      },
      onSaveError: (error) =>
        toast.error("Your last edit was not saved", {
          description: `${errorMessage(error)} Cilica will try again with your next change.`,
        }),
      onRemoteChange: () => remote.current(),
    });
    let live = true;
    next.open().then(
      () => live && setSession(next),
      (error) =>
        live &&
        toast.error("This note could not be opened", {
          description: `${errorMessage(error)} Open it again, or restore an earlier version from History.`,
        }),
    );
    return () => {
      live = false;
      setSession(null);
      void next.flush().finally(() => next.destroy());
    };
  }, [noteId, queryClient]);

  // The body changed elsewhere: catch up
  useEffect(() => {
    if (!session || body === known.current) return;
    known.current = body;
    session.pull().catch((error) =>
      toast.error("This note changed elsewhere and could not be updated here", {
        description: `${errorMessage(error)} Open the note again to see the latest.`,
      }),
    );
  }, [session, body]);

  // The shell announces a quit and waits a moment: save now
  useBackendEvent("will_quit", () => void session?.flush());

  // Leaving the window saves
  useEffect(() => {
    if (!session) return;
    const save = () => void session.flush();
    const onVisibility = () => document.visibilityState === "hidden" && save();
    window.addEventListener("beforeunload", save);
    window.addEventListener("pagehide", save);
    window.addEventListener("blur", save);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", save);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("blur", save);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session]);

  return session;
}
