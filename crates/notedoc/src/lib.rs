//! Note bodies as Yjs documents, and Markdown in and out of them.
//!
//! A note's body is a Yjs document in the shape TipTap's Collaboration extension binds the
//! editor to (see [`ydoc`] for the exact layout). Markdown is derived from it. Everything that
//! touches note bodies outside the editor (the assistant's edits, Markdown export and search,
//! import, the server's task runner, and the web editor through WASM) goes through this crate,
//! so every surface reads and writes the same documents and gets the same Markdown.
//!
//! The Markdown dialect is the editor's: what [`markdown_to_node`] reads and [`node_to_markdown`]
//! writes match `@tiptap/markdown` with the note editor's extensions, byte for byte on what the
//! editor writes. `tests/fixtures` holds the corpus that `notedoc.test.ts` in the app checks
//! against the real editor.

mod doc;
mod edit;
mod error;
pub mod markdown;
mod node;
pub mod schema;
pub mod ydoc;

pub use doc::{Changes, IMPORT_CLIENT_ID, NoteDoc};
pub use error::Error;
pub use markdown::text::normalize_markdown;
pub use markdown::{MarkdownReader, MarkdownWriter};
pub use node::{Mark, Node};
pub use schema::{Attrs, MarkType, NodeType};
pub use ydoc::FRAGMENT;

/// The document tree (ProseMirror JSON shape) the editor builds from `markdown`.
pub fn markdown_to_node(markdown: &str) -> Node {
    MarkdownReader::read(markdown)
}

/// The Markdown the editor writes for a document tree.
pub fn node_to_markdown(doc: &Node) -> String {
    MarkdownWriter::write(doc)
}

/// A new Yjs document holding `markdown` (random client ID). See [`NoteDoc::import`] for
/// converting existing notes on several devices.
pub fn markdown_to_doc(markdown: &str) -> NoteDoc {
    NoteDoc::from_markdown(markdown)
}

/// The Markdown the editor writes for a Yjs document.
pub fn doc_to_markdown(doc: &NoteDoc) -> Result<String, Error> {
    doc.to_markdown()
}
