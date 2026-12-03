/**
 * How a table in a note is drawn: TipTap's table (colgroup, rows) in a rounded box, with
 *
 * - a last row with what each column of numbers shows underneath (see `calcOf`);
 * - under the table, outside its sideways scroll, while you work in it or filter it: "No rows
 *   match" when a filter leaves none, then Filter rows (Clear) and the row count;
 * - an Add row button at the start of the figures row, while you work in it.
 *   Out of focus the table is just its cells and figures;
 * - an Add column button beside its header row, while you work in it or point at it.
 *
 * None of it is part of the note: never saved, never in the Markdown.
 */
import type { Editor } from "@tiptap/core";
import { Table, TableView } from "@tiptap/extension-table";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type { ViewMutationRecord } from "@tiptap/pm/view";
import { iconMarkup } from "@/ui";
import {
  addColumn,
  addRow,
  calcOf,
  calcText,
  countText,
  filterOf,
  isHeaderRow,
  isNumberColumn,
  isPercentColumn,
  summarizeColumn,
  tableAt,
  tableCalcKey,
  tableFilterKey,
  visibleRows,
} from "./tableTools";

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
}

/** A button that never takes the caret from the note. */
function button(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = element("button", className);
  b.type = "button";
  b.addEventListener("mousedown", (event) => event.preventDefault());
  b.addEventListener("click", onClick);
  b.setAttribute("aria-label", label);
  return b;
}

export class NoteTableView extends TableView {
  private editor: Editor;
  private getPos: () => number | undefined;
  private input: HTMLInputElement;
  private clear: HTMLButtonElement;
  private foot: HTMLTableSectionElement;
  private empty: HTMLDivElement;
  private emptyText: HTMLSpanElement;
  private count: HTMLSpanElement;
  private addRow: HTMLButtonElement;
  private extras: HTMLElement[];
  /** What the footer was last drawn from, so it is only redrawn when that changes. */
  private drawn: { node: PMNode; query: string; calcs: unknown } | null = null;

