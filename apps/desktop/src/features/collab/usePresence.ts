/**
 * Presence in a shared note, for React: a `PresenceSession` on the note's Y.Doc while there is
 * a transport and a person to be, the collaborators' carets in the editor, and the list of who
 * else is here. Pass `transport: null` (a note that isn't shared) and it does nothing. Leaving
 * the note, or the transport changing, says this person left.
 */
import type { Editor } from "@tiptap/core";
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import { collaboratorCarets, collaboratorCaretsKey } from "./carets";
import {
  type Collaborator,
  type PresenceOptions,
  PresenceSession,
  type PresenceUser,
} from "./presence";
import type { PresenceTransport } from "./transport";

export interface UsePresenceArgs {
  doc: Y.Doc | null;
  /** The editor bound to `doc`; its carets show once it is there. */
  editor: Editor | null;
  me: PresenceUser | null;
  transport: PresenceTransport | null;
  options?: PresenceOptions;
}

const NOBODY: Collaborator[] = [];

export function usePresence({
  doc,
  editor,
  me,
  transport,
  options,
}: UsePresenceArgs): Collaborator[] {
  const [session, setSession] = useState<PresenceSession | null>(null);
  const [people, setPeople] = useState<Collaborator[]>(NOBODY);
  const meId = me?.id ?? null;

  // One session per document, transport and person
  // biome-ignore lint/correctness/useExhaustiveDependencies: the name and colour follow below; options are read once
  useEffect(() => {
    if (!doc || !transport || !me) return;
    const next = new PresenceSession(doc, me, transport, options);
    const off = next.onChange(setPeople);
    setSession(next);
    return () => {
      off();
      next.destroy();
      setSession(null);
      setPeople(NOBODY);
    };
  }, [doc, transport, meId]);

  // A new name or colour goes out without leaving
  const meName = me?.name;
  const meColor = me?.colorIndex;
  useEffect(() => {
    if (session && meId && meName) session.setUser({ id: meId, name: meName, colorIndex: meColor });
  }, [session, meId, meName, meColor]);

  // Carets in the editor
  useEffect(() => {
    if (!editor || !session || editor.isDestroyed) return;
    editor.registerPlugin(collaboratorCarets(session.awareness));
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(collaboratorCaretsKey);
    };
  }, [editor, session]);

  return people;
}
