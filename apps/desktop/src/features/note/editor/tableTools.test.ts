import { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { noteExtensions } from "./extensions";
import {
  addColumn,
  addRow,
  type ColumnMenuTarget,
  calcOf,
  calcText,
  compareCells,
  countText,
  deleteColumn,
  parseNumber,
  sortLabels,
  sortStateOf,
  summarizeColumn,
  tableAt,
  tableFilterKey,
  typedHeader,
  visibleRows,
} from "./tableTools";

const TABLE = [
  "Intro",
  "",
  "| Name | Price | Note |",
  "| --- | --- | --- |",
  "| Pear | $1,200 | ripe |",
  "| apple | 30 | |",
  "| Fig | 4.5 | dried fig |",
  "| Item 10 | 2 | |",
  "| Item 9 | | |",
].join("\n");

function read(markdown = TABLE, onMenu?: (target: ColumnMenuTarget) => void): Editor {
  return new Editor({
    extensions: noteExtensions({ tableMenu: () => onMenu ?? null }),
    content: markdown,
    contentType: "markdown",
  });
}

function text(editor: Editor, selector: string): string {
  return editor.view.dom.querySelector(selector)?.textContent ?? "";
}

function tableOf(editor: Editor): { pos: number; node: PMNode } {
  let found: { pos: number; node: PMNode } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "table") found = { pos, node };
    return !found;
  });
  if (!found) throw new Error("no table");
  return found;
}

/** Puts the caret in the cell whose text starts with `text`. */
function caretIn(editor: Editor, text: string) {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isText && node.text?.startsWith(text)) at = pos;
    return at < 0;
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

function column(editor: Editor, index: number): string[] {
  return tableOf(editor).node.children.map((row) => row.child(index).textContent);
}

