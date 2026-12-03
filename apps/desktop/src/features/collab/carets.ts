/**
 * Collaborators' carets and selections in the editor: y-tiptap's cursor plugin over a
 * presence session's Awareness, drawn with the design system's caret and selection
 * (`ui/Presence.tsx`) in each person's speaker colour. It also publishes this person's own
 * selection while the editor has focus.
 *
 * `collaboratorCarets(awareness)` is the ProseMirror plugin (add it with `editor.registerPlugin`,
 * as `usePresence` does); `CollaboratorCarets` is the same as a TipTap extension for editors
 * that know their Awareness when they are built.
 */
import { Extension } from "@tiptap/core";
import { yCursorPlugin, yCursorPluginKey } from "@tiptap/y-tiptap";
import type { Awareness } from "y-protocols/awareness";
import { collabCaret, collabSelection } from "@/ui";
import { validColor } from "./colors";

export { yCursorPluginKey as collaboratorCaretsKey };

/** The user an awareness state carries, as the caret builders need it. */
function caretUser(user: { name: string; [key: string]: unknown }, clientId: number) {
  const id = typeof user.id === "string" ? user.id : `client-${clientId}`;
  return { name: user.name, colorIndex: validColor(user.colorIndex, id) };
}

export function collaboratorCarets(awareness: Awareness) {
  return yCursorPlugin(awareness, {
    cursorBuilder: (user, clientId) => collabCaret(caretUser(user, clientId)),
    selectionBuilder: (user, clientId) => collabSelection(caretUser(user, clientId)),
  });
}

export const CollaboratorCarets = Extension.create<{ awareness: Awareness | null }>({
  name: "collaboratorCarets",
  addOptions() {
    return { awareness: null };
  },
  addProseMirrorPlugins() {
    return this.options.awareness ? [collaboratorCarets(this.options.awareness)] : [];
  },
});
