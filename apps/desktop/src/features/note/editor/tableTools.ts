/**
 * Small database tools built into every table in a note (drawn by `tableView.ts`): a filter for
 * its rows, a menu on each column (sort, what to show under it, insert and delete columns),
 * numbers set right, and a footer with the row count and each column's sum, average, lowest or
 * highest. The filter and the footer's choices are a view only: never saved, synced or seen by
 * anyone else. Sorting and adding or removing rows and columns are ordinary edits, so ⌘Z undoes
 * them. Header rows (all header cells) always stay first and are never filtered.
 *
 * Also how a table is made without writing Markdown: the `insertNoteTable` command (Insert
 * table), and typing a header row like `| Name | Price |` and pressing Enter.
 */
import { type Editor, Extension } from "@tiptap/core";
import { Fragment, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { iconMarkup } from "@/ui";

/** The table the caret is in, and which cell. */
export interface TableAt {
  pos: number;
  node: PMNode;
  row: number;
  column: number;
}

/** Where the caret is in a table, or null outside one. */
export function tableAt(state: EditorState): TableAt | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name !== "table") continue;
    // The row and cell sit directly under the table.
    const row = depth + 1 <= $from.depth ? $from.index(depth) : 0;
    const column = depth + 2 <= $from.depth ? $from.index(depth + 1) : 0;
    return { pos: $from.before(depth), node, row, column };
  }
  return null;
}

/** A row made only of header cells. */
export function isHeaderRow(row: PMNode): boolean {
  return row.childCount > 0 && row.children.every((cell) => cell.type.name === "tableHeader");
}