describe("table tools", () => {
  it("reads numbers the way people write them", () => {
    expect(parseNumber("$1,200")).toBe(1200);
    expect(parseNumber("12%")).toBe(12);
    expect(parseNumber("-3.5")).toBe(-3.5);
    expect(parseNumber("4 apples")).toBeNull();
    expect(parseNumber("")).toBeNull();
  });

  it("compares numbers by value and text in natural order", () => {
    expect(compareCells("9", "10")).toBeLessThan(0);
    expect(compareCells("Item 9", "Item 10")).toBeLessThan(0);
    expect(compareCells("apple", "Fig")).toBeLessThan(0);
    expect(compareCells("", "a")).toBeGreaterThan(0);
  });

  it("finds the caret's table, row and column", () => {
    const editor = read();
    caretIn(editor, "ripe");
    const at = tableAt(editor.state);
    expect(at?.pos).toBe(tableOf(editor).pos);
    expect(at?.row).toBe(1);
    expect(at?.column).toBe(2);
    caretIn(editor, "Intro");
    expect(tableAt(editor.state)).toBeNull();
  });

  it("filters body rows on every word, ignoring case and keeping the header", () => {
    const { node } = tableOf(read());
    expect(visibleRows(node, "FIG").map((r) => r.child(0).textContent)).toEqual(["Fig"]);
    expect(visibleRows(node, "item 1")).toHaveLength(1);
    expect(visibleRows(node, "")).toHaveLength(5);
  });

  it("sums up a column of numbers over the filtered rows", () => {
    const { node } = tableOf(read());
    expect(summarizeColumn(node, 1, "")).toMatchObject({ kind: "numbers", sum: 1236.5, count: 4 });
    expect(summarizeColumn(node, 1, "fig")).toMatchObject({ sum: 4.5, average: 4.5 });
    expect(summarizeColumn(node, 0, "")).toEqual({ kind: "text", count: 5, filled: 5 });
    const price = summarizeColumn(node, 1, "");
    expect(calcText(price, "sum")).toEqual({ label: "Sum", value: "1,236.5" });
    expect(calcText(price, "avg")).toEqual({ label: "Avg", value: "309.13" });
    expect(calcText(price, "min")).toEqual({ label: "Min", value: "2" });
    expect(calcText(price, "max")).toEqual({ label: "Max", value: "1,200" });
    expect(calcText(price, "none")).toBeNull();
    expect(calcText(summarizeColumn(node, 0, ""), "sum")).toBeNull();
  });

  it("counts rows", () => {
    expect(countText(5, 5, false)).toBe("5 rows");
    expect(countText(1, 5, true)).toBe("1 of 5 rows");
    expect(countText(1, 1, false)).toBe("1 row");
  });

  it("sorts by a column, header first and empty cells last, as one undoable edit", () => {
    const editor = read();
    const before = editor.getMarkdown();
    caretIn(editor, "30");
    editor.commands.sortTable(tableOf(editor).pos, 1, "asc");
    expect(column(editor, 1)).toEqual(["Price", "2", "4.5", "30", "$1,200", ""]);
    // The caret stays in the column it was in.
    expect(tableAt(editor.state)?.column).toBe(1);
    editor.commands.sortTable(tableOf(editor).pos, 1, "desc");
    expect(column(editor, 1)).toEqual(["Price", "$1,200", "30", "4.5", "2", ""]);
    editor.commands.sortTable(tableOf(editor).pos, 0, "asc");
    expect(column(editor, 0)).toEqual(["Name", "apple", "Fig", "Item 9", "Item 10", "Pear"]);
    editor.commands.undo();
    editor.commands.undo();
    editor.commands.undo();
    expect(editor.getMarkdown()).toBe(before);
  });

  it("hides rows with a filter that is never part of the note", () => {
    const editor = read();
    const before = editor.getMarkdown();
    const { pos } = tableOf(editor);
    editor.commands.setTableFilter(pos, "fig");
    const hidden = editor.view.dom.querySelectorAll("tr.nt-row-hidden");
    expect(hidden).toHaveLength(4);
    expect(editor.getMarkdown()).toBe(before);
    // It follows the table through edits above it.
    editor.commands.insertContentAt(1, "More ");
    expect(tableFilterKey.getState(editor.state)?.pos).toBe(tableOf(editor).pos);
    editor.commands.setTableFilter(null, "");
    expect(editor.view.dom.querySelectorAll("tr.nt-row-hidden")).toHaveLength(0);
  });

  it("keeps the row being edited shown even once it stops matching", () => {
    const editor = read();
    editor.commands.setTableFilter(tableOf(editor).pos, "ripe");
    caretIn(editor, "ripe");
    editor.commands.insertContent("x");
    // "xripe" still matches; now break the match.
    const { from } = editor.state.selection;
    editor.commands.deleteRange({ from, to: from + 4 });
    expect(editor.view.dom.querySelectorAll("tr.nt-row-hidden")).toHaveLength(4);
  });

  it("tells which way a column is sorted", () => {
    const editor = read();
    const { pos } = tableOf(editor);
    // As written, Price happens to run high to low already; Name is in no order.
    expect(sortStateOf(tableOf(editor).node, 0)).toBeNull();
    expect(sortStateOf(tableOf(editor).node, 1)).toBe("desc");
    editor.commands.sortTable(pos, 1, "asc");
    expect(sortStateOf(tableOf(editor).node, 1)).toBe("asc");
    editor.commands.sortTable(pos, 1, "desc");
    expect(sortStateOf(tableOf(editor).node, 1)).toBe("desc");
  });

  it("draws its icons as soon as the note opens", () => {
    const dom = read().view.dom;
    for (const selector of [
      ".nt-th-menu",
      ".nt-table-addcol",
      ".nt-table-addrow",
      ".nt-table-filter",
    ]) {
      expect(dom.querySelector(`${selector} svg path`), selector).not.toBeNull();
    }
  });

  it("words sorting by size for numbers and by letter for text", () => {
    expect(sortLabels(true)).toEqual({ asc: "Sort low to high", desc: "Sort high to low" });
    expect(sortLabels(false)).toEqual({ asc: "Sort A to Z", desc: "Sort Z to A" });
  });

  it("opens a column's menu from the button in its header", () => {
    const opened: ColumnMenuTarget[] = [];
    const editor = read(TABLE, (target) => opened.push(target));
    const buttons = editor.view.dom.querySelectorAll<HTMLButtonElement>("th .nt-th-menu");
    expect(buttons).toHaveLength(3);
    expect(buttons[1]?.getAttribute("aria-label")).toBe("Price column options");
    buttons[1]?.click();
    expect(opened[0]).toMatchObject({
      table: tableOf(editor).pos,
      column: 1,
      name: "Price",
      numeric: true,
    });
    buttons[0]?.click();
    expect(opened[1]).toMatchObject({ column: 0, name: "Name", numeric: false });
    // Never part of the note.
    expect(editor.getMarkdown()).not.toContain("options");
  });

  it("shows which way the table was last sorted, until an edit breaks the order", () => {
    const editor = read();
    // Price happens to run high to low, but nobody sorted it: no order is shown.
    expect(editor.view.dom.querySelector(".nt-th-sorted")).toBeNull();
    editor.commands.sortTable(tableOf(editor).pos, 1, "asc");
    const arrow = editor.view.dom.querySelector(".nt-th-sorted");
    expect(arrow?.getAttribute("aria-label")).toBe("Sorted low to high");
    expect(arrow?.closest("th")?.textContent).toContain("Price");
    // 30 becomes 99,930: out of order now.
    caretIn(editor, "30");
    editor.commands.insertContent("999");
    expect(editor.view.dom.querySelector(".nt-th-sorted")).toBeNull();
  });

  it("sets numbers right, header included", () => {
    const editor = read();
    const right = [...editor.view.dom.querySelectorAll(".nt-num")].map((el) => el.textContent);
    expect(right.slice(0, 3)).toEqual(["Price", "$1,200", "30"]);
    expect(editor.view.dom.querySelector("td.nt-num")?.closest("tbody")).not.toBeNull();
  });

  it("puts the count and each column's sum in the footer, and lets a column show another figure", () => {
    const editor = read();
    const { pos } = tableOf(editor);
    expect(text(editor, ".nt-table-count")).toBe("5 rows");
    expect(text(editor, ".nt-table-figures")).toContain("Sum1,236.5");
    expect(calcOf(editor.state, pos, "Price", true)).toBe("sum");
    editor.commands.setColumnCalc(pos, "Price", "max");
    expect(text(editor, ".nt-table-figures")).toContain("Max1,200");
    editor.commands.setColumnCalc(pos, "Price", "none");
    expect(text(editor, ".nt-table-figures")).not.toMatch(/Sum|Max/);
    // The choice follows the table through edits above it, and is never in the note.
    editor.commands.insertContentAt(1, "More ");
    expect(calcOf(editor.state, tableOf(editor).pos, "Price", true)).toBe("none");
    expect(editor.getMarkdown()).not.toMatch(/rows|Max/);
  });

  it("keeps the footer's choice and the filter when the table is sorted", () => {
    const editor = read();
    editor.commands.setColumnCalc(tableOf(editor).pos, "Price", "avg");
    editor.commands.setTableFilter(tableOf(editor).pos, "i");
    editor.commands.sortTable(tableOf(editor).pos, 1, "asc");
    const { pos } = tableOf(editor);
    expect(calcOf(editor.state, pos, "Price", true)).toBe("avg");
    expect(tableFilterKey.getState(editor.state)?.pos).toBe(pos);
  });

  it("filters from the strip: counts, marks the words, and says when nothing matches", () => {
    const editor = read();
    const dom = editor.view.dom;
    const input = dom.querySelector<HTMLInputElement>(".nt-table-filter input");
    if (!input) throw new Error("no filter");
    input.value = "fig";
    input.dispatchEvent(new Event("input"));
    expect(dom.querySelectorAll("tr.nt-row-hidden")).toHaveLength(4);
    expect(text(editor, ".nt-table-count")).toBe("1 of 5 rows");
    expect(dom.querySelector(".nt-table-nomatch")?.hasAttribute("hidden")).toBe(true);
    expect(text(editor, ".nt-table-figures")).toContain("Sum4.5");
    expect([...dom.querySelectorAll(".nt-table-match")].map((el) => el.textContent)).toEqual([
      "Fig",
      "fig",
    ]);
    expect(dom.querySelector(".nt-table")?.hasAttribute("data-filtering")).toBe(true);
    input.value = "tolkien";
    input.dispatchEvent(new Event("input"));
    expect(text(editor, ".nt-table-nomatch")).toContain("No rows match “tolkien”.");
    expect(dom.querySelector(".nt-table-nomatch")?.hasAttribute("hidden")).toBe(false);
    // Nothing to add up.
    expect(dom.querySelector(".nt-table-figures")?.classList).toContain("nt-table-figures-empty");
    expect(editor.getMarkdown()).not.toMatch(/rows|Sum|tolkien/);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(dom.querySelectorAll("tr.nt-row-hidden")).toHaveLength(0);
    expect(dom.querySelector(".nt-table-nomatch")?.hasAttribute("hidden")).toBe(true);
    expect(text(editor, ".nt-table-count")).toBe("5 rows");
  });

  it("knows when you are working in the table", () => {
    const editor = read();
    const table = () => editor.view.dom.querySelector(".nt-table");
    caretIn(editor, "Intro");
    expect(table()?.hasAttribute("data-active")).toBe(false);
    caretIn(editor, "ripe");
    expect(table()?.hasAttribute("data-active")).toBe(true);
  });

  it("shows the average, not the sum, under a column of percentages", () => {
    const editor = read("| Step | Drop-off |\n| --- | --- |\n| A | 3% |\n| B | 33% |");
    expect(text(editor, ".nt-table-figures")).toContain("Avg18");
    const opened: ColumnMenuTarget[] = [];
    const withMenu = read("| Step | Drop-off |\n| --- | --- |\n| A | 3% |", (t) => opened.push(t));
    withMenu.view.dom.querySelectorAll<HTMLButtonElement>(".nt-th-menu")[1]?.click();
    expect(opened[0]?.percent).toBe(true);
  });

  it("has a count but no figures without a column of numbers", () => {
    const editor = read("| A | B |\n| --- | --- |\n| x | y |");
    expect(text(editor, ".nt-table-count")).toBe("1 row");
    expect(editor.view.dom.querySelector(".nt-table-figures")?.classList).toContain(
      "nt-table-figures-empty",
    );
  });

  it("puts the sorted arrow right after the column's name, not in its text", () => {
    const editor = read();
    editor.commands.sortTable(tableOf(editor).pos, 1, "desc");
    const arrow = editor.view.dom.querySelector(".nt-th-sorted");
    expect(arrow?.previousSibling?.textContent).toBe("Price");
    expect(tableOf(editor).node.child(0).child(1).textContent).toBe("Price");
  });

  it("only redraws its footer when what it shows changed", () => {
    const editor = read();
    const before = editor.view.dom.querySelector(".nt-table-figures");
    caretIn(editor, "Intro");
    caretIn(editor, "ripe");
    expect(editor.view.dom.querySelector(".nt-table-figures")).toBe(before);
    editor.commands.setColumnCalc(tableOf(editor).pos, "Price", "avg");
    expect(editor.view.dom.querySelector(".nt-table-figures")).not.toBe(before);
  });

  it("adds rows and columns, and deletes columns, as undoable edits", () => {
    const editor = read();
    const before = editor.getMarkdown();
    const pos = () => tableOf(editor).pos;
    expect(addRow(editor, pos())).toBe(true);
    expect(tableOf(editor).node.childCount).toBe(7);
    // The caret waits in the new row's first cell.
    expect(tableAt(editor.state)).toMatchObject({ row: 6, column: 0 });
    expect(addColumn(editor, pos(), 0, "right")).toBe(true);
    expect(tableOf(editor).node.child(0).childCount).toBe(4);
    expect(tableAt(editor.state)).toMatchObject({ row: 0, column: 1 });
    expect(addColumn(editor, pos(), 0, "left")).toBe(true);
    expect(column(editor, 1)[0]).toBe("Name");
    expect(tableAt(editor.state)).toMatchObject({ row: 0, column: 0 });
    expect(deleteColumn(editor, pos(), 0)).toBe(true);
    expect(deleteColumn(editor, pos(), 0)).toBe(true);
    expect(column(editor, 0)[0]).toBe("");
    for (let i = 0; i < 6 && editor.getMarkdown() !== before; i++) editor.commands.undo();
    expect(editor.getMarkdown()).toBe(before);
  });

  it("adds a row from the plus at the start of the sums row", () => {
    const editor = read();
    const button = editor.view.dom.querySelector<HTMLButtonElement>(".nt-table-addrow");
    expect(button?.closest("td")?.cellIndex).toBe(0);
    expect(button?.closest("tr")?.textContent).toContain("Sum");
    button?.click();
    expect(tableOf(editor).node.childCount).toBe(7);
    expect(tableAt(editor.state)).toMatchObject({ row: 6, column: 0 });
  });

  it("takes the table with its last column", () => {
    const editor = read("Intro\n\n| A |\n| --- |\n| x |");
    expect(deleteColumn(editor, tableOf(editor).pos, 0)).toBe(true);
    expect(tableOf.bind(null, editor)).toThrow();
  });
});

