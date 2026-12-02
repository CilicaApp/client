import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { afterEach, describe, expect, it } from "vitest";
import { noteExtensions } from "./extensions";

const NOTE = [
  "Intro words",
  "",
  "| Name | Price |",
  "| --- | --- |",
  "| Pear | 12 |",
  "| | |",
  "| Fig | 4 |",
  "",
  "After text",
].join("\n");

let editor: Editor;
afterEach(() => editor?.destroy());

function read(): Editor {
  editor = new Editor({ extensions: noteExtensions({}), content: NOTE, contentType: "markdown" });
  return editor;
}

/** Where the text of the n-th textblock reading `text` starts. */
function startOf(text: string, nth = 0): number {
  const found: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) found.push(pos + 1);
  });
  const at = found[nth];
  if (at === undefined) throw new Error(`no "${text}"`);
  return at;
}

function select(anchor: number, head: number) {
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, anchor, head)),
  );
}

describe("a selection running into or out of a table", () => {
  it("is kept when it ends at the start of a cell", () => {
    read();
    const from = startOf("Intro words") + 2;
    select(from, startOf("Fig"));
    const { selection } = editor.state;
    expect(selection.from).toBe(from);
    // It ends at the end of the text before Fig, past the empty row.
    expect(editor.state.doc.textBetween(selection.from, selection.to, "|")).toBe(
      "tro words|Name|Price|Pear|12",
    );
  });

  it("is kept when dragged upwards, keeping where it started", () => {
    read();
    const anchor = startOf("Fig");
    const head = startOf("Intro words") + 2;
    select(anchor, head);
    expect(editor.state.selection.head).toBe(head);
    expect(editor.state.selection.to).toBeGreaterThan(startOf("Name"));
  });

  it("is kept when it runs from a cell out past the table", () => {
    read();
    const from = startOf("Fig") + 1;
    select(from, startOf("After text"));
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBeGreaterThan(from + 1);
  });

  it("leaves a selection that ends inside a cell's text alone", () => {
    read();
    const from = startOf("Intro words");
    const to = startOf("Pear") + 2;
    select(from, to);
    expect([editor.state.selection.from, editor.state.selection.to]).toEqual([from, to]);
  });

  it("can be deleted", () => {
    read();
    select(startOf("Intro words") + 2, startOf("Fig"));
    editor.commands.deleteSelection();
    expect(editor.state.doc.textContent).toContain("In");
    expect(editor.state.doc.textContent).toContain("Fig");
    expect(editor.state.doc.textContent).not.toContain("Pear");
  });
});

describe("selecting a whole table", () => {
  function tables(): number {
    let count = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "table") count++;
    });
    return count;
  }

  it("selects every cell when the text runs from its first cell to its last", () => {
    read();
    select(startOf("Name"), startOf("4") + 1);
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
    const cells = editor.state.selection as CellSelection;
    expect(cells.isRowSelection() && cells.isColSelection()).toBe(true);
  });

  it("selects every cell when dragged upwards too", () => {
    read();
    select(startOf("4") + 1, startOf("Name"));
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
  });

  it("leaves a selection that stops short of the last cell as text", () => {
    read();
    select(startOf("Name"), startOf("Fig") + 2);
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
  });

  it("is deleted by Backspace, table and all", () => {
    read();
    select(startOf("Name"), startOf("4") + 1);
    editor.commands.keyboardShortcut("Backspace");
    expect(tables()).toBe(0);
    expect(editor.state.doc.textContent).toBe("Intro wordsAfter text");
  });
});