/** The row's text matches the filter (case-insensitive, every word somewhere in the row). */
export function rowMatches(row: PMNode, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = row.children
    .map((cell) => cell.textContent)
    .join(" ")
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

/** A cell's text as a number: `1,200`, `$4.50`, `12%`, `-3`. Null when it isn't one. */
export function parseNumber(text: string): number | null {
  const cleaned = text.trim().replace(/[\s,$€£¥%]/g, "");
  if (!cleaned || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** The body rows (not headers) that pass the filter. */
export function visibleRows(table: PMNode, query: string): PMNode[] {
  return table.children.filter((row) => !isHeaderRow(row) && rowMatches(row, query));
}

export type ColumnSummary =
  | { kind: "numbers"; count: number; sum: number; average: number; min: number; max: number }
  | { kind: "text"; count: number; filled: number };

/** A summary of one column over the rows that pass the filter. */
export function summarizeColumn(table: PMNode, column: number, query: string): ColumnSummary {
  const texts = visibleRows(table, query).map((row) =>
    column < row.childCount ? row.child(column).textContent.trim() : "",
  );
  const filled = texts.filter(Boolean);
  const numbers = filled.map(parseNumber);
  if (filled.length > 0 && numbers.every((n) => n !== null)) {
    const values = numbers as number[];
    const sum = values.reduce((a, b) => a + b, 0);
    return {
      kind: "numbers",
      count: values.length,
      sum,
      average: sum / values.length,
      min: Math.min(...values),
      max: Math.max(...values),
    };
  }
  return { kind: "text", count: texts.length, filled: filled.length };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Compares two cells: numbers by value, text in natural order, empty cells last. */
export function compareCells(a: string, b: string): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  const x = parseNumber(a);
  const y = parseNumber(b);
  if (x !== null && y !== null) return x - y;
  return collator.compare(a, b);
}

/** The table with its body rows sorted by a column. Headers stay on top; ties keep their order. */
export function sortedTable(table: PMNode, column: number, direction: "asc" | "desc"): PMNode {
  const headers = table.children.filter(isHeaderRow);
  const body = table.children.filter((row) => !isHeaderRow(row));
  const cell = (row: PMNode) =>
    column < row.childCount ? row.child(column).textContent.trim() : "";
  const sorted = body
    .map((row, index) => ({ row, index, text: cell(row) }))
    .sort((a, b) => {
      // Empty cells stay last either way.
      if (!a.text || !b.text) return compareCells(a.text, b.text) || a.index - b.index;
      const order = compareCells(a.text, b.text);
      return (direction === "asc" ? order : -order) || a.index - b.index;
    })
    .map((entry) => entry.row);
  return table.copy(Fragment.fromArray([...headers, ...sorted]));
}

// ───────── What sits under a column ─────────

/** What a column of numbers shows in the footer. */
export type Calc = "none" | "sum" | "avg" | "min" | "max";

export const CALCS: readonly { value: Calc; label: string }[] = [
  { value: "none", label: "None" },
  { value: "sum", label: "Sum" },
  { value: "avg", label: "Avg" },
  { value: "min", label: "Min" },
  { value: "max", label: "Max" },
];

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/** A column whose filled cells are all numbers. */
export function isNumberColumn(table: PMNode, column: number): boolean {
  return summarizeColumn(table, column, "").kind === "numbers";
}

/** A column of numbers that are all percentages: adding them up means nothing. */
export function isPercentColumn(table: PMNode, column: number): boolean {
  const texts = table.children
    .filter((row) => !isHeaderRow(row))
    .map((row) => (column < row.childCount ? row.child(column).textContent.trim() : ""))
    .filter(Boolean);
  return (
    texts.length > 0 && texts.every((text) => text.endsWith("%") && parseNumber(text) !== null)
  );
}

/** "Sum" and "1,541" for a column of numbers, or null when it shows nothing. */
export function calcText(
  summary: ColumnSummary,
  calc: Calc,
): { label: string; value: string } | null {
  if (summary.kind !== "numbers" || calc === "none") return null;
  const value = {
    sum: summary.sum,
    avg: summary.average,
    min: summary.min,
    max: summary.max,
  }[calc];
  const label = CALCS.find((c) => c.value === calc)?.label ?? "";
  return { label, value: number.format(value) };
}

/** "12 rows", or "3 of 12 rows" while filtered. */
export function countText(shown: number, total: number, filtered: boolean): string {
  const noun = total === 1 ? "row" : "rows";
  return filtered ? `${shown} of ${total} ${noun}` : `${total} ${noun}`;
}

// ───────── Sorting ─────────

export type SortState = "asc" | "desc" | null;

/** How the table is ordered by a column now, if it is. */
export function sortStateOf(table: PMNode, column: number): SortState {
  const body = table.children.filter((row) => !isHeaderRow(row));
  const texts = body.map((row) =>
    column < row.childCount ? row.child(column).textContent.trim() : "",
  );
  // Nothing to tell apart: no order to show.
  if (new Set(texts).size < 2) return null;
  if (sortedTable(table, column, "asc").eq(table)) return "asc";
  if (sortedTable(table, column, "desc").eq(table)) return "desc";
  return null;
}

/** The words for sorting a column: by size for numbers, by letter for text. */
export function sortLabels(numeric: boolean): { asc: string; desc: string } {
  return numeric
    ? { asc: "Sort low to high", desc: "Sort high to low" }
    : { asc: "Sort A to Z", desc: "Sort Z to A" };
}

/** The table and column a position inside a cell belongs to. */
function cellAt(state: EditorState, pos: number): { table: number; column: number } | null {
  const $pos = state.doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name !== "table") continue;
    return { table: $pos.before(depth), column: $pos.index(depth + 1) };
  }
  return null;
}

/** Inside the paragraph of a cell: where the caret goes to type in it. */
export function cellTextPos(tablePos: number, table: PMNode, row: number, column: number): number {
  let pos = tablePos + 1;
  for (let i = 0; i < row; i++) pos += table.child(i).nodeSize;
  const cells = table.child(row);
  pos += 1;
  for (let i = 0; i < column; i++) pos += cells.child(i).nodeSize;
  return pos + 2;
}

// ───────── The column menu ─────────

/** A column whose menu was asked for, and where its button is on screen. */
export interface ColumnMenuTarget {
  table: number;
  column: number;
  name: string;
  numeric: boolean;
  percent: boolean;
  anchor: DOMRect;
}

export type OnColumnMenu = ((target: ColumnMenuTarget) => void) | null;

/** The column a table was last sorted by from its menu, while it still runs that way. */
interface LastSort {
  pos: number;
  column: number;
  direction: "asc" | "desc";
}

/** The arrow after a header's name, for the column the table was last sorted by. */
function sortedArrow(numeric: boolean, sorted: "asc" | "desc") {
  return () => {
    const arrow = document.createElement("span");
    arrow.className = "nt-th-sorted";
    arrow.contentEditable = "false";
    const words = sortLabels(numeric)[sorted].replace("Sort ", "Sorted ");
    arrow.setAttribute("role", "img");
    arrow.setAttribute("aria-label", words);
    arrow.title = words;
    arrow.innerHTML = iconMarkup(sorted === "asc" ? "arrowUp" : "arrowDown");
    return arrow;
  };
}

/** The menu button over the end of a header cell, shown on pointing at it. */
function headerMenuButton(
  editor: Editor,
  onMenu: () => OnColumnMenu,
  name: string,
  numeric: boolean,
  percent: boolean,
) {
  return (_view: unknown, getPos: () => number | undefined) => {
    const box = document.createElement("span");
    box.className = "nt-th-tools";
    box.contentEditable = "false";
    // A column of numbers is set right, so its button goes on the left, off its name.
    if (numeric) box.dataset.side = "start";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "nt-th-menu";
    button.setAttribute("aria-label", name ? `${name} column options` : "Column options");
    button.setAttribute("aria-haspopup", "menu");
    button.innerHTML = iconMarkup("chevronDown");
    // Keep the caret where it is.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const pos = getPos();
      const open = onMenu();
      if (pos === undefined || !open || !editor.isEditable) return;
      const at = cellAt(editor.state, pos);
      if (!at) return;
      open({ ...at, name, numeric, percent, anchor: button.getBoundingClientRect() });
    });
    box.append(button);
    return box;
  };
}

