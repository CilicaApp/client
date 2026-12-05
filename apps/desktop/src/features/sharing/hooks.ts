/**
 * Sharing's queries and changes: the share panel's state for a note (`qk.sharing`), what others
 * shared with this person (`qk.sharedWithMe`), and every change the panel makes. Each change
 * returns the panel's new state, which replaces the cached one; `sharing_changed` refetches
 * both (app/backendEvents.ts).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { qk } from "@/app/queryKeys";
import { navigate, useRouter } from "@/app/router";
import { api, errorMessage } from "@/ipc/client";
import type { ChangedOwnerKeys, LinkAccess, NoAccount, NoteSharing, ShareRole } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { toast } from "@/lib/toast";
import { LINK_OFF_LINE, searchQuery } from "./model";

/** The note's sharing, for the panel and for presence and read-only. */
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

/**
 * People in this person's organisations matching what's typed, a moment after typing stops.
 * Nothing is asked while it's too short or adding people isn't possible.
 */
export function usePeopleSearch(input: string, enabled: boolean) {
  const [query, setQuery] = useState<string | null>(null);
  useEffect(() => {
    const next = searchQuery(input);
    const timer = setTimeout(() => setQuery(next), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [input]);
  const current = searchQuery(input);
  const result = useQuery({
    queryKey: qk.peopleSearch(query ?? ""),
    queryFn: () => api.sharingSearchPeople(query as string),
    enabled: enabled && query !== null,
    retry: false,
    staleTime: 60_000,
  });
  // What's typed now, not what the last search was for: deleting letters hides stale suggestions
  return enabled && current !== null && current === query ? (result.data ?? []) : [];
}

/** How long typing pauses before the search goes out. */
const SEARCH_DELAY_MS = 180;

type Change =
  | { kind: "add"; email: string; role: ShareRole; invite: boolean }
  | { kind: "role"; userId: string; role: ShareRole }
  | { kind: "remove"; userId: string }
  | { kind: "cancelInvite"; inviteId: string }
  | { kind: "link"; access: LinkAccess }
  | { kind: "transfer"; userId: string }
  | { kind: "trust"; userId: string; safetyCode: string };

/** What a change did: the panel's new state, and for an add, whether nobody had that email. */
export interface ChangeResult {
  sharing: NoteSharing;
  noAccount: NoAccount | null;
}

async function send(noteId: string, change: Change): Promise<ChangeResult> {
  if (change.kind === "add") {
    const added = await api.sharingAddPerson(
      noteId,
      change.email.trim(),
      change.role,
      change.invite,
    );
    return { sharing: added.sharing, noAccount: added.no_account };
  }
  return { sharing: await sendChange(noteId, change), noAccount: null };
}

function sendChange(
  noteId: string,
  change: Exclude<Change, { kind: "add" }>,
): Promise<NoteSharing> {
  switch (change.kind) {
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
      return api.sharingTrustNewKeys(noteId, change.userId, change.safetyCode);
  }
}

/** Every change the share panel makes to one note. Errors are toasts unless the caller handles them. */
export function useShareChanges(noteId: string) {
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (c: Change) => send(noteId, c),
    onSuccess: ({ sharing }) => {
      queryClient.setQueryData(qk.sharing(noteId), sharing);
      void queryClient.invalidateQueries({ queryKey: qk.sharedWithMe });
    },
  });

  /** Run a change; `onError` takes the message when the caller shows it in place. */
  const run = (c: Change, handlers: Handlers = {}) =>
    change.mutate(c, {
      onSuccess: (result) => handlers.onDone?.(result),
      onError: (error) => {
        const message = errorMessage(error);
        if (handlers.onError) handlers.onError(message);
        else toast.error(failure(c), { description: message });
      },
    });

  return {
    pending: change.isPending,
    pendingKind: change.isPending ? change.variables?.kind : undefined,
    /** Adds someone; `invite` invites them to sign up when they have no account. */
    add: (email: string, role: ShareRole, invite: boolean, handlers?: Handlers) =>
      run({ kind: "add", email, role, invite }, handlers),
    setRole: (userId: string, role: ShareRole) => run({ kind: "role", userId, role }),
    remove: (userId: string, name: string) =>
      run({ kind: "remove", userId }, { onDone: () => toast(`Removed ${name}`) }),
    cancelInvite: (inviteId: string, email: string) =>
      run(
        { kind: "cancelInvite", inviteId },
        { onDone: () => toast(`Cancelled the invite to ${email}`) },
      ),
    setLink: (access: LinkAccess, was: LinkAccess, handlers: Handlers = {}) =>
      run(
        { kind: "link", access },
        {
          ...handlers,
          onDone: (result) => {
            if (access === "off" && was !== "off") {
              toast("Turned off the link", { description: LINK_OFF_LINE });
            }
            handlers.onDone?.(result);
          },
        },
      ),
    transfer: (userId: string, name: string) =>
      run(
        { kind: "transfer", userId },
        { onDone: () => toast.success(`${name} is now the owner`) },
      ),
    /** Confirms someone's new keys with the safety code the person compared. */
    trust: (userId: string, name: string, safetyCode: string) =>
      run(
        { kind: "trust", userId, safetyCode },
        { onDone: () => toast.success(`Confirmed ${name}'s new keys`) },
      ),
  };
}

/** What to do once a change is through, or with its error when the caller shows it in place. */
type Handlers = { onDone?: (result: ChangeResult) => void; onError?: (message: string) => void };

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

/**
 * Confirms the new keys of the owner of a note in Shared with me that hasn't opened here, after
 * the person compared safety codes, sending the code they compared. The note opens on the next
 * round, and `sharing_changed` refetches Shared with me.
 */
export function useConfirmOwnerKeys(spaceId: string, owner: ChangedOwnerKeys) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.sharingTrustOwnerKeys(spaceId, owner.user_id, owner.safety_code),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.sharedWithMe });
      toast.success(`Confirmed ${owner.name}'s new keys`);
    },
    onError: (error) =>
      toast.error("Their new keys were not confirmed", { description: errorMessage(error) }),
  });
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
