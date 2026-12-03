/**
 * The note editor's schema. A note's body is a Yjs document the editor binds to (the
 * Collaboration extension, see `../noteDoc.ts`) and Rust derives Markdown from it with the same
 * rules (crates/notedoc, cross-checked in notedoc.test.ts), so every node and mark here must
 * round-trip through @tiptap/markdown (see markdown.test.ts): headings 1–6, bold, italic,
 * strikethrough, superscript `^x^`, subscript `~x~`, inline code, links, images, quotes, rules, bullet / numbered / task lists,
 * tables (with a view-only row filter, sorting and column sums), fenced code blocks with syntax
 * colouring, `$inline$` and `$$block$$` equations, and Obsidian's `[[links]]` and `#tags`.
 */
import type { AnyExtension, NodeViewRenderer } from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import Collaboration from "@tiptap/extension-collaboration";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import Typography from "@tiptap/extension-typography";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { common, createLowlight } from "lowlight";
import type * as Y from "yjs";
import { FRAGMENT } from "../noteDoc";
import { NoteParagraph, NoteTable } from "./blockImages";
import { BlockMove } from "./blockMove";
import { FindInNote } from "./findInNote";
import { NoteImage } from "./image";
import { ImageInput, type ImageSaver } from "./imageInput";
import { Indent } from "./indent";
import {
  type InlineLinkHandlers,
  InlineLinkHintExtension,
  type InlineLinkMatcher,
} from "./inlineLinkHint";
import { MarkdownPaste, TaskShortcut } from "./markdownInput";
import { MathBlock, MathEscape, type MathHandlers, MathInline } from "./math";
import { Subscript, Superscript } from "./scripts";
import { StreamHighlight } from "./streamHighlight";
import { type OnWordEnd, SwearWatch } from "./swearWatch";
import { TableSelection } from "./tableSelection";
import { type OnColumnMenu, TableTools } from "./tableTools";
import { Tags } from "./tags";
import { WikiLink, type WikiLinkOptions } from "./wikiLink";
import { type SuggestHandlers, WikiSuggest } from "./wikiSuggest";

const lowlight = createLowlight(common);

export interface NoteExtensionOptions {
  placeholder?: string;
  onWordEnd?: OnWordEnd;
  /** How `[[links]]` resolve and open. Without it links still round-trip, unstyled. */
  links?: Partial<WikiLinkOptions>;
  /** Who renders `[[` suggestions. */
  suggest?: () => SuggestHandlers | null;
  onOpenTag?: (tag: string) => void;
  /** Offer to link a note title as soon as you finish typing it. Off without a matcher. */
  linkHint?: { match: InlineLinkMatcher; handlers: () => InlineLinkHandlers | null };
  /** Who opens the equation editor. Without it equations still draw and round-trip. */
  math?: () => MathHandlers | null;
  /** Who opens a table column's menu (the button in its header). */
  tableMenu?: () => OnColumnMenu;
  /** Saves pasted, dropped and web images as attachments. Without it they stay as they came. */
  images?: { saver: () => ImageSaver | null; view: NodeViewRenderer | null };
  /**
   * The note's Yjs document to bind to. Its undo replaces the editor's own, and only undoes
   * this editor's changes, never ones that came from elsewhere.
   */
  document?: Y.Doc;
}

export function noteExtensions(options: NoteExtensionOptions = {}): AnyExtension[] {
  const bound = options.document
    ? [Collaboration.configure({ document: options.document, field: FRAGMENT })]
    : [];
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      // Replaced below by the one that saves its indent and reads an image on its line as a block.
      paragraph: false,
      // Replaced below by the block that colours its code.
      codeBlock: false,
      // Markdown has no underline; keep the schema to what the file format can store.
      underline: false,
      link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: "https" },
      trailingNode: false,
      // Bound to a Yjs document, undo comes from the Collaboration extension.
      ...(options.document ? { undoRedo: false as const } : {}),
      // Where a dragged image or file will land.
      dropcursor: { class: "nt-dropcursor", color: false, width: 2 },
      // Code is not prose: Check spelling leaves it alone.
      code: { HTMLAttributes: { spellcheck: "false" } },
    }),
    NoteParagraph,
    CodeBlockLowlight.configure({
      lowlight,
      defaultLanguage: null,
      HTMLAttributes: { spellcheck: "false" },
      // Tab and Shift+Tab indent and outdent code instead of leaving the note.
      enableTabIndentation: true,
    }),
    // Dashes, ellipses and arrows as you type (Backspace straight after puts the characters back).
    // Code is left alone. Curly quotes are off: titles in `[[links]]` and search match straight
    // quotes. The rest of the rules turn ordinary text, such as "(c)" in a list, into symbols.
    Typography.configure({
      openDoubleQuote: false,
      closeDoubleQuote: false,
      openSingleQuote: false,
      closeSingleQuote: false,
      copyright: false,
      trademark: false,
      servicemark: false,
      registeredTrademark: false,
      oneHalf: false,
      oneQuarter: false,
      threeQuarters: false,
      plusMinus: false,
      notEqual: false,
      laquo: false,
      raquo: false,
      multiplication: false,
      // `^2^` is superscript in a note; these would eat the first caret.
      superscriptTwo: false,
      superscriptThree: false,
    }),
    BlockMove,
    Indent,
    Superscript,
    Subscript,
    MathInline.configure({ handlers: options.math ?? (() => null) }),
    MathBlock.configure({ handlers: options.math ?? (() => null) }),
    MathEscape,
    NoteImage.configure({ view: options.images?.view ?? null }),
    ImageInput.configure({ saver: options.images?.saver ?? (() => null) }),
    TaskList,
    TaskItem.configure({ nested: true }),
    // The table, drawn with its filter and sums (tableView.ts), reading an image in a cell as a
    // block (blockImages.ts).
    TableKit.configure({ table: false }),
    NoteTable.configure({ resizable: false }),
    // Keeps a selection dragged into, out of or across a table.
    TableSelection,
    // Filter, sort and sum up a table (the filter is a view only).
    TableTools.configure({ onColumnMenu: options.tableMenu ?? (() => null) }),
    Markdown.configure({ indentation: { style: "space", size: 2 } }),
    Placeholder.configure({ placeholder: options.placeholder ?? "Start writing" }),
    MarkdownPaste,
    TaskShortcut,
    FindInNote,
    StreamHighlight,
    SwearWatch.configure({ onWordEnd: options.onWordEnd ?? null }),
    WikiLink.configure(options.links ?? {}),
    WikiSuggest.configure({ handlers: options.suggest ?? (() => null) }),
    Tags.configure({ onOpen: options.onOpenTag ?? null }),
    InlineLinkHintExtension.configure({
      match: options.linkHint?.match ?? null,
      handlers: options.linkHint?.handlers ?? (() => null),
    }),
    ...bound,
  ];
}