/** Everything drawn on tables that depends only on the document (and the last sort). */
function tableDecorations(
  editor: Editor,
  onMenu: () => OnColumnMenu,
  doc: PMNode,
  last: LastSort | null,
): Decoration[] {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) return false;
    if (node.type.name !== "table") return true;
    const columns = node.firstChild?.childCount ?? 0;
    const numeric = Array.from({ length: columns }, (_, column) => isNumberColumn(node, column));
    node.forEach((row, rowOffset) => {
      const header = isHeaderRow(row);
      row.forEach((cell, cellOffset, column) => {
        const cellPos = pos + 1 + rowOffset + 1 + cellOffset;
        // Numbers line up on the right, header included.
        if (numeric[column]) {
          decorations.push(Decoration.node(cellPos, cellPos + cell.nodeSize, { class: "nt-num" }));
        }
        if (!header) return;
        const name = cell.textContent.trim();
        // An empty header says what it is for.
        const first = cell.firstChild;
        if (!name && first?.type.name === "paragraph" && first.content.size === 0) {
          decorations.push(
            Decoration.node(cellPos + 1, cellPos + 1 + first.nodeSize, {
              class: "nt-th-empty",
              "data-placeholder": `Column ${column + 1}`,
            }),
          );
        }
        // Only the column last sorted by shows its order: in a small table every column
        // happens to run one way or the other.
        const sorted = last && last.pos === pos && last.column === column ? last.direction : null;
        if (sorted && first?.isTextblock) {
          // Right after the name, inside its paragraph.
          decorations.push(
            Decoration.widget(
              cellPos + 2 + first.content.size,
              sortedArrow(!!numeric[column], sorted),
              { side: 1, key: `sorted:${sorted}`, ignoreSelection: true },
            ),
          );
        }
        decorations.push(
          Decoration.widget(
            cellPos + 1,
            headerMenuButton(
              editor,
              onMenu,
              name,
              !!numeric[column],
              !!numeric[column] && isPercentColumn(node, column),
            ),
            {
              side: -1,
              key: `th:${numeric[column] ? "n" : "t"}:${name}`,
              stopEvent: () => true,
              ignoreSelection: true,
            },
          ),
        );
      });
    });
    return false;
  });
  return decorations;
}

// ───────── Making a table ─────────

/** A table with a header row of these names and one empty row under it. */
export function tableWithHeader(schema: Schema, names: string[]): PMNode {
  const { table, tableRow, tableHeader, tableCell, paragraph } = schema.nodes;
  if (!table || !tableRow || !tableHeader || !tableCell || !paragraph) {
    throw new Error("The note has no tables");
  }
  const header = tableRow.create(
    null,
    names.map((name) =>
      tableHeader.create(null, paragraph.create(null, name ? schema.text(name) : null)),
    ),
  );
  const body = tableRow.create(
    null,
    names.map(() => tableCell.create(null, paragraph.create())),
  );
  return table.create(null, [header, body]);
}