describe("making a table", () => {
  it("reads a typed header row", () => {
    expect(typedHeader("| Name | Price |")).toEqual(["Name", "Price"]);
    expect(typedHeader("|Name|")).toEqual(["Name"]);
    expect(typedHeader("| --- | :-: |")).toBeNull();
    expect(typedHeader("a | b")).toBeNull();
    expect(typedHeader("||")).toBeNull();
  });

  it("turns a typed header row into a table on Enter", () => {
    const editor = read("| Name | Price |");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(editor.getMarkdown()).toMatch(/\| Name \| Price \|\n\| -+ \| -+ \|\n\| +\| +\|/);
    // The caret is in the first empty cell, ready to type.
    expect(tableAt(editor.state)).toMatchObject({ row: 1, column: 0 });
  });

  it("leaves Enter alone on other lines", () => {
    const editor = read("Price | 3");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(tableOf.bind(null, editor)).toThrow();
  });

  it("inserts a 3 by 3 table with a header, but not inside another table", () => {
    const editor = read("Intro");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(editor.commands.insertNoteTable()).toBe(true);
    const { node } = tableOf(editor);
    expect(node.childCount).toBe(3);
    expect(node.child(0).childCount).toBe(3);
    expect(node.child(0).child(0).type.name).toBe("tableHeader");
    expect(editor.commands.insertNoteTable()).toBe(false);
    // Its empty header cells say what they are for.
    const placeholders = [...editor.view.dom.querySelectorAll(".nt-th-empty")].map((el) =>
      el.getAttribute("data-placeholder"),
    );
    expect(placeholders).toEqual(["Column 1", "Column 2", "Column 3"]);
  });

  it("hints that Enter makes a table at the end of a typed header row", () => {
    const editor = read("| Item | Who |");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(text(editor, ".nt-table-hint")).toContain("makes a table");
    editor.commands.setTextSelection(2);
    expect(editor.view.dom.querySelector(".nt-table-hint")).toBeNull();
    expect(editor.getMarkdown()).not.toContain("makes a table");
  });
});
