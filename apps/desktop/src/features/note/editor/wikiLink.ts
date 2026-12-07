/**
 * Obsidian links in the editor: `[[Title]]`, `[[Title#Heading|shown]]` and `![[Title]]` embeds.
 *
 * Each is an inline token (inlineToken.ts: it writes back its own Markdown and opens up into it
 * from the keyboard). It shows the shown text, or the title, styled by what it points at: a note,
 * a saved person, or a note not created yet.
 */
import { mergeAttributes, Node } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { splitWiki } from "@/lib/links";
import { inlineToken } from "./inlineToken";

export interface WikiLinkAttrs {
  /** The link's target as written: `Title`, `Title#Heading`, `folder/Title.md`. */
  target: string;
  alias: string | null;
  embed: boolean;
}

export type WikiLinkState = "note" | "person" | "missing";

export interface WikiLinkOptions {
  /** What the target is, for styling. */
  resolve: (target: string) => { state: WikiLinkState; preview?: string };
  /** Re-resolve every visible link when this fires (the notes list changed). */
  subscribe: (listener: () => void) => () => void;
  /** Follow the link. The click says how (⌘-click, middle-click… open it in another tab). */
  onOpen: (attrs: WikiLinkAttrs, event: MouseEvent) => void;
}

/** The Markdown for a link. */
export function wikiMarkdown({ target, alias, embed }: WikiLinkAttrs): string {
  return `${embed ? "!" : ""}[[${target}${alias !== null ? `|${alias}` : ""}]]`;
}

/** Attributes from a link's inside (`Title#Heading|shown`). */
export function wikiAttrs(inner: string, embed: boolean): WikiLinkAttrs {
  const bar = inner.indexOf("|");
  return {
    target: (bar >= 0 ? inner.slice(0, bar) : inner).replace(/\\$/, "").trim(),
    alias: bar >= 0 ? inner.slice(bar + 1) : null,
    embed,
  };
}

/** What the link shows: its alias, else the title without path or `.md` (and the heading). */
export function wikiLabel({ target, alias }: Pick<WikiLinkAttrs, "target" | "alias">): string {
  if (alias?.trim()) return alias;
  const { page, anchor } = splitWiki(target);
  const name = page.split(/[/\\]/).pop()?.replace(/\.md$/i, "") ?? page;
  const heading = anchor.replace(/^#\^?/, "");
  if (!name) return heading;
  return heading ? `${name} › ${heading}` : name;
}

const LINK = /^(!?)\[\[([^[\]\n]+?)\]\]/;

export const WikiLink = Node.create<WikiLinkOptions>({
  name: "wikiLink",
  ...inlineToken<WikiLinkAttrs, WikiLinkOptions>({
    name: "wikiLink",
    markdown: wikiMarkdown,
    match: (src) => {
      const m = LINK.exec(src);
      return m ? { raw: m[0], attrs: wikiAttrs(m[2] ?? "", m[1] === "!") } : null;
    },
    start: (src) => {
      const at = src.indexOf("[[");
      return at > 0 && src[at - 1] === "!" ? at - 1 : at;
    },
    typed: /(!?)\[\[([^[\]\n]+?)\]\]$/,
    pasted: /(!?)\[\[([^[\]\n]+?)\]\]/g,
    open: (text) => text.indexOf("[[") + 2,
    close: 2,
  }),

  addOptions() {
    return {
      resolve: () => ({ state: "missing" as const }),
      subscribe: () => () => undefined,
      onOpen: () => undefined,
    };
  },

  addAttributes() {
    return {
      target: { default: "" },
      alias: { default: null },
      embed: { default: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-wiki-target]",
        getAttrs: (el) => ({
          target: (el as HTMLElement).dataset.wikiTarget ?? "",
          alias: (el as HTMLElement).dataset.wikiAlias ?? null,
          embed: (el as HTMLElement).dataset.wikiEmbed === "true",
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as WikiLinkAttrs;
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-wiki-target": attrs.target,
        "data-wiki-alias": attrs.alias ?? undefined,
        "data-wiki-embed": String(attrs.embed),
      }),
      wikiLabel(attrs),
    ];
  },

  addNodeView() {
    const options = this.options;
    return ({ node: initial }) => {
      let node: PMNode = initial;
      const dom = document.createElement("span");
      dom.className = "nt-wikilink";
      dom.contentEditable = "false";
      const label = document.createElement("span");
      label.className = "nt-wikilink-label";
      const preview = document.createElement("span");
      preview.className = "nt-wikilink-preview";
      dom.append(label);

      const render = () => {
        const attrs = node.attrs as WikiLinkAttrs;
        const resolved = options.resolve(attrs.target);
        dom.dataset.state = resolved.state;
        dom.dataset.embed = attrs.embed ? "true" : "false";
        label.textContent = wikiLabel(attrs);
        dom.title =
          resolved.state === "missing"
            ? `${wikiLabel({ target: attrs.target, alias: null })} is not created yet. Click to create it.`
            : "";
        dom.setAttribute("role", "link");
        if (attrs.embed && resolved.preview) {
          preview.textContent = resolved.preview;
          if (!preview.isConnected) dom.append(preview);
        } else if (preview.isConnected) {
          preview.remove();
        }
      };
      render();
      const unsubscribe = options.subscribe(render);
      const open = (event: MouseEvent) => {
        if (event.button !== 0 && event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        options.onOpen(node.attrs as WikiLinkAttrs, event);
      };
      dom.addEventListener("click", open);
      // Middle-click opens the link in a tab of its own.
      dom.addEventListener("auxclick", open);
      // …without the middle button's autoscroll.
      const noAutoscroll = (event: MouseEvent) => {
        if (event.button === 1) event.preventDefault();
      };
      dom.addEventListener("mousedown", noAutoscroll);

      return {
        dom,
        update: (next: PMNode) => {
          if (next.type !== node.type) return false;
          node = next;
          render();
          return true;
        },
        selectNode: () => dom.classList.add("is-selected"),
        deselectNode: () => dom.classList.remove("is-selected"),
        ignoreMutation: () => true,
        destroy: () => {
          unsubscribe();
          dom.removeEventListener("click", open);
          dom.removeEventListener("auxclick", open);
          dom.removeEventListener("mousedown", noAutoscroll);
        },
      };
    };
  },
});
