/**
 * Moves the block under the cursor up or down past its neighbour (⌥↑ / ⌥↓), the way a code
 * editor moves lines. Inside a list it moves the list item (with anything nested under it) within
 * its list; anywhere else it moves the top-level block: a paragraph, heading, quote, code block,
 * table or whole list. A selection across several blocks moves them together, and the cursor or
 * selection travels with them. A selected image is left to its own handler (`image.ts`).
 */
import { Extension } from "@tiptap/core";
import type { NodeRange, Node as PMNode } from "@tiptap/pm/model";
import {
  AllSelection,
  type EditorState,
  NodeSelection,
  Selection,
  type Transaction,
} from "@tiptap/pm/state";

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);

/** The blocks a move applies to: list items in the innermost list, else top-level blocks. */
function movableRange(state: EditorState): NodeRange | null {
  const { $from, $to } = state.selection;
  return (
    $from.blockRange($to, (node: PMNode) => LISTS.has(node.type.name)) ??
    $from.blockRange($to, (node: PMNode) => node.type === state.doc.type)
  );
}

/**
 * Move the blocks around the selection one place up (-1) or down (1). Returns false when there
 * is nothing to move or they are already at that end, so the key does what it normally does.
 */
export function moveBlock(
  state: EditorState,
  direction: -1 | 1,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  if (selection instanceof AllSelection) return false;
  if (selection instanceof NodeSelection && selection.node.type.name === "image") return false;
  const range = movableRange(state);
  if (!range) return false;
  const neighbourIndex = direction === -1 ? range.startIndex - 1 : range.endIndex;
  if (neighbourIndex < 0 || neighbourIndex >= range.parent.childCount) return false;
  if (!dispatch) return true;

  // Lift the blocks out, then put them back on the other side of their neighbour.
  const neighbour = range.parent.child(neighbourIndex);
  const shift = direction * neighbour.nodeSize;
  const blocks = state.doc.slice(range.start, range.end).content;
  const tr = state.tr.delete(range.start, range.end);
  tr.insert(range.start + shift, blocks);

  // The selection keeps its place inside the blocks, whatever kind it is (text, node, cells).
  const json = selection.toJSON() as { anchor: number; head?: number };
  json.anchor += shift;
  if (typeof json.head === "number") json.head += shift;
  tr.setSelection(Selection.fromJSON(tr.doc, json));
  dispatch(tr.scrollIntoView());
  return true;
}

export const BlockMove = Extension.create({
  name: "blockMove",

  addKeyboardShortcuts() {
    return {
      "Alt-ArrowUp": () => moveBlock(this.editor.state, -1, this.editor.view.dispatch),
      "Alt-ArrowDown": () => moveBlock(this.editor.state, 1, this.editor.view.dispatch),
    };
  },
});
