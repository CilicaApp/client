/** Typing conveniences: smart dashes, ellipses and arrows, and Tab. */
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { noteExtensions } from "./extensions";
import { normalizeMarkdown } from "./markdown";

function editorWith(markdown: string) {
  return new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
}

/** Types `text` at the end of the note one character at a time, as the keyboard would. */
function type(editor: Editor, text: string) {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
  for (const char of text) {
    const { from, to } = editor.state.selection;
    const view = editor.view;
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, from, to, char, () => view.state.tr.insertText(char, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(char, from, to));
  }
}

function press(editor: Editor, key: string, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key, shiftKey });
  return editor.view.someProp("handleKeyDown", (f) => f(editor.view, event)) ?? false;
}

const markdown = (editor: Editor) => normalizeMarkdown(editor.getMarkdown());

describe("smart typography", () => {
  it.each([
    ["Then -- later", "Then — later"],
    ["Wait...", "Wait…"],
    ["A -> B <- C", "A → B ← C"],
  ])("turns %j into %j", (typed, shown) => {
    const editor = editorWith("");
    type(editor, typed);
    expect(markdown(editor)).toBe(shown);
    editor.destroy();
  });

  it.each([
    `She said "hi" and it's fine`,
    "(c) third option",
    "1920x1080 and 1/2",
    "x != y and a << b",
  ])("leaves %j as typed", (typed) => {
    const editor = editorWith("");
    type(editor, typed);
    expect(editor.state.doc.textContent).toBe(typed);
    editor.destroy();
  });

  it("keeps superscript working", () => {
    const editor = editorWith("");
    type(editor, "E = mc^2^");
    expect(markdown(editor)).toBe("E = mc^2^");
    editor.destroy();
  });

  it("leaves code blocks alone", () => {
    const editor = editorWith("```\nx\n```");
    type(editor, " --flag ...");
    expect(editor.state.doc.textContent).toBe("x --flag ...");
    editor.destroy();
  });

  it("still makes a rule from three dashes", () => {
    const editor = editorWith("");
    type(editor, "---");
    expect(editor.state.doc.firstChild?.type.name).toBe("horizontalRule");
    editor.destroy();
  });
});

/** Puts the cursor just after the first occurrence of `text`. */
function cursorAfter(editor: Editor, text: string) {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    const found = node.isText ? (node.text?.indexOf(text) ?? -1) : -1;
    if (at < 0 && found >= 0) at = pos + found + text.length;
  });
  editor.commands.setTextSelection(at);
}

describe("Tab", () => {
  it("types a tab in a paragraph, and the indent survives saving and reopening", () => {
    const editor = editorWith("Indented\n\nItem price");
    cursorAfter(editor, "");
    expect(press(editor, "Tab")).toBe(true);
    cursorAfter(editor, "Item");
    press(editor, "Tab");
    expect(markdown(editor)).toBe("&#9;Indented\n\nItem\t price");
    const reopened = editorWith(editor.getMarkdown());
    expect(reopened.getJSON()).toEqual(editor.getJSON());
    reopened.destroy();
    editor.destroy();
  });

  it("indents every paragraph a selection touches, and Shift+Tab outdents them", () => {
    const editor = editorWith("One\n\nTwo\n\nThree");
    editor.commands.setTextSelection({ from: 2, to: 8 });
    press(editor, "Tab");
    press(editor, "Tab");
    expect(markdown(editor)).toBe("&#9;\tOne\n\n&#9;\tTwo\n\nThree");
    press(editor, "Tab", true);
    expect(markdown(editor)).toBe("&#9;One\n\n&#9;Two\n\nThree");
    editor.destroy();
  });

  it("keeps Shift+Tab in the note when there is no tab to take off", () => {
    const editor = editorWith("Plain");
    cursorAfter(editor, "Pl");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(markdown(editor)).toBe("Plain");
    editor.destroy();
  });

  it("indents a paragraph in a quote", () => {
    const editor = editorWith("> Quoted");
    cursorAfter(editor, "");
    press(editor, "Tab");
    expect(markdown(editor)).toBe("> &#9;Quoted");
    editor.destroy();
  });

  it("still nests a list item rather than typing a tab", () => {
    const editor = editorWith("- one\n- two");
    cursorAfter(editor, "two");
    press(editor, "Tab");
    expect(markdown(editor)).toBe("- one\n  - two");
    editor.destroy();
  });

  it("does not type a tab in the first list item, which cannot nest", () => {
    const editor = editorWith("- one");
    cursorAfter(editor, "one");
    press(editor, "Tab");
    expect(markdown(editor)).toBe("- one");
    editor.destroy();
  });

  it("still moves to the next table cell", () => {
    const editor = editorWith("| A | B |\n| --- | --- |\n| 1 | 2 |");
    cursorAfter(editor, "A");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("B");
    expect(editor.state.doc.textContent).not.toContain("\t");
    editor.destroy();
  });

  it("is left to the page in a heading", () => {
    const editor = editorWith("## Heading");
    cursorAfter(editor, "Head");
    expect(press(editor, "Tab")).toBe(false);
    editor.destroy();
  });

  it("indents and outdents a line of code", () => {
    const editor = editorWith("```\nreturn\n```");
    editor.commands.setTextSelection(1);
    expect(press(editor, "Tab")).toBe(true);
    expect(markdown(editor)).toBe("```\n    return\n```");
    expect(press(editor, "Tab", true)).toBe(true);
    expect(markdown(editor)).toBe("```\nreturn\n```");
    editor.destroy();
  });
});
