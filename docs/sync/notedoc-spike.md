# Spike: note bodies as Yjs documents (phase 0)

The question from `docs/proposals/server-plan.md` §7 and §18: can Rust, through `yrs`, convert Markdown into the Yjs document TipTap's collaboration binding uses and back, losslessly for everything the editor supports, so that the editor can open a Rust-built document and the other way round? And can an assistant edit land as a Yjs transaction that merges with someone typing at the same time?

**Answer: yes. Go, with the changes listed at the end.** On a corpus of 42 Markdown fixtures (every node and mark, the edge cases, and every seed note the mock backend ships), the Rust crate builds the same ProseMirror JSON, the same Yjs structure and the same Markdown as the real editor, byte for byte, except in five fixtures where the difference is known and written up below. Updates built in Rust open in the editor, and updates built by the editor open in Rust. An assistant edit made in Rust merges with typing in the live, Collaboration-bound editor.

## What was built

- **`crates/notedoc`** (`cilica-notedoc`): pure Rust, no app dependencies, builds for `wasm32-unknown-unknown`. About 4,100 lines with its unit tests, plus 650 lines of integration tests.
- **`apps/desktop/src/features/note/editor/notedoc.test.ts`**: the cross-check against the editor's real schema (`noteExtensions()`), `yjs` and `@tiptap/y-tiptap` (the y-prosemirror fork TipTap 3's Collaboration extension uses), including one test with the Collaboration extension bound to a live document.
- **`crates/notedoc/tests/fixtures/*.md`**: the corpus, and `golden/` with what each side produced.

Nothing in the editor changed. Dev dependencies added to the app: `yjs`, `@tiptap/y-tiptap`, `@tiptap/extension-collaboration` (pinned to `~3.33.1` to match the other TipTap packages) and `y-protocols` (a peer dependency of `y-tiptap`).

### The crate's API

```rust
// Markdown <-> document tree (ProseMirror JSON shape)
pub fn markdown_to_node(markdown: &str) -> Node;
pub fn node_to_markdown(doc: &Node) -> String;           // what editor.getMarkdown() writes
pub fn normalize_markdown(markdown: &str) -> String;     // the app's normalizeMarkdown

// Markdown <-> Yjs
pub fn markdown_to_doc(markdown: &str) -> NoteDoc;
pub fn doc_to_markdown(doc: &NoteDoc) -> Result<String, Error>;

pub struct NoteDoc;                                       // one note body as a yrs::Doc
impl NoteDoc {
    pub fn new() -> Self;                                 // random 32-bit client ID
    pub fn with_client_id(id: u64) -> Self;
    pub fn from_markdown(markdown: &str) -> Self;
    pub fn import(markdown: &str) -> Vec<u8>;             // deterministic update, for migration
    pub fn from_update(update: &[u8]) -> Result<Self, Error>;
    pub fn to_node(&self) -> Result<Node, Error>;
    pub fn to_markdown(&self) -> Result<String, Error>;
    pub fn dump(&self) -> serde_json::Value;              // canonical structure, for tests
    pub fn encode_state_as_update(&self) -> Vec<u8>;
    pub fn state_vector(&self) -> Vec<u8>;
    pub fn encode_diff(&self, state_vector: &[u8]) -> Result<Vec<u8>, Error>;
    pub fn apply_update(&self, update: &[u8]) -> Result<(), Error>;
    pub fn set_node(&self, doc: &Node);                   // replace everything (creation only)
    pub fn apply_markdown(&self, markdown: &str) -> Result<(), Error>;   // minimal-change edit
    pub fn replace_blocks(&self, index: u32, count: u32, markdown: &str) -> Result<(), Error>;
    pub fn doc(&self) -> &yrs::Doc;
}
```

`Node`/`Mark` serialise to exactly what `editor.getJSON()` returns. `MarkdownReader` and `MarkdownWriter` are the two halves of the Markdown conversion; `schema` lists the node and mark types with their default attributes; `ydoc` documents and implements the Yjs layout.

### How the cross-check works

Each side reads the same `.md` fixtures and, when run with `NOTEDOC_BLESS=1`, writes what it produced to `fixtures/golden/`:

