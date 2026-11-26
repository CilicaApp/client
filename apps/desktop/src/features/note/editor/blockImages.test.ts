import { Editor, type JSONContent } from "@tiptap/core";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { hoistImages } from "./blockImages";
import { noteExtensions } from "./extensions";

function read(markdown: string): Editor {
  return new Editor({ extensions: noteExtensions(), content: markdown, contentType: "markdown" });
}

/** The words and image sources in a document, in order: what must never go missing. */
function contentOf(node: JSONContent): string[] {
  if (node.type === "text") return (node.text ?? "").split(/\s+/).filter(Boolean);
  if (node.type === "image") return [`img:${node.attrs?.src}:${node.attrs?.alt ?? ""}`];
  return (node.content ?? []).flatMap(contentOf);
}

const IMAGES_IN_TEXT = [
  "Text with ![inline image](x.png) inside.",
  "Two ![a](a.png) and ![b](b.png) images.",
  "[![badge](https://img.example/b.svg)](https://example.com) linked image",
  "| Cell | Image |\n| --- | --- |\n| text | ![i](i.png) |\n| before ![j](j.png) after | x |",
  "**Bold ![k](k.png) words**",
];

describe("images on a line of text", () => {
  it("splits a paragraph around each image", () => {
    expect(
      hoistImages([
        { type: "text", text: "Two " },
        { type: "image", attrs: { src: "a.png" } },
        { type: "text", text: " and " },
        { type: "image", attrs: { src: "b.png" }, marks: [{ type: "link" }] },
      ]),
    ).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "Two" }] },
      { type: "image", attrs: { src: "a.png" } },
      { type: "paragraph", content: [{ type: "text", text: "and" }] },
      { type: "image", attrs: { src: "b.png" } },
    ]);
  });

  it("leaves a paragraph without images alone", () => {
    const content = [{ type: "text", text: " spaced " }];
    expect(hoistImages(content)).toEqual([{ type: "paragraph", content }]);
  });

  it.each(IMAGES_IN_TEXT)("reads %j into a document the schema accepts", (markdown) => {
    const editor = read(markdown);
    expect(() => editor.state.doc.check()).not.toThrow();
    editor.destroy();
  });

  it.each(IMAGES_IN_TEXT)("keeps every word and image of %j through Yjs", (markdown) => {
    const editor = read(markdown);
    const before = contentOf(editor.getJSON());
    const ydoc = new Y.Doc();
    const fragment = ydoc.getXmlFragment("default");
    prosemirrorToYXmlFragment(editor.state.doc, fragment);
    const back = yXmlFragmentToProseMirrorRootNode(fragment, editor.schema);
    expect(contentOf(back.toJSON() as JSONContent)).toEqual(before);
    for (const word of markdown.match(/[a-z]{4,}/gi) ?? []) {
      if (word === "https" || word === "example") continue;
      expect(before.join(" ")).toContain(word);
    }
    editor.destroy();
  });

  it("writes the split note back as Markdown that reads the same", () => {
    const editor = read("Text with ![inline image](x.png) inside.");
    const markdown = editor.getMarkdown();
    expect(markdown).toBe("Text with\n\n![inline image](x.png)\n\ninside.");
    const again = read(markdown);
    expect(again.getJSON()).toEqual(editor.getJSON());
    again.destroy();
    editor.destroy();
  });
});