/** The names in a typed header row, `| Name | Price |`, or null when it isn't one. */
export function typedHeader(text: string): string[] | null {
  const line = text.trim();
  if (!/^\|.*\|$/.test(line) || line.length < 3) return null;
  const names = line
    .slice(1, -1)
    .split("|")
    .map((name) => name.trim());
  // `| --- |` is the line under a header, not one.
  if (names.every((name) => /^:?-*:?$/.test(name))) return null;
  return names;
}

/** The caret is at the end of a typed header row that Enter would turn into a table. */
function atTypedHeader(state: EditorState): boolean {
  const { selection } = state;
  const { $from } = selection;
  if (!selection.empty || $from.parent.type.name !== "paragraph") return false;
  if ($from.parentOffset !== $from.parent.content.size || tableAt(state)) return false;
  return typedHeader($from.parent.textContent) !== null;
}

/** "↵ makes a table", after a typed header row. */
function typedHeaderHint() {
  const hint = document.createElement("span");
  hint.className = "nt-table-hint";
  hint.contentEditable = "false";
  const key = document.createElement("kbd");
  key.setAttribute("aria-label", "Return");
  key.innerHTML = iconMarkup("cornerDownLeft");
  hint.append(key, " makes a table");
  return hint;
}

// ───────── Editing rows and columns ─────────

/** Adds a column beside `column` and puts the caret in its header. */
export function addColumn(
  editor: Editor,
  tablePos: number,
  column: number,
  side: "left" | "right",
): boolean {
  const table = editor.state.doc.nodeAt(tablePos);
  if (table?.type.name !== "table") return false;
  const added = editor
    .chain()
    .setTextSelection(cellTextPos(tablePos, table, 0, column))
    [side === "left" ? "addColumnBefore" : "addColumnAfter"]()
    .run();
  if (!added) return false;
  const after = editor.state.doc.nodeAt(tablePos);
  if (after?.type.name !== "table") return true;
  const target = side === "left" ? column : column + 1;
  editor
    .chain()
    .focus()
    .setTextSelection(cellTextPos(tablePos, after, 0, target))
    .run();
  return true;
}

/** Removes a column; the last one takes the table with it. */
export function deleteColumn(editor: Editor, tablePos: number, column: number): boolean {
  const table = editor.state.doc.nodeAt(tablePos);
  if (table?.type.name !== "table") return false;
  const chain = editor
    .chain()
    .focus()
    .setTextSelection(cellTextPos(tablePos, table, 0, column));
  return (table.child(0).childCount > 1 ? chain.deleteColumn() : chain.deleteTable()).run();
}

/** Adds a row at the end and puts the caret in its first cell. */
export function addRow(editor: Editor, tablePos: number): boolean {
  const table = editor.state.doc.nodeAt(tablePos);
  if (table?.type.name !== "table") return false;
  const last = table.childCount - 1;
  const added = editor
    .chain()
    .setTextSelection(cellTextPos(tablePos, table, last, 0))
    .addRowAfter()
    .run();
  if (!added) return false;
  const after = editor.state.doc.nodeAt(tablePos);
  if (after?.type.name !== "table") return true;
  editor
    .chain()
    .focus()
    .setTextSelection(cellTextPos(tablePos, after, last + 1, 0))
    .run();
  return true;
}

// ───────── The filter ─────────

interface FilterState {
  /** The filtered table's position, followed through edits. Null when nothing is filtered. */
  pos: number | null;
  query: string;
  /** Where the last edit under the filter was: that row stays shown while it's being edited. */
  keep: number | null;
}

const NO_FILTER: FilterState = { pos: null, query: "", keep: null };

export const tableFilterKey = new PluginKey<FilterState>("tableFilter");

/** The filter on the table at `pos`, if any. */
export function filterOf(state: EditorState, pos: number): string {
  const filter = tableFilterKey.getState(state);
  return filter && filter.pos === pos ? filter.query : "";
}