| File | Written by | Holds |
| --- | --- | --- |
| `<name>.editor.json`, `.editor.ybin` | `notedoc.test.ts` | `editor.getJSON()`, a canonical dump of the Yjs fragment y-prosemirror builds, `getMarkdown()`, the Markdown of the document read back from Yjs, and the Markdown after a second load and save; the editor's Yjs update |
| `<name>.rust.json`, `.rust.ybin` | `tests/fixtures.rs` | the same from the crate; the crate's Yjs update |
| `merge.*` | `tests/merge.rs` | a base document, an assistant edit as a Yjs update, and the expected merged Markdown |

Without the variable, each side checks that its own golden is current, then checks the other side's: equal ProseMirror JSON, equal Yjs dumps, equal Markdown, equal second-pass Markdown, and that the other side's `.ybin` opens and serialises to the same Markdown. The canonical dump is `{ element, attrs, children }` for elements and `{ text: [delta ops] }` for text, keys sorted, so a difference shows exactly where the structures part.

To refresh after changing the editor or the crate: `NOTEDOC_BLESS=1 bun run --cwd apps/desktop test notedoc`, then `NOTEDOC_BLESS=1 cargo test -p cilica-notedoc`, then both again without the variable. A TipTap upgrade must go through this too.

## Results

| Suite | Result |
| --- | --- |
| `cargo test -p cilica-notedoc` | 33 tests pass: unit tests, the fixture cross-check, merge properties (192 cases each; also run once at 3,000), scenarios, and the perf test |
| `notedoc.test.ts` | 137 tests pass: 47 goldens current, 42 fixtures equal to Rust (5 known differences skipped), 47 Rust updates open in the editor, and the live merge |
| `cargo clippy -p cilica-notedoc --all-targets` | clean |
| `cargo build -p cilica-notedoc --target wasm32-unknown-unknown` | builds |
| The app's whole vitest suite and `tsc` | still pass |

Beyond the per-fixture comparison, `apply_markdown_reaches_any_target` applies every fixture's Markdown to every other fixture's document (about 2,000 pairs) and checks the result equals the target exactly.

## The Yjs shape

These are the decisions the rest of the plan builds on. They are what y-prosemirror does; the crate follows it rather than choosing.

