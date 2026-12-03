import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { moveBlock } from "./blockMove";
import { noteExtensions } from "./extensions";
import { normalizeMarkdown } from "./markdown";

function editorWith(markdown: string) {
  return new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
}

/** Puts the cursor just after the first occurrence of `text` (or selects up to `to`'s end). */
function select(editor: Editor, text: string, to?: string) {
  const find = (needle: string) => {
    let found = -1;
    editor.state.doc.descendants((node, pos) => {
      if (found >= 0 || !node.isText) return;
      const at = node.text?.indexOf(needle) ?? -1;
      if (at >= 0) found = pos + at + needle.length;
    });
    if (found < 0) throw new Error(`"${needle}" is not in the note`);
    return found;
  };
  const from = find(text);
  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(editor.state.doc, from, to ? find(to) : from),
    ),
  );
}

const up = (editor: Editor) => moveBlock(editor.state, -1, editor.view.dispatch);
const down = (editor: Editor) => moveBlock(editor.state, 1, editor.view.dispatch);
const markdown = (editor: Editor) => normalizeMarkdown(editor.getMarkdown());

describe("moving blocks", () => {
  it("moves a paragraph past its neighbour and keeps the cursor in it", () => {
    const editor = editorWith("First\n\nSecond\n\nThird");
    select(editor, "Sec");
    expect(up(editor)).toBe(true);
    expect(markdown(editor)).toBe("Second\n\nFirst\n\nThird");
    expect(editor.state.selection.$from.parent.textContent).toBe("Second");
    expect(editor.state.selection.$from.parentOffset).toBe(3);
    expect(down(editor)).toBe(true);
    expect(down(editor)).toBe(true);
    expect(markdown(editor)).toBe("First\n\nThird\n\nSecond");
    editor.destroy();
  });

  it("does nothing at either end", () => {
    const editor = editorWith("First\n\nSecond");
    select(editor, "First");
    expect(up(editor)).toBe(false);
    select(editor, "Second");
    expect(down(editor)).toBe(false);
    expect(markdown(editor)).toBe("First\n\nSecond");
    editor.destroy();
  });

  it("moves a heading, a quote and a code block as whole blocks", () => {
    const editor = editorWith("## Heading\n\n> A quote\n\n```\ncode\n```");
    select(editor, "cod");
    up(editor);
    up(editor);
    expect(markdown(editor)).toBe("```\ncode\n```\n\n## Heading\n\n> A quote");
    editor.destroy();
  });

  it("moves a list item within its list, with what is nested under it", () => {
    const editor = editorWith("- one\n- two\n  - child\n- three");
    select(editor, "two");
    up(editor);
    expect(markdown(editor)).toBe("- two\n  - child\n- one\n- three");
    // The first item stays put rather than leaving the list.
    expect(up(editor)).toBe(false);
    editor.destroy();
  });

  it("moves a nested item among its own siblings only", () => {
    const editor = editorWith("- one\n  - a\n  - b\n- two");
    select(editor, "b");
    up(editor);
    expect(markdown(editor)).toBe("- one\n  - b\n  - a\n- two");
    expect(up(editor)).toBe(false);
    editor.destroy();
  });

  it("moves task items and keeps them ticked", () => {
    const editor = editorWith("- [ ] open\n- [x] done");
    select(editor, "done");
    up(editor);
    expect(markdown(editor)).toBe("- [x] done\n- [ ] open");
    editor.destroy();
  });

  it("moves several selected paragraphs together", () => {
    const editor = editorWith("Zero\n\nOne\n\nTwo\n\nThree");
    select(editor, "O", "Tw");
    down(editor);
    expect(markdown(editor)).toBe("Zero\n\nThree\n\nOne\n\nTwo");
    expect(
      editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to),
    ).toBe("neTw");
    editor.destroy();
  });

  it("moves a whole table when the cursor is in a cell", () => {
    const editor = editorWith("Before\n\n| A | B |\n| --- | --- |\n| 1 | 2 |");
    select(editor, "1");
    up(editor);
    expect(markdown(editor).startsWith("| A")).toBe(true);
    expect(markdown(editor).endsWith("Before")).toBe(true);
    editor.destroy();
  });
});
