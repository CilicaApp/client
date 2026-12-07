/**
 * Inline tokens (`[[links]]`, moments and due dates): each is one atom in the editor, writes back
 * its own Markdown, and opens up into that Markdown from the keyboard.
 */
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { noteExtensions } from "./extensions";
import { normalizeMarkdown } from "./markdown";

let editor: Editor | null = null;
afterEach(() => editor?.destroy());

function open(markdown: string): Editor {
  editor = new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
  return editor;
}

const md = (e: Editor) => normalizeMarkdown(e.getMarkdown());
const caretAt = (e: Editor, pos: number) =>
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
/** Where the paragraph's text ends. */
const end = (e: Editor) => e.state.doc.firstChild?.nodeSize ?? 0;

/** Presses a key, as the editor's keymaps see it. */
function press(e: Editor, key: string) {
  const event = new KeyboardEvent("keydown", { key });
  e.view.someProp("handleKeyDown", (f) => f(e.view, event));
}

/** Types `text` as if from the keyboard, so input rules run. */
function type(e: Editor, text: string) {
  for (const ch of text) {
    const { from, to } = e.state.selection;
    const handled = e.view.someProp("handleTextInput", (f) =>
      f(e.view, from, to, ch, () => e.state.tr.insertText(ch, from, to)),
    );
    if (!handled) e.view.dispatch(e.state.tr.insertText(ch, from, to));
  }
}

const CASES = [
  { name: "link", markdown: "See [[Q3 planning]]", node: "wikiLink", opened: "See [[Q3 planning]" },
  { name: "moment", markdown: "Agreed [22:48]", node: "timeRef", opened: "Agreed [22:48" },
  {
    name: "due date",
    markdown: "Ship [due 2026-12-08]",
    node: "dueDate",
    opened: "Ship [due 2026-12-08",
  },
] as const;

describe.each(CASES)("$name", ({ markdown, node, opened }) => {
  it("is one atom that round-trips", () => {
    const e = open(markdown);
    const last = e.state.doc.firstChild?.lastChild;
    expect(last?.type.name).toBe(node);
    expect(md(e)).toBe(markdown);
  });

  it("opens up on Backspace, minus its last bracket", () => {
    const e = open(markdown);
    caretAt(e, end(e) - 1);
    press(e, "Backspace");
    expect(e.state.doc.textContent).toBe(opened);
    expect(e.state.doc.firstChild?.lastChild?.isText).toBe(true);
  });

  it("opens up from the arrow keys and closes again when the caret leaves", () => {
    const e = open(markdown);
    caretAt(e, end(e) - 1);
    press(e, "ArrowLeft");
    expect(e.state.doc.firstChild?.lastChild?.isText).toBe(true);
    // The caret sits just inside the closing bracket.
    const text = e.state.doc.textContent;
    expect(text.slice(0, e.state.selection.from - 1)).toBe(markdown.replace(/\]+$/, ""));
    caretAt(e, 1);
    expect(e.state.doc.firstChild?.lastChild?.type.name).toBe(node);
    expect(md(e)).toBe(markdown);
  });

  it("forms when the closing bracket is typed", () => {
    const e = open("x");
    caretAt(e, end(e) - 1);
    type(e, ` ${markdown}`);
    expect(e.state.doc.firstChild?.lastChild?.type.name).toBe(node);
  });
});

describe("moments and due dates", () => {
  it("leave links, task boxes and bad dates alone", () => {
    for (const text of [
      "A [22:48](https://x.y) link",
      "Not [due 2026-02-30] a day",
      "Not [12:99] a time",
    ]) {
      const e = open(text);
      const names: string[] = [];
      e.state.doc.descendants((n) => {
        names.push(n.type.name);
      });
      expect(names).not.toContain("timeRef");
      expect(names).not.toContain("dueDate");
      e.destroy();
    }
    editor = null;
    const item = open("- [ ] Maya: draft the email [due 2026-12-08] [31:15]");
    expect(md(item)).toBe("- [ ] Maya: draft the email [due 2026-12-08] [31:15]");
  });

  it("read times saved with escaped brackets, and save them plain", () => {
    const e = open("- Shane approved the quote \\[33:49\\]");
    const names: string[] = [];
    e.state.doc.descendants((n) => {
      names.push(n.type.name);
    });
    expect(names).toContain("timeRef");
    expect(md(e)).toBe("- Shane approved the quote [33:49]");
  });

  it("survive a reload when they sit side by side", () => {
    const text = "- [ ] Rach makes the transfer [due 2026-12-08][37:28]";
    const e = open(text);
    const names: string[] = [];
    e.state.doc.descendants((n) => {
      names.push(n.type.name);
    });
    expect(names).toEqual(expect.arrayContaining(["dueDate", "timeRef"]));
    expect(md(e)).toBe(text);
  });
});