- **Fragment name: `default`.** TipTap's Collaboration extension binds to `document.getXmlFragment(field)` with `field: "default"` unless configured otherwise. One `Y.Doc` per note, one fragment per doc. The `doc` node is the fragment itself; its blocks are the fragment's children.
- **Elements are named after the node type** (`paragraph`, `heading`, `bulletList`, `orderedList`, `listItem`, `taskList`, `taskItem`, `blockquote`, `codeBlock`, `horizontalRule`, `hardBreak`, `image`, `table`, `tableRow`, `tableHeader`, `tableCell`, `wikiLink`, `mathInline`, `mathBlock`).
- **Attributes are stored as JSON values, `null`s left out.** Numbers stay numbers (`level: 2`, `start: 5`, `width: 400`), booleans stay booleans (`checked`, `embed`). Defaults that are not `null` are stored (`heading.level`, `orderedList.start`, `taskItem.checked`, `tableCell.colspan`/`rowspan`, `wikiLink.target`/`embed`, an equation's `latex`, `""` when empty); readers fill missing ones from the schema's defaults, as ProseMirror does.
- **Text:** neighbouring text nodes become one `XmlText`. Each mark is a formatting attribute whose value is the mark's full attribute object: `{ bold: {} }`, and for links all five keys, `{ link: { href, title, target: "_blank", rel: "noopener noreferrer nofollow", class: null } }`.
- **Superscript and subscript keys are hashed**: `superscript--bvwcCTfA` and `subscript--u+herLyy`. y-prosemirror suffixes any mark that does not exclude itself with a hash of its JSON, so several can overlap; ours exclude each other but not themselves. The keys are constants because the marks have no attributes. Readers strip any `--xxxxxxxx` suffix.
- **Marks on inline atoms are not stored.** y-prosemirror keeps only attributes on elements. The Markdown reader never puts marks on atoms, and the writer already closes marks around them, so nothing new is lost in practice.
- **Text offsets count UTF-16 code units** (`OffsetKind::Utf16`), as yjs does, so positions mean the same on both sides.
- **Client IDs are 32-bit**, as in yjs. yrs picks 53-bit IDs by default, which makes every v1 update about 15% larger.

## Dependencies

- **`yrs` 0.26.0**, without default features. 0.27 and 0.28 use `if let` guards, which the repo's Rust 1.94.1 does not compile. Moving up needs a toolchain bump; the API used here is stable across those versions.
- **`pulldown-cmark` 0.13.6**, without default features (no HTML renderer, no CLI). Chosen over comrak because every event carries a byte range into the source. The editor's dialect differs from CommonMark in small ways (which entities decode, the sub/superscript rule, wiki link parsing, keeping trailing spaces, HTML handling), and each of those fixes reads the raw source. Comrak's AST only gives line and column positions and costs an arena per parse. pulldown-cmark also has the GFM pieces needed (tables, task lists, strikethrough, `[[wiki links]]`), compiles to WASM with no features, and is small. What it lacks (bare-URL autolinks, the Pandoc sub/superscript rule) is about 200 lines in `markdown/inline.rs`.
- **`proptest`** (dev only) for the merge properties.

## Markdown parity

The writer is a port of `@tiptap/markdown`'s serializer and the `renderMarkdown` of each extension the note editor uses. That includes the mark-boundary algorithm (whitespace moved outside delimiters, `<strong>`/`<em>` when delimiters would cross, `\!` before `[`), entity and backslash escaping, code fences sized to the code, `^x^` falling back to `<sup>` for runs with spaces, the note image's `alt|center|400` and `<path with spaces>`, wiki links, padded GFM tables measured in UTF-16 units, 2-space list indentation (3 or 4 under numbered markers), task items, `&nbsp;` for repeated empty paragraphs, and an empty document writing `""`. It matches the editor byte for byte on every fixture, before and after `normalizeMarkdown`, including the second-pass check.

Equations (`math.ts`, fixture `math`) are `mathInline` and `mathBlock` atoms holding their LaTeX. They are written as `$…$` (one line, trimmed, nothing for an empty one) and `$$`, the LaTeX, `$$` on their own lines, and a plain `$` that would read back as an equation is written `\$` (`MathEscape`: one that opens an inline equation, and every `$` in a `$$` run, judged within its own text node). A paragraph keeps its indent (`keepIndent` in `indent.ts`, fixture `indent`): the first space or tab of each of its lines is written `&#32;` or `&#9;`, and those read back as the space or tab.

Reading equations follows the editor's marked tokenizers, not a regular expression over the text, because where marked meets a `$` decides what it is. `markdown/math.rs` finds them before the real parse and masks them so pulldown-cmark cannot read LaTeX as Markdown (`a_1 * b_2`):

- A block starts at the start of any paragraph line, inside its blockquote or list item, and runs to the first line `$$` ends; it may hold blank lines and list-like lines. It is masked as an HTML comment block, which ends the paragraph above it as marked does. marked also looks for one from a paragraph's second character, so `a$$x$$` is a paragraph `a` and an equation; that is mirrored outside list items.
- An inline equation follows Pandoc's rules (no space inside the dollars; a body starting with a digit may not be followed by one, so "$5 and $10" is text; `\$` is a dollar). marked tries one at every `$` where a token starts, and at any other `$` not right after a `$`, so `$$x$` at the start of a paragraph is `$` and an equation but in the middle of a sentence it is text. Code, a link's target, a bare URL, a sub- or superscript and an HTML element (`<span>$x$</span>`, which TipTap reads as HTML) keep their dollars; an equation stays inside the emphasis, link text or table cell it starts in. It is masked by replacing its LaTeX with `x`s of the same length.
- Marks never land on an equation (as with every atom), so `**$x$**` reads as the equation alone, as in the editor.

The reader matches the editor on everything the editor writes (each fixture's editor output is read back and written again, and must equal the editor's own second pass). It also matches on most hand-written Markdown, including escapes, entities, bare URLs and emails, HTML mark tags, setext headings, indented code, mixed bullet and task lists, lists that start at 0, blank lines as empty paragraphs, and Obsidian aliases with spaces.

## Lossy cases

### Found in the editor, not caused by the crate

1. **An image inside a paragraph deletes the paragraph.** *(Fixed in phase 3: the editor now reads these images as blocks too, `features/note/editor/blockImages.ts`, and `inline-images` is no longer a known difference.)* The editor's Markdown reader puts an image that shares a line with text (`Text ![a](x.png) text`, a linked image `[![badge](b.svg)](url)`, or an image in a table cell) inside the paragraph, but `image` is a block node and the schema rejects it. The editor never validates, so it shows today. y-prosemirror does validate, and when it reads such a paragraph it deletes it from the Yjs document: the text, the image and, in a table, the whole cell. In `inline-images.md`, binding the editor to Yjs would lose two paragraphs and a table cell. **The crate splits these into paragraphs around the image as a block** (no content lost, the Markdown gains blank lines). The editor should do the same, or make the image inline-capable, *before* the migration. This is the one real data-loss risk found.
2. **The editor's Markdown is not stable across saves for a few shapes.** The crate reproduces each of these byte for byte, because the derived Markdown must not change when the editor moves to Yjs. Once Yjs is the source of truth they stop compounding, because the Markdown is never read back into the document.
   - Two tables in a row gain an empty paragraph between them on every load and save (the table writes a leading and trailing newline, and the document joins blocks with a blank line).
   - A fence of four backticks is written with three, so a code block containing a fence reads back differently.
   - Two bullet lists separated by a blank line merge into one.
   - A soft line break inside a bullet item's paragraph is written unindented.
   - `#`, `>`, `1.` and `^` at the start of text are not escaped, so a paragraph that starts with `# ` reloads as a heading.
   - A named entity other than `&lt; &gt; &quot; &amp;` (`&copy;`) is kept as literal text, then written as `&amp;copy;`.
   - Under `normalizeMarkdown`, a single empty paragraph between blocks disappears.

### Where the crate reads hand-written Markdown differently

These matter only for Markdown the editor did not write: imports, a note someone edited outside Cilica, and assistant proposals. Each has a `divergent-*` fixture.

- **Crossing delimiters** (`**bold *both** italic*`): marked and CommonMark pair them differently.
- **A child indented less than a wide marker** (`12. item` then a 3-space `- child`): marked nests it, CommonMark does not.
- **A bare `- ` after an empty item**: marked reads it as text, CommonMark as an empty item.
- **Spaces at the start of the line after a hard break**: marked keeps them, CommonMark drops them. The editor now writes the first of them as `&#32;` (`keepIndent`), and so does the crate.
- **A list item whose first line is a bare `- ` followed by indented blocks** (`divergent-item-starts-with-equation`): marked reads the `- ` as a paragraph of text and the indented lines as blocks after the list (an equation keeps the indent in its LaTeX; a code block is dropped), CommonMark as one item holding them. The editor writes this shape itself for an equation inserted into an empty top-level list item (`insertMath` puts the block after the item's empty paragraph), so the editor alone moves that equation out of its list on the next load; the crate keeps it in the item. The fix belongs in the editor (write `&nbsp;` for the empty first paragraph at every level, as it does for nested items).

Known but without a fixture:

- An inline equation whose LaTeX runs onto the next line through a backslash (`$a\` then a line break) is an equation in the editor and text in the crate.
- `1.` and `1)` items in one run make one list in the editor and two in CommonMark.
- A task item whose first line continues on the next becomes two paragraphs in the editor and one in the crate.
- HTML is read without a DOM: mark tags (`<b>`, `<strong>`, `<i>`, `<em>`, `<s>`, `<del>`, `<code>`, `<sup>`, `<sub>`) with a closing tag become marks, `<br>` becomes a line break, other HTML tags are dropped and their text kept, non-HTML tags stay as literal text, and an HTML block becomes one paragraph of its text. The editor parses HTML with the browser and the schema, so `<a href>`, `<img>` and structured HTML blocks come out differently.

For the migration, notes the editor wrote are inside the parity set. The plan's round-trip report (§7) is the right net for the rest.

## Concurrent edits

- **`apply_markdown` is how an assistant edit lands.** It diffs the current tree against the proposed Markdown and changes as little as it can. Unchanged blocks are not touched. Blocks of the same type are updated in place: lists, quotes, tables, rows and cells recurse into their children. In a paragraph, heading or code block, only the characters between the common start and end are replaced, with marks counting as part of the characters and inline atoms as single items. Everything is one Yjs transaction. `replace_blocks` covers edits that address blocks by index.
- **Properties tested** (`tests/merge.rs`): a person types into any paragraph or heading while the assistant rewrites a paragraph, appends to one, inserts a paragraph, adds a list item, deletes a block, or turns a paragraph into a heading. This covers typing first or second, and the same block or another. Both replicas exchange updates. They always converge to the same Yjs structure and Markdown. The typing survives unless its block was deleted or changed type. The edit survives. The merged Markdown reads back as itself. A second property has two people typing at once. Both ran 3,000 cases clean.
- **Against the real editor:** the editor bound with the Collaboration extension types at the end of the first paragraph, then receives a Rust-made update that rewrites the second paragraph (adding bold) and adds a list item. It ends with exactly the Markdown Rust predicted.
- **What concurrent typing can lose:**
  - typing in a block the assistant deletes or changes to another type;
  - typing in the rest of a text run when the assistant inserts a wiki link or line break in the middle of it (that tail is moved after the new atom);
  - a text block's inline content when its Yjs children do not line up with the tree read from them (never seen; it falls back to replacing that block's content).

### Converting the same note twice doubles it

`independent_conversions_double_the_note` shows that two devices each converting the same Markdown with their own client IDs, then syncing, end up with the note twice. That is how CRDTs work, and the plan's per-device migration (§7) would hit it for anyone with two computers. `NoteDoc::import` fixes it: it writes with a fixed client ID and applies marks one at a time, so the Yjs items have the same IDs and content on every device and merge into one copy (`imports_on_two_devices_merge_into_one`). This only holds while both devices run the same converter version. So the sync engine should also prefer the server's document for a note when one exists and the local copy has no edits since migration.

## Performance

A generated 50 KB note (729 blocks: headings, paragraphs with every mark, wiki links, tags, nested lists, tasks, tables, quotes, code). Fastest of 5 runs, Apple Silicon:

| Step | Rust, release | Rust, debug | Editor (vitest, jsdom) |
| --- | --- | --- | --- |
| Markdown → tree | 5.2 ms | 25 ms | 102 ms (creates the editor) |
| tree → Markdown | 1.2 ms | 9 ms | 5.5 ms |
| tree → Yjs | 2.4 ms | 7 ms | 5.6 ms |
| Yjs → tree | 1.6 ms | 10 ms | 1.8 ms |
| Markdown → Yjs → Markdown | 11 ms | 53 ms | |
| Open a 289 KB update | 1.3 ms | 3 ms | |
| Open + assistant edit (`apply_markdown`) | 9 ms | 41 ms | |

**Update size:** the 50 KB note is about 280 to 290 KB as a v1 update (yjs: 278 KB; yrs with 32-bit client IDs: 290 KB; with yrs's default 53-bit IDs: 337 KB) and about 172 KB as v2 on both. The size comes from y-prosemirror's shape: every formatted run carries its mark's attribute object, and links carry five keys. The document log and snapshots (§8) should use **v2 encoding**, compressed before encryption.

## Recommendation for §7

**Go**, with these changes to the plan:

1. **Fix inline images in the editor before the migration.** *(Done.)* Either split a paragraph around an image when reading Markdown (as the crate does) or make the image node inline-capable. Without it, binding the editor to Yjs deletes those paragraphs.
2. **Migrate with `NoteDoc::import`** (deterministic, fixed client ID) and prefer the server's document when one already exists. Don't let two devices create the same note's document independently.
3. **Keep the cross-check in CI** (both test suites). The writer reproduces TipTap's serializer quirks on purpose, and any TipTap upgrade must re-bless the goldens and pass.
4. **Use v2 updates, compressed, for the log and snapshots**, and 32-bit client IDs everywhere.
5. **Assistant edits as proposed Markdown applied with `apply_markdown`** works and merges well. Stable block IDs (a `UniqueID`-style attribute) would make block-addressed edits robust to concurrent inserts. They aren't needed to start.
6. **Toolchain:** stay on `yrs` 0.26 until the repo's Rust can compile 0.28 (`if let` guards).
7. **Leave the editor's other Markdown quirks alone for now.** They stop mattering once the Markdown is derived only. Fix them later in the TipTap port and the crate together, re-blessing the goldens.
