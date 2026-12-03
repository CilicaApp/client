/**
 * Selecting into, out of and across a table the way it looks like it should work.
 *
 * - **Into or out of a table.** The table plugin (`prosemirror-tables`) shrinks any text
 *   selection whose end sits at the very start of a cell it did not start in back to the
 *   paragraph it started in. It is meant for a triple-click in a cell, but a drag lands there
 *   too, whenever the pointer is over a cell's leading edge, an empty cell or the gap between
 *   rows, so dragging from text into a table kept throwing the selection away. Ending at the
 *   start of a cell selects nothing in that cell, so the same selection ends just as well at the
 *   end of the text before it, which the table plugin leaves alone.
 * - **The whole table.** A selection from the start of its first cell to the end of its last,
 *   or a drag from inside it that leaves it above or below, selects every cell, so Backspace and
 *   Delete take the table away (TipTap's table does that when every cell is selected) rather
 *   than emptying its cells and leaving the grid behind.
 */
import { Extension } from "@tiptap/core";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection, TextSelection } from "@tiptap/pm/state";
import { CellSelection, TableMap, tableEditingKey } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";

/** Where the cell a position is in starts, or undefined outside a table. */
function cellOf($pos: ResolvedPos): number | undefined {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const role = $pos.node(depth).type.spec.tableRole;
    if (role === "cell" || role === "header_cell") return $pos.before(depth);
  }
  return undefined;
}

/** The table a position is in, or null outside one. */
function tableOf($pos: ResolvedPos): { pos: number; node: PMNode } | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.spec.tableRole === "table") return { pos: $pos.before(depth), node };
  }
  return null;
}

/** Every cell of the table at `pos`. */
function allCells(doc: PMNode, pos: number, table: PMNode): CellSelection {
  const map = TableMap.get(table);
  const start = pos + 1;
  return CellSelection.create(doc, start + (map.map[0] ?? 0), start + (map.map.at(-1) ?? 0));
}

/**
 * The same text selection with its end moved off the start of a cell the selection did not
 * start in, or null when the table plugin would leave it as it is.
 */
export function keepAcrossTable(doc: PMNode, selection: TextSelection): TextSelection | null {
  const { $from, anchor, head } = selection;
  const fromCell = cellOf($from);
  let $to = selection.$to;
  if (selection.empty || $to.parentOffset !== 0 || cellOf($to) === fromCell) return null;

  // Step back to the end of the text before, past any empty cells.
  while ($to.parentOffset === 0 && cellOf($to) !== fromCell) {
    const before = Selection.findFrom(doc.resolve($to.before()), -1, true);
    // Nothing was selected after all.
    if (!before || before.to <= $from.pos) return TextSelection.create(doc, anchor);
    $to = before.$to;
  }
  return head >= anchor
    ? TextSelection.create(doc, anchor, $to.pos)
    : TextSelection.create(doc, $to.pos, head);
}

/**
 * Every cell, when a text selection runs from the start of a table's first cell to the end of
 * its last; otherwise null.
 */
export function wholeTable(doc: PMNode, selection: TextSelection): CellSelection | null {
  const { $from, $to } = selection;
  const table = tableOf($from);
  if (!table || tableOf($to)?.pos !== table.pos || cellOf($from) === cellOf($to)) return null;
  const first = Selection.findFrom(doc.resolve(table.pos + 1), 1, true);
  const last = Selection.findFrom(doc.resolve(table.pos + table.node.nodeSize - 1), -1, true);
  if (!first || !last || $from.pos > first.from || $to.pos < last.to) return null;
  return allCells(doc, table.pos, table.node);
}

/** While cells are being dragged over: past the table's top or bottom, every cell. */
function followDrag(view: EditorView, event: MouseEvent) {
  const { selection } = view.state;
  if (tableEditingKey.getState(view.state) == null || !(selection instanceof CellSelection)) return;
  const $cell = selection.$anchorCell;
  const pos = $cell.before(-1);
  const rows = (view.nodeDOM(pos) as HTMLElement | null)?.querySelector("tbody");
  if (!rows) return;
  const box = rows.getBoundingClientRect();
  if (event.clientY >= box.top && event.clientY <= box.bottom) return;
  const all = allCells(view.state.doc, pos, $cell.node(-1));
  if (!selection.eq(all)) view.dispatch(view.state.tr.setSelection(all));
}

/** Runs before the table plugin (see `TableSelection`), so it never sees a selection to shrink. */
const keepTableSelection = new Plugin({
  key: new PluginKey("keepTableSelection"),
  appendTransaction(transactions, _old, state) {
    if (!transactions.some((tr) => tr.selectionSet)) return null;
    const { selection } = state;
    if (!(selection instanceof TextSelection) || selection.empty) return null;
    const next = wholeTable(state.doc, selection) ?? keepAcrossTable(state.doc, selection);
    return next ? state.tr.setSelection(next) : null;
  },
  props: {
    handleDOMEvents: {
      // A drag that starts in a cell. Added before the table plugin's own listener, which
      // leaves the selection alone while the pointer is outside the table.
      mousedown(view, event) {
        if (event.button !== 0 || !(event.target instanceof Element)) return false;
        const cell = event.target.closest("td, th");
        if (!cell || cell.closest("tfoot") || !view.dom.contains(cell)) return false;
        const root = view.root as Document;
        const move = (e: MouseEvent) => followDrag(view, e);
        const stop = () => {
          root.removeEventListener("mousemove", move);
          root.removeEventListener("mouseup", stop);
          root.removeEventListener("dragstart", stop);
        };
        root.addEventListener("mousemove", move);
        root.addEventListener("mouseup", stop);
        root.addEventListener("dragstart", stop);
        return false;
      },
    },
  },
});

/** Put ahead of every other extension, the table's included, so its plugin runs first. */
export const TableSelection = Extension.create({
  name: "tableSelection",
  priority: 1000,
  addProseMirrorPlugins() {
    return [keepTableSelection];
  },
});
