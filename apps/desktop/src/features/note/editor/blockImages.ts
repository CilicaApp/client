/**
 * Images are blocks: Markdown that puts one inside a line of text is read as paragraphs around
 * an image of its own.
 *
 * marked reads `Text ![a](x.png) text`, a linked image `[![b](b.svg)](url)` and an image in a
 * table cell as inline content of a paragraph. The image node is a block, so that paragraph breaks
 * the schema, and the collaboration binding (y-prosemirror) deletes a paragraph or cell it cannot
 * read, with the text and the image in it. Splitting keeps every word and image. The Rust crate
 * (`crates/notedoc`, `hoist_images` in `markdown/read.rs`) reads such Markdown the same way, and
 * `notedoc.test.ts` checks the two agree.
 */
import type { JSONContent } from "@tiptap/core";
import { IndentedParagraph } from "./indent";
import { TableWithTools } from "./tableView";

const isImage = (node: JSONContent) => node.type === "image";

/** Drops whitespace at the very start and end of a run of inline content. */
function trimEdges(nodes: JSONContent[]): JSONContent[] {
  const out = nodes.map((n) => ({ ...n }));
  const first = out[0];
  if (first?.type === "text") first.text = (first.text ?? "").trimStart();
  const last = out.at(-1);
  if (last?.type === "text") last.text = (last.text ?? "").trimEnd();
  return out.filter((n) => n.type !== "text" || (n.text ?? "") !== "");
}

/** An image as a block: marks (a link around it, bold) cannot sit on a block, so they go. */
function asBlock(image: JSONContent): JSONContent {
  const { marks: _marks, ...block } = image;
  return block;
}

/**
 * Inline content as blocks: one paragraph, or, when it holds images, paragraphs for the text
 * around them and each image as a block of its own. Whitespace next to an image is dropped.
 */
export function hoistImages(content: JSONContent[]): JSONContent[] {
  if (!content.some(isImage)) return [{ type: "paragraph", content }];
  const blocks: JSONContent[] = [];
  let run: JSONContent[] = [];
  const flush = () => {
    const text = trimEdges(run);
    run = [];
    if (text.length > 0) blocks.push({ type: "paragraph", content: text });
  };
  for (const node of content) {
    if (isImage(node)) {
      flush();
      blocks.push(asBlock(node));
    } else {
      run.push(node);
    }
  }
  flush();
  return blocks;
}

/** A parse result with every paragraph that holds an image split around it. */
function splitParagraphs(nodes: JSONContent[]): JSONContent[] {
  return nodes.flatMap((node) =>
    node.type === "paragraph" && node.content?.some(isImage) ? hoistImages(node.content) : [node],
  );
}

/** A parse result as a list, whatever shape the handler returned. */
function asList(result: unknown): JSONContent[] {
  if (Array.isArray(result)) return result as JSONContent[];
  return result ? [result as JSONContent] : [];
}

/** The paragraph (which keeps its indent), reading images on its line as blocks of their own. */
export const NoteParagraph = IndentedParagraph.extend({
  parseMarkdown(token, helpers) {
    const parsed = asList(this.parent?.(token, helpers));
    return splitParagraphs(parsed);
  },
});

/**
 * The table (drawn with its filter and sums), reading an image in a cell as a block in that cell
 * rather than in its paragraph.
 */
export const NoteTable = TableWithTools.extend({
  parseMarkdown(token, helpers) {
    const parsed = asList(this.parent?.(token, helpers));
    return parsed.map((table) => ({
      ...table,
      content: table.content?.map((row) => ({
        ...row,
        content: row.content?.map((cell) => ({
          ...cell,
          content: splitParagraphs(cell.content ?? []),
        })),
      })),
    }));
  },
});