/** Hides the rows that don't match and marks the words that do. */
function filterDecorations(state: EditorState): Decoration[] {
  const filter = tableFilterKey.getState(state);
  if (!filter || filter.pos === null || !filter.query.trim()) return [];
  const start = filter.pos;
  const table = state.doc.nodeAt(start);
  if (table?.type.name !== "table") return [];
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  const keep = filter.keep;
  const decorations: Decoration[] = [];
  table.forEach((row, offset) => {
    const from = start + 1 + offset;
    const to = from + row.nodeSize;
    if (isHeaderRow(row)) return;
    if (!rowMatches(row, filter.query)) {
      // The row being edited stays, even once it no longer matches.
      if (keep === null || keep < from || keep > to) {
        decorations.push(Decoration.node(from, to, { class: "nt-row-hidden" }));
      }
      return;
    }
    row.descendants((node, nodePos) => {
      if (!node.isText || !node.text) return true;
      const lower = node.text.toLowerCase();
      for (const word of words) {
        let index = lower.indexOf(word);
        while (index >= 0) {
          const at = from + 1 + nodePos + index;
          decorations.push(Decoration.inline(at, at + word.length, { class: "nt-table-match" }));
          index = lower.indexOf(word, index + word.length);
        }
      }
      return false;
    });
  });
  return decorations;
}

// ───────── The footer's choices ─────────

/** Per table, what each column shows underneath, by the column's name. */
interface CalcState {
  tables: { pos: number; calcs: Record<string, Calc> }[];
}

export const tableCalcKey = new PluginKey<CalcState>("tableCalc");

/**
 * What a column shows underneath unless someone picked otherwise: the sum, or the average for
 * percentages.
 */
export function calcOf(
  state: EditorState,
  pos: number,
  name: string,
  numeric: boolean,
  percent = false,
): Calc {
  if (!numeric) return "none";
  const table = tableCalcKey.getState(state)?.tables.find((t) => t.pos === pos);
  return table?.calcs[name] ?? (percent ? "avg" : "sum");
}

/**
 * Where a table at `pos` is after a change, or null once it is gone. Read from before the table,
 * so a table replaced whole (sorted) is still the same table.
 */
function followTable(tr: Transaction, pos: number): number | null {
  const mapped = tr.mapping.map(pos, -1);
  return tr.doc.nodeAt(mapped)?.type.name === "table" ? mapped : null;
}

// ───────── The extension ─────────

interface DecorState {
  last: LastSort | null;
  decorations: DecorationSet;
}

const decorKey = new PluginKey<DecorState>("tableDecor");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    tableTools: {
      /** Filter the table at `pos`; an empty query (or a null pos) clears it. */
      setTableFilter: (pos: number | null, query: string) => ReturnType;
      /** Sort the table at `pos` by a column. */
      sortTable: (pos: number, column: number, direction: "asc" | "desc") => ReturnType;
      /** What the column named `name` in the table at `pos` shows underneath. */
      setColumnCalc: (pos: number, name: string, calc: Calc) => ReturnType;
      /** Insert a table with a header row and two empty rows, the caret in its first cell. */
      insertNoteTable: () => ReturnType;
    };
  }
}

export interface TableToolsOptions {
  /** Opens a column's menu. Without it the header buttons do nothing. */
  onColumnMenu: () => OnColumnMenu;
}

