/// <reference types="node" />
/**
 * Cross-check between the editor and the Rust `cilica-notedoc` crate (the CRDT spike).
 *
 * Both sides read the Markdown fixtures in `crates/notedoc/tests/fixtures/` and write what they
 * produce into `fixtures/golden/` when run with `NOTEDOC_BLESS=1`:
 *   - `<name>.editor.json` + `<name>.editor.ybin`: this file, from the real editor schema;
 *   - `<name>.rust.json` + `<name>.rust.ybin`: the crate's `tests/fixtures.rs`.
 * Without the variable each side checks its own golden is current and that the other side's
 * matches: the same ProseMirror JSON, the same Yjs structure (`default` XmlFragment, dumped
 * canonically), the same Markdown, and that a Rust-built Yjs update opens here and serialises to
 * the Markdown Rust wrote.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Editor, type JSONContent } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { createMockBackend } from "@/ipc/mock";
import { noteExtensions } from "./extensions";

const CRATE = path.resolve(import.meta.dirname, "../../../../../../crates/notedoc/tests");
const FIXTURES = path.join(CRATE, "fixtures");
const GOLDEN = path.join(FIXTURES, "golden");
const BLESS = process.env.NOTEDOC_BLESS === "1";
/** The XmlFragment TipTap's Collaboration extension binds to by default (`field: "default"`). */
const FIELD = "default";
/** Fixed so blessed `.ybin` files are reproducible; never reuse a client ID for live editing. */
const CLIENT_ID = 1;

interface Golden {
  pm: JSONContent;
  ydoc: unknown[];
  markdown: string;
  markdownFromY: string;
  /** The editor's Markdown read back and written again: what a second save writes. */
  markdownTwice: string;
}

type Dumped =
  | { element: string; attrs: Record<string, unknown>; children: Dumped[] }
  | { text: { insert: unknown; attributes?: Record<string, unknown> }[] };

/** Recursively sorts object keys so dumps compare and diff stably. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sorted((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** The canonical dump both sides produce for a fragment: elements, attributes and text deltas. */
function dump(parent: Y.XmlFragment | Y.XmlElement): Dumped[] {
  return parent.toArray().flatMap((child): Dumped[] => {
    if (child instanceof Y.XmlText) {
      const ops = child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[];
      return [
        {
          text: ops.map((op) =>
            op.attributes && Object.keys(op.attributes).length > 0
              ? { insert: op.insert, attributes: sorted(op.attributes) as Record<string, unknown> }
              : { insert: op.insert },
          ),
        },
      ];
    }
    if (child instanceof Y.XmlElement) {
      return [
        {
          element: child.nodeName,
          attrs: sorted(child.getAttributes()) as Record<string, unknown>,
          children: dump(child),
        },
      ];
    }
    return [];
  });
}

/** What the editor makes of a fixture, and of the Yjs document it binds to. */
function editorGolden(markdown: string): { golden: Golden; update: Uint8Array } {
  const editor = new Editor({
    extensions: noteExtensions(),
    content: markdown,
    contentType: "markdown",
  });
  const ydoc = new Y.Doc();
  ydoc.clientID = CLIENT_ID;
  const fragment = ydoc.getXmlFragment(FIELD);
  prosemirrorToYXmlFragment(editor.state.doc, fragment);
  // Dumped before reading back: y-prosemirror deletes content the schema rejects as it reads.
  const ydump = dump(fragment);
  const update = Y.encodeStateAsUpdate(ydoc);
  const fromY = yXmlFragmentToProseMirrorRootNode(fragment, editor.schema);
  const again = new Editor({
    extensions: noteExtensions(),
    content: editor.getMarkdown(),
    contentType: "markdown",
  });
  const golden: Golden = {
    pm: editor.getJSON(),
    ydoc: ydump,
    markdown: editor.getMarkdown(),
    markdownFromY: editor.markdown?.serialize(fromY.toJSON()) ?? "",
    markdownTwice: again.getMarkdown(),
  };
  again.destroy();
  editor.destroy();
  return { golden, update };
}