  constructor(
    node: PMNode,
    cellMinWidth: number,
    editor: Editor,
    getPos: () => number | undefined,
  ) {
    super(node, cellMinWidth);
    this.editor = editor;
    this.getPos = getPos;
    this.dom.classList.add("nt-table");

    // Filter rows, and Clear while filtered.
    const field = element("label", "nt-table-filter");
    field.innerHTML = iconMarkup("listFilter");
    this.input = element("input");
    this.input.type = "search";
    this.input.placeholder = "Filter rows";
    this.input.setAttribute("aria-label", "Filter rows");
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    this.input.addEventListener("input", () => this.filter(this.input.value));
    this.input.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      // Esc clears the filter, then hands the caret back to the note.
      if (this.input.value) this.clearFilter();
      else this.editor.commands.focus();
    });
    field.append(this.input);
    this.clear = button("nt-table-clear", "Clear filter", () => this.clearFilter());
    this.clear.textContent = "Clear";

    // The table scrolls sideways on its own; what is around it stays in view.
    const scroll = element("div", "nt-table-scroll");
    scroll.append(this.table);

    // A filter that leaves nothing says so.
    this.empty = element("div", "nt-table-nomatch");
    this.empty.contentEditable = "false";
    this.emptyText = element("span");
    const again = button("nt-table-clear", "Clear filter", () => this.clearFilter());
    again.textContent = "Clear filter";
    this.empty.append(this.emptyText, again);

    // Under it all, while you work in the table or filter it: Filter rows and how many rows
    // there are. It opens downwards, so the table itself never moves.
    const bar = element("div", "nt-table-bar");
    this.count = element("span", "nt-table-count");
    bar.append(field, this.clear, this.count);
    const fold = element("div", "nt-table-fold");
    fold.contentEditable = "false";
    const inner = element("div");
    inner.append(this.empty, bar);
    fold.append(inner);

    const box = element("div", "nt-table-box");
    box.append(scroll, fold);

    // Beside the header row: add a column at the end.
    const addCol = button("nt-table-addcol", "Add column", () => {
      const pos = this.getPos();
      const columns = this.node.firstChild?.childCount ?? 0;
      if (pos !== undefined && columns > 0) addColumn(this.editor, pos, columns - 1, "right");
    });
    addCol.innerHTML = iconMarkup("plus");
    addCol.title = "Add column";
    addCol.contentEditable = "false";

    // At the start of the sums row, under the last row: add a row at the end.
    this.addRow = button("nt-table-addrow", "Add row", () => {
      const pos = this.getPos();
      if (pos !== undefined) addRow(this.editor, pos);
    });
    this.addRow.innerHTML = iconMarkup("plus");
    this.addRow.title = "Add row";
    this.dom.append(box, addCol);

    // Under each column of numbers, what it shows.
    this.foot = element("tfoot");
    this.foot.contentEditable = "false";
    this.table.append(this.foot);
    this.extras = [fold, addCol, this.foot];

    this.editor.on("transaction", this.onTransaction);
    this.render();
  }

  override update(node: PMNode): boolean {
    if (!super.update(node)) return false;
    this.render();
    return true;
  }

  destroy() {
    this.editor.off("transaction", this.onTransaction);
  }

  /** Clicks and keys in the strip, the footer and the buttons are theirs, not the editor's. */
  stopEvent(event: Event): boolean {
    const target = event.target as Node | null;
    return !!target && this.extras.some((el) => el.contains(target));
  }

  override ignoreMutation(mutation: ViewMutationRecord): boolean {
    const target = mutation.target as Node;
    if (this.extras.some((el) => el.contains(target))) return true;
    return super.ignoreMutation(mutation);
  }

  /**
   * Every change in the editor: whether the caret is in this table (cheap), and a redraw when
   * a filter or a footer choice changed. Changes to the table itself come through `update`.
   */
  private onTransaction = ({ transaction }: { transaction: Transaction }) => {
    const pos = this.getPos();
    if (pos === undefined || this.editor.isDestroyed) return;
    this.dom.toggleAttribute("data-active", tableAt(this.editor.state)?.pos === pos);
    if (transaction.getMeta(tableFilterKey) || transaction.getMeta(tableCalcKey)) this.render();
  };

  private filter(query: string) {
    const pos = this.getPos();
    if (pos === undefined) return;
    this.editor.commands.setTableFilter(query ? pos : null, query);
  }

  private clearFilter() {
    this.input.value = "";
    this.filter("");
    this.input.focus();
  }

  private render() {
    const node = this.node;
    const pos = this.getPos();
    if (pos === undefined || this.editor.isDestroyed) return;
    const state = this.editor.state;
    const query = filterOf(state, pos);
    const calcs = tableCalcKey.getState(state)?.tables.find((t) => t.pos === pos)?.calcs;
    this.dom.toggleAttribute("data-active", tableAt(state)?.pos === pos);
    const drawn = this.drawn;
    if (drawn && drawn.node === node && drawn.query === query && drawn.calcs === calcs) return;
    this.drawn = { node, query, calcs };

    // A filter cleared elsewhere (another table's) clears the field too.
    if (this.input.value !== query && document.activeElement !== this.input) {
      this.input.value = query;
    }
    this.dom.toggleAttribute("data-filtering", !!query);
    this.clear.hidden = !query;

    const total = node.children.filter((row) => !isHeaderRow(row)).length;
    const shown = visibleRows(node, query).length;
    this.count.textContent = countText(shown, total, !!query);
    this.empty.hidden = !(query && shown === 0);
    this.emptyText.textContent = `No rows match “${query}”.`;

    // Under each column of numbers, what it shows, with Add row at its start. A row with no
    // figures in it only shows while you work in the table, to hold Add row.
    const columns = node.firstChild?.childCount ?? 0;
    const header = node.children.find(isHeaderRow);
    const figures = element("tr", "nt-table-figures");
    let any = false;
    for (let column = 0; column < columns; column++) {
      const cell = element("td");
      if (column === 0) cell.append(this.addRow);
      const numeric = isNumberColumn(node, column);
      const name =
        header && column < header.childCount ? header.child(column).textContent.trim() : "";
      const figure = calcText(
        summarizeColumn(node, column, query),
        calcOf(state, pos, name, numeric, numeric && isPercentColumn(node, column)),
      );
      if (figure) {
        any = true;
        cell.classList.add("nt-num");
        const label = element("span", "nt-table-figure-label");
        label.textContent = figure.label;
        cell.append(label, figure.value);
      }
      figures.append(cell);
    }
    figures.classList.toggle("nt-table-figures-empty", !any || shown === 0);
    this.foot.replaceChildren(figures);
  }
}

/** The table, drawn with its filter and sums. */
export const TableWithTools = Table.extend({
  addNodeView() {
    return ({ node, editor, getPos }) =>
      new NoteTableView(node, this.options.cellMinWidth, editor, getPos);
  },
});
