/**
 * Tab in ordinary text. With the cursor in a paragraph, Tab types a tab character; with a
 * selection, it indents every paragraph the selection touches by one tab. Shift+Tab takes one
 * tab off the start of those paragraphs. The paragraph here saves the indent with the note.
 *
 * Lists (nesting), tables (next cell), code blocks (their own indenting) and headings are left
 * to their own handling, and the link hint takes Tab first while it shows.
 */
import { Extension } from "@tiptap/core";
import Paragraph from "@tiptap/extension-paragraph";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

const TAB = "\t";

/**
 * Keeps a paragraph's indent: Markdown drops a line's leading spaces and tabs, or reads four of
 * them as code, so the first is written as a character reference (`&#9;`, `&#32;`) and the rest
 * follow as they are.
 */
export function keepIndent(paragraph: string): string {
  return paragraph.replace(/(^|\n)([\t ])/g, (_, start: string, space: string) =>
    space === "\t" ? `${start}&#9;` : `${start}&#32;`,
  );
}

/** The paragraph, writing its indent so it survives a save. */
export const IndentedParagraph = Paragraph.extend({
  renderMarkdown(node, helpers, context) {
    return keepIndent(this.parent?.(node, helpers, context) ?? "");
  },
});
/** Containers whose own Tab handling wins over indenting. */
const OWN_TAB = new Set(["listItem", "taskItem", "tableCell", "tableHeader"]);

/** True for a paragraph of ordinary text: not inside a list item or a table. */
function isPlain($pos: ResolvedPos): boolean {
  if ($pos.parent.type.name !== "paragraph") return false;
  for (let depth = $pos.depth - 1; depth > 0; depth--) {
    if (OWN_TAB.has($pos.node(depth).type.name)) return false;
  }
  return true;
}

/** The start of every plain paragraph the selection touches, first to last. */
function paragraphStarts(state: EditorState): number[] {
  const { from, to } = state.selection;
  const starts: number[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    if (isPlain(state.doc.resolve(pos + 1))) starts.push(pos + 1);
    return false;
  });
  return starts;
}

const startsWithTab = (paragraph: PMNode) =>
  paragraph.firstChild?.isText === true && paragraph.firstChild.text?.startsWith(TAB) === true;

/** Tab: a tab at the cursor, or one at the start of each selected paragraph. */
export function indent(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { selection } = state;
  if (selection.empty) {
    if (!isPlain(selection.$from)) return false;
    dispatch?.(state.tr.insertText(TAB).scrollIntoView());
    return true;
  }
  const starts = paragraphStarts(state);
  if (starts.length === 0) return false;
  if (!dispatch) return true;
  const tr = state.tr;
  for (const start of starts) tr.insertText(TAB, tr.mapping.map(start));
  dispatch(tr);
  return true;
}

/** Shift+Tab: one tab off the start of each paragraph the selection touches. */
export function outdent(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const starts = paragraphStarts(state);
  if (starts.length === 0) return false;
  if (!dispatch) return true;
  const tr = state.tr;
  for (const start of starts) {
    if (!startsWithTab(state.doc.resolve(start).parent)) continue;
    const at = tr.mapping.map(start);
    tr.delete(at, at + TAB.length);
  }
  // Taken even when there is no tab to remove, so Shift+Tab never jumps out of the note.
  if (tr.docChanged) dispatch(tr);
  return true;
}

export const Indent = Extension.create({
  name: "indent",

  addKeyboardShortcuts() {
    return {
      Tab: () => indent(this.editor.state, this.editor.view.dispatch),
      "Shift-Tab": () => outdent(this.editor.state, this.editor.view.dispatch),
    };
  },
});
