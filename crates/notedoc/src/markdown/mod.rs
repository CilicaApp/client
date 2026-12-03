//! Markdown in the note editor's dialect: CommonMark and GFM plus Pandoc sub/superscript,
//! Obsidian `[[links]]`, image alt suffixes and `$` equations, read and written exactly as the
//! editor does.

mod html;
mod inline;
mod math;
mod read;
pub(crate) mod text;
mod write;

pub use read::MarkdownReader;
pub use write::MarkdownWriter;