/** Opens a Yjs update in a fresh document and serialises it the way the editor would. */
function markdownOfUpdate(update: Uint8Array): { pm: JSONContent; markdown: string } {
  const editor = new Editor({ extensions: noteExtensions() });
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  const node = yXmlFragmentToProseMirrorRootNode(ydoc.getXmlFragment(FIELD), editor.schema);
  const markdown = editor.markdown?.serialize(node.toJSON()) ?? "";
  editor.destroy();
  return { pm: node.toJSON() as JSONContent, markdown };
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const writeJson = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(sorted(value), null, 2)}\n`);

/** Blessing also refreshes the seed notes the mock backend ships, as a realistic corpus. */
async function blessSeedFixtures() {
  const mock = createMockBackend({ latencyMs: 0 });
  for (const summary of await mock.commands.listNotes()) {
    const note = await mock.commands.getNote(summary.id);
    if (!note.body_md.trim()) continue;
    const slug = note.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    writeFileSync(path.join(FIXTURES, `seed-${slug}.md`), note.body_md);
  }
  mock.dispose?.();
}

/**
 * Fixtures where the crate is known to differ from the editor: `inline-images` on purpose, and
 * `divergent-*` where marked and CommonMark read unusual Markdown differently. See the crate's
 * `KNOWN_DIFFERENCES` and docs/sync/notedoc-spike.md.
 */
const isKnownDifference = (name: string) =>
  name === "inline-images" || name.startsWith("divergent-");

const fixtures = () =>
  readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .sort();

describe("notedoc cross-check with the Rust crate", () => {
  if (BLESS) {
    it("blesses the editor goldens", async () => {
      await blessSeedFixtures();
      for (const name of fixtures()) {
        const { golden, update } = editorGolden(
          readFileSync(path.join(FIXTURES, `${name}.md`), "utf8"),
        );
        writeJson(path.join(GOLDEN, `${name}.editor.json`), golden);
        writeFileSync(path.join(GOLDEN, `${name}.editor.ybin`), update);
      }
    });
    return;
  }

  it.each(fixtures())("%s: the editor golden is current", (name) => {
    const { golden } = editorGolden(readFileSync(path.join(FIXTURES, `${name}.md`), "utf8"));
    expect(sorted(golden)).toEqual(readJson(path.join(GOLDEN, `${name}.editor.json`)));
  });

  it.each(fixtures().filter((n) => !isKnownDifference(n)))(
    "%s: Rust builds the same document and Markdown",
    (name) => {
      const rustFile = path.join(GOLDEN, `${name}.rust.json`);
      expect(existsSync(rustFile), "run the crate's tests with NOTEDOC_BLESS=1").toBe(true);
      const rust = readJson<Golden>(rustFile);
      const { golden } = editorGolden(readFileSync(path.join(FIXTURES, `${name}.md`), "utf8"));
      expect(rust.pm).toEqual(sorted(golden.pm));
      expect(rust.ydoc).toEqual(sorted(golden.ydoc));
      expect(rust.markdownFromY).toBe(golden.markdownFromY);
    },
  );

  it.each(fixtures())("%s: a Rust-built Yjs update opens here unchanged", (name) => {
    const rust = readJson<Golden>(path.join(GOLDEN, `${name}.rust.json`));
    const update = new Uint8Array(readFileSync(path.join(GOLDEN, `${name}.rust.ybin`)));
    const opened = markdownOfUpdate(update);
    expect(opened.markdown).toBe(rust.markdownFromY);
  });

  it("merges a Rust assistant edit with typing in the bound editor", () => {
    const base = new Uint8Array(readFileSync(path.join(GOLDEN, "merge.base.ybin")));
    const edit = new Uint8Array(readFileSync(path.join(GOLDEN, "merge.edit.ybin")));
    const expected = readJson<{ base: string; edited: string; merged: string }>(
      path.join(GOLDEN, "merge.rust.json"),
    );
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, base);
    const editor = new Editor({
      extensions: [...noteExtensions(), Collaboration.configure({ document: ydoc, field: FIELD })],
    });
    expect(editor.getMarkdown()).toBe(expected.base);
    // Type at the end of the first paragraph while the assistant's edit is in flight.
    const firstParagraphEnd = editor.state.doc.child(0).nodeSize - 1;
    editor.chain().setTextSelection(firstParagraphEnd).insertContent(" typed").run();
    Y.applyUpdate(ydoc, edit);
    expect(editor.getMarkdown()).toBe(expected.merged);
    editor.destroy();
  });
});
