//! What can go wrong with a note's document.

/// An error reading or changing a note's Yjs document. Messages are written for people.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A Yjs update or state vector could not be decoded or applied.
    #[error(
        "The note's document could not be read ({0}). It may be damaged; restore it from a backup or the history."
    )]
    Update(String),
    /// The document holds something the note schema has no place for.
    #[error("The note's document holds {0}, which notes cannot show. Update Cilica and try again.")]
    Shape(String),
    /// An edit pointed outside the document.
    #[error("The edit could not be applied: {0}.")]
    Edit(String),
}