export const TableTools = Extension.create<TableToolsOptions>({
  name: "tableTools",
  // Its Enter runs before lists' and paragraphs'.
  priority: 110,
  addOptions() {
    return { onColumnMenu: () => null };
  },
  addCommands() {
    return {
      setTableFilter:
        (pos, query) =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            dispatch(tr.setMeta(tableFilterKey, { pos, query, keep: null } satisfies FilterState));
          }
          return true;
        },
      sortTable:
        (pos, column, direction) =>
        ({ state, tr, dispatch }) => {
          const table = state.doc.nodeAt(pos);
          if (table?.type.name !== "table") return false;
          const sorted = sortedTable(table, column, direction);
          tr.setMeta(decorKey, { pos, column, direction } satisfies LastSort);
          // Already in that order: only show it.
          if (sorted.eq(table)) {
            if (dispatch) dispatch(tr);
            return true;
          }
          if (dispatch) {
            const at = tableAt(state);
            tr.replaceWith(pos, pos + table.nodeSize, sorted);
            // The caret stays in its column, on the row now at its place.
            if (at && at.pos === pos) {
              const row = Math.min(at.row, sorted.childCount - 1);
              const column = Math.min(at.column, sorted.child(row).childCount - 1);
              const target = cellTextPos(pos, sorted, row, column);
              tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
            }
            dispatch(tr);
          }
          return true;
        },
      setColumnCalc:
        (pos, name, calc) =>
        ({ tr, dispatch }) => {
          if (dispatch) dispatch(tr.setMeta(tableCalcKey, { pos, name, calc }));
          return true;
        },
      insertNoteTable:
        () =>
        ({ state, commands }) => {
          // Not inside another table.
          if (tableAt(state)) return false;
          return commands.insertTable({ rows: 3, cols: 3, withHeaderRow: true });
        },
    };
  },
  addKeyboardShortcuts() {
    return {
      // `| Name | Price |` then Enter makes a table with that header.
      Enter: ({ editor }) => {
        const { state } = editor;
        if (!atTypedHeader(state)) return false;
        const { $from } = state.selection;
        const names = typedHeader($from.parent.textContent) ?? [];
        const table = tableWithHeader(state.schema, names);
        const from = $from.before();
        const tr = state.tr.replaceWith(from, $from.after(), table);
        tr.setSelection(TextSelection.near(tr.doc.resolve(cellTextPos(from, table, 1, 0))));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const onMenu = () => this.options.onColumnMenu();
    return [
      new Plugin<FilterState>({
        key: tableFilterKey,
        state: {
          init: () => NO_FILTER,
          apply: (tr, prev) => {
            const meta = tr.getMeta(tableFilterKey) as FilterState | undefined;
            if (meta) return meta.query ? meta : NO_FILTER;
            if (prev.pos === null || !tr.docChanged) return prev;
            const pos = followTable(tr, prev.pos);
            if (pos === null) return NO_FILTER;
            return { ...prev, pos, keep: tr.selection.from };
          },
        },
      }),
      new Plugin<CalcState>({
        key: tableCalcKey,
        state: {
          init: () => ({ tables: [] }),
          apply: (tr, prev) => {
            let tables = prev.tables;
            if (tr.docChanged) {
              tables = tables.flatMap((t) => {
                const pos = followTable(tr, t.pos);
                return pos === null ? [] : [{ ...t, pos }];
              });
            }
            const meta = tr.getMeta(tableCalcKey) as
              | { pos: number; name: string; calc: Calc }
              | undefined;
            if (meta) {
              const others = tables.filter((t) => t.pos !== meta.pos);
              const current = tables.find((t) => t.pos === meta.pos)?.calcs ?? {};
              tables = [
                ...others,
                { pos: meta.pos, calcs: { ...current, [meta.name]: meta.calc } },
              ];
            }
            return tables === prev.tables ? prev : { tables };
          },
        },
      }),
      new Plugin<DecorState>({
        key: decorKey,
        state: {
          init: (_config, state) => ({
            last: null,
            decorations: DecorationSet.create(
              state.doc,
              tableDecorations(editor, onMenu, state.doc, null),
            ),
          }),
          apply: (tr, prev, _old, state) => {
            const meta = tr.getMeta(decorKey) as LastSort | undefined;
            if (!meta && !tr.docChanged) return prev;
            let last = meta ?? prev.last;
            if (last && !meta) {
              const pos = followTable(tr, last.pos);
              last = pos === null ? null : { ...last, pos };
            }
            // An edit that breaks the order clears it.
            const table = last ? state.doc.nodeAt(last.pos) : null;
            if (
              last &&
              (table?.type.name !== "table" ||
                !sortedTable(table, last.column, last.direction).eq(table))
            ) {
              last = null;
            }
            return {
              last,
              decorations: DecorationSet.create(
                state.doc,
                tableDecorations(editor, onMenu, state.doc, last),
              ),
            };
          },
        },
        props: {
          decorations: (state) => {
            const base = decorKey.getState(state)?.decorations ?? DecorationSet.empty;
            const extra = filterDecorations(state);
            if (editor.isEditable && atTypedHeader(state)) {
              extra.push(
                Decoration.widget(state.selection.from, typedHeaderHint, {
                  side: 1,
                  key: "typed-header-hint",
                  ignoreSelection: true,
                }),
              );
            }
            return extra.length ? base.add(state.doc, extra) : base;
          },
        },
      }),
    ];
  },
});
