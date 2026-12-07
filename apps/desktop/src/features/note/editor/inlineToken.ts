/**
 * What every inline token in a note shares: `[[links]]`, moments (`[22:48]`) and due dates
 * (`[due 2026-12-08]`).
 *
 * A token is an inline atom that writes back exactly the Markdown it came from, so the
 * serializer never escapes its brackets. Typing its closing bracket or pasting it turns the text
 * into a token. Backspace right after one opens it back up as text, minus its last bracket. The
 * left arrow into one from its right (or the right arrow from its left) opens it up with the caret
 * just inside its brackets; moving the caret out of that text turns it back into a token.
 */
import { InputRule, type NodeConfig, PasteRule } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";

export interface InlineTokenSpec<A> {
  /** The node's name, also the Markdown token's. */
  name: string;
  /** The token's Markdown. */
  markdown: (attrs: A) => string;
  /** The token at the very start of `src`: its Markdown and attributes. */
  match: (src: string) => { raw: string; attrs: A } | null;
  /** Where a token could start in `src` (the Markdown tokenizer skips ahead to it), or -1. */
  start: (src: string) => number;
  /** A token typed at the end of the text before the caret. */
  typed: RegExp;
  /** Every token in pasted text (global). */
  pasted: RegExp;
  /** How many characters open the token (`[[`, `[`), after any prefix such as `!`. */
  open: (markdown: string) => number;
  /** How many characters close it (`]]`, `]`). */
  close: number;
}

/** Tokens just typed or pasted, so their node view can spring them in (loaded ones don't). */
const fresh = new WeakSet<PMNode>();

/** True once for a token that was just typed or pasted. */
export function takeFresh(node: PMNode): boolean {
  return fresh.delete(node);
}

/** The whole of `text` as one token, or null. */
function exactly<A>(spec: InlineTokenSpec<A>, text: string): A | null {
  const m = spec.match(text);
  return m && m.raw === text ? m.attrs : null;
}

/** The Markdown, input, paste and keyboard parts of a token node; spread into `Node.create`. */
export function inlineToken<A, O = unknown>(spec: InlineTokenSpec<A>): Partial<NodeConfig<O>> {
  // The range of a token opened up by the arrow keys, until the caret leaves it.
  const expandedKey = new PluginKey<{ from: number; to: number } | null>(`${spec.name}Expanded`);
  const markdownOf = (attrs: unknown) => spec.markdown(attrs as A);

  return {
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,

    renderText: ({ node }) => markdownOf(node.attrs),

    markdownTokenName: spec.name,
    markdownTokenizer: {
      name: spec.name,
      level: "inline",
      start: (src: string) => spec.start(src),
      tokenize: (src: string) => {
        const m = spec.match(src);
        return m ? { type: spec.name, raw: m.raw, attrs: m.attrs } : undefined;
      },
    },
    parseMarkdown: (token, helpers) =>
      helpers.createNode(spec.name, token.attrs as Record<string, unknown>),
    renderMarkdown: (node) => markdownOf(node.attrs),

    addInputRules() {
      return [
        new InputRule({
          find: spec.typed,
          handler: ({ state, range, match }) => {
            const attrs = exactly(spec, match[0]);
            if (!attrs) return null;
            const node = this.type.create(attrs);
            fresh.add(node);
            state.tr.replaceWith(range.from, range.to, node);
          },
        }),
      ];
    },

    addPasteRules() {
      return [
        new PasteRule({
          find: spec.pasted,
          handler: ({ state, range, match }) => {
            const attrs = exactly(spec, match[0]);
            if (!attrs) return null;
            const node = this.type.create(attrs);
            fresh.add(node);
            state.tr.replaceWith(range.from, range.to, node);
          },
        }),
      ];
    },

    addProseMirrorPlugins() {
      const type = this.type;
      return [
        new Plugin<{ from: number; to: number } | null>({
          key: expandedKey,
          state: {
            init: () => null,
            apply: (tr, value) => {
              const meta = tr.getMeta(expandedKey) as
                | { from: number; to: number }
                | null
                | undefined;
              if (meta !== undefined) return meta;
              if (!value) return null;
              const from = tr.mapping.map(value.from, -1);
              const to = tr.mapping.map(value.to, 1);
              return from < to ? { from, to } : null;
            },
          },
          // Once the caret is outside the opened text, turn it back into a token if it still is one.
          appendTransaction: (_trs, _old, state) => {
            const range = expandedKey.getState(state);
            if (!range) return null;
            const { from, to } = state.selection;
            if (from > range.from && to < range.to) return null;
            const tr = state.tr.setMeta(expandedKey, null);
            const attrs = exactly(spec, state.doc.textBetween(range.from, range.to, "\n"));
            if (attrs) tr.replaceWith(range.from, range.to, type.create(attrs));
            return tr;
          },
        }),
      ];
    },

    addKeyboardShortcuts() {
      const expand = (side: "before" | "after") => {
        const { state, view } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const node = side === "before" ? selection.$from.nodeBefore : selection.$from.nodeAfter;
        if (node?.type !== this.type) return false;
        const text = markdownOf(node.attrs);
        const from = side === "before" ? selection.from - node.nodeSize : selection.from;
        const tr = state.tr.replaceWith(from, from + node.nodeSize, state.schema.text(text));
        // Land just inside the brackets: before the closing ones from the right, after the
        // opening ones from the left.
        const caret = side === "before" ? from + text.length - spec.close : from + spec.open(text);
        tr.setSelection(TextSelection.create(tr.doc, caret));
        tr.setMeta(expandedKey, { from, to: from + text.length });
        view.dispatch(tr);
        return true;
      };
      // Backspace right after a token opens it, minus its last bracket.
      const backspace = () => {
        const { selection } = this.editor.state;
        if (!selection.empty) return false;
        const before = selection.$from.nodeBefore;
        if (before?.type !== this.type) return false;
        const from = selection.from - before.nodeSize;
        return this.editor.commands.insertContentAt(
          { from, to: selection.from },
          { type: "text", text: markdownOf(before.attrs).slice(0, -1) },
        );
      };
      const fromRight = () => expand("before");
      const fromLeft = () => expand("after");
      return { ArrowLeft: fromRight, ArrowRight: fromLeft, Backspace: backspace };
    },
  };
}
