/**
 * Sharing's queries and changes: the share dialog's state for a note (`qk.sharing`), what others
 * shared with this person (`qk.sharedWithMe`), and every change the dialog makes. Each change
 * returns the dialog's new state, which replaces the cached one; `sharing_changed` refetches
 * both (app/backendEvents.ts).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { qk } from "@/app/queryKeys";
import { navigate, useRouter } from "@/app/router";
import { api, errorMessage } from "@/ipc/client";
import type { LinkAccess, NoteSharing, ShareRole } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { toast } from "@/lib/toast";
import { LINK_OFF_LINE } from "./model";

/** The note's sharing, for the dialog and for presence and read-only. */
export function useNoteSharing(noteId: string | null) {
  return useQuery({
    queryKey: qk.sharing(noteId ?? ""),
    queryFn: () => api.sharingGet(noteId as string),
    enabled: Boolean(noteId),
    // Not shared, signed out, or the server can't be asked: the note behaves as your own
    retry: false,
    staleTime: 30_000,
  });
}

export function useSharedWithMe() {
  return useQuery({
    queryKey: qk.sharedWithMe,
    queryFn: () => api.sharingSharedWithMe(),
    retry: false,
    staleTime: 30_000,
  });
}

/** Ids of the notes others shared with this person that have arrived here. */
export function useSharedNoteIds(): ReadonlySet<string> {
  const { data } = useSharedWithMe();
  return useMemo(
    () => new Set((data ?? []).flatMap((n) => (n.note_id ? [n.note_id] : []))),
    [data],
  );
}

type Change =
  | { kind: "add"; email: string; role: ShareRole }
  | { kind: "role"; userId: string; role: ShareRole }
  | { kind: "remove"; userId: string }
  | { kind: "cancelInvite"; inviteId: string }
  | { kind: "link"; access: LinkAccess }
  | { kind: "transfer"; userId: string }
  | { kind: "trust"; userId: string };

function send(noteId: string, change: Change): Promise<NoteSharing> {
  switch (change.kind) {
    case "add":
      return api.sharingAddPerson(noteId, change.email.trim(), change.role);
    case "role":
      return api.sharingSetRole(noteId, change.userId, change.role);
    case "remove":
      return api.sharingRemovePerson(noteId, change.userId);
    case "cancelInvite":
      return api.sharingCancelInvite(noteId, change.inviteId);
    case "link":
      return api.sharingSetLink(noteId, change.access);
    case "transfer":
      return api.sharingTransfer(noteId, change.userId);
    case "trust":
      return api.sharingTrustNewKeys(noteId, change.userId);
  }
}

/** Every change the share dialog makes to one note. Errors are toasts unless the caller handles them. */
export function useShareChanges(noteId: string) {
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (c: Change) => send(noteId, c),
    onSuccess: (sharing) => {
      queryClient.setQueryData(qk.sharing(noteId), sharing);
      void queryClient.invalidateQueries({ queryKey: qk.sharedWithMe });
    },
  });

  /** Run a change; `onError` takes the message when the caller shows it in place. */
  const run = (c: Change, handlers: { onDone?: () => void; onError?: (m: string) => void } = {}) =>
    change.mutate(c, {
      onSuccess: () => handlers.onDone?.(),
      onError: (error) => {
        const message = errorMessage(error);
        if (handlers.onError) handlers.onError(message);
        else toast.error(failure(c), { description: message });
      },
    });

  return {
    pending: change.isPending,
    pendingKind: change.isPending ? change.variables?.kind : undefined,
    add: (email: string, role: ShareRole, handlers?: Parameters<typeof run>[1]) =>
      run({ kind: "add", email, role }, handlers),
    setRole: (userId: string, role: ShareRole) => run({ kind: "role", userId, role }),
    remove: (userId: string, name: string) =>
      run({ kind: "remove", userId }, { onDone: () => toast(`Removed ${name}`) }),
    cancelInvite: (inviteId: string, email: string) =>
      run(
        { kind: "cancelInvite", inviteId },
        { onDone: () => toast(`Cancelled the invite to ${email}`) },
      ),
    setLink: (access: LinkAccess, was: LinkAccess) =>
      run(
        { kind: "link", access },
        {
          onDone: () => {
            if (access === "off" && was !== "off") {
              toast("Turned off the link", { description: LINK_OFF_LINE });
            }
          },
        },
      ),
    transfer: (userId: string, name: string) =>
      run(
        { kind: "transfer", userId },
        { onDone: () => toast.success(`${name} is now the owner`) },
      ),
    trust: (userId: string, name: string) =>
      run(
        { kind: "trust", userId },
        { onDone: () => toast.success(`Confirmed ${name}'s new keys`) },
      ),
  };
}

function failure(c: Change): string {
  switch (c.kind) {
    case "add":
      return "That person was not added";
    case "role":
      return "Their access did not change";
    case "remove":
      return "That person was not removed";
    case "cancelInvite":
      return "The invite was not cancelled";
    case "link":
      return "The link did not change";
    case "transfer":
      return "Ownership did not change";
    case "trust":
      return "Their new keys were not confirmed";
  }
}

/** Stop sharing (the owner) or leave (everyone else). Leaving takes the note off this computer. */
export function useEndSharing(noteId: string, title: string) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: qk.sharing(noteId) });
    void queryClient.invalidateQueries({ queryKey: qk.sharedWithMe });
  };
  const stop = useMutation({
    mutationFn: () => api.sharingStop(noteId),
    onSuccess: () => {
      refresh();
      toast(`Stopped sharing ${displayTitle(title)}`, {
        description: "It's only yours again, and it's removed from everyone else's devices.",
      });
    },
    onError: (error) => toast.error("Sharing did not stop", { description: errorMessage(error) }),
  });
  const leave = useMutation({
    mutationFn: () => api.sharingLeave(noteId),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: qk.notes });
      const view = useRouter.getState().view;
      if (view.name === "note" && view.noteId === noteId) navigate({ name: "home" });
      toast(`Left ${displayTitle(title)}`);
    },
    onError: (error) =>
      toast.error("You're still in this note", { description: errorMessage(error) }),
  });
  return { stop, leave };
}
