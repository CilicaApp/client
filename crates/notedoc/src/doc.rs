//! [`NoteDoc`]: one note body as a Yjs document, with Markdown in and out and edits applied as
//! Yjs transactions.

use std::sync::{Arc, Mutex};

use serde_json::Value;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    ClientID, Doc, OffsetKind, Options, ReadTxn, StateVector, Subscription, Transact, Update,
    XmlFragment, XmlFragmentRef,
};

use crate::Error;
use crate::edit::Sync;
use crate::markdown::{MarkdownReader, MarkdownWriter};
use crate::node::Node;
use crate::schema::NodeType;
use crate::ydoc::{FRAGMENT, YReader, YWriter, dump};

/// The client ID every import uses, so importing the same Markdown on two devices produces the
/// same Yjs items and the two copies merge into one instead of doubling the note. Only the
/// import transaction carries it: the document is reopened with a fresh client ID before any
/// further edit.
pub const IMPORT_CLIENT_ID: u64 = 0x0c11_1ca0;

/// A note body as a Yjs document, laid out the way the editor's Collaboration extension binds to
/// it (see [`crate::ydoc`]). Offsets inside text count UTF-16 code units, as in JavaScript.
pub struct NoteDoc {
    doc: Doc,
    fragment: XmlFragmentRef,
}

impl Default for NoteDoc {
    fn default() -> Self {
        Self::new()
    }
}

impl NoteDoc {
    // ---------- Construction ---------- //

    /// An empty document with a random 32-bit client ID, the range yjs uses. yrs picks 53-bit
    /// IDs, which make every update about 15% larger (each item's origins carry the ID).
    pub fn new() -> Self {
        let random = Options::default().client_id.get();
        Self::with_client_id(random & 0xffff_ffff)
    }

    /// An empty document with a chosen client ID. Each live replica needs its own; reusing one
    /// across replicas that edit concurrently corrupts the document.
    pub fn with_client_id(client_id: u64) -> Self {
        Self::with_options(Options {
            offset_kind: OffsetKind::Utf16,
            ..Options::with_client_id(ClientID::new(client_id))
        })
    }

    /// Wraps a yrs document with `options`.
    fn with_options(options: Options) -> Self {
        let doc = Doc::with_options(options);
        let fragment = doc.get_or_insert_xml_fragment(FRAGMENT);
        NoteDoc { doc, fragment }
    }

    /// A document holding `markdown`, written by a random client ID. For converting an existing
    /// note on more than one device, use [`NoteDoc::import`].
    pub fn from_markdown(markdown: &str) -> Self {
        let note = Self::new();
        note.set_node(&MarkdownReader::read(markdown));
        note
    }

    /// The Yjs update that creates `markdown` as a document, the same bytes' worth of items on
    /// every device (written by [`IMPORT_CLIENT_ID`] from an empty document). Open it with
    /// [`NoteDoc::from_update`], which gives the document a fresh client ID for editing.
    pub fn import(markdown: &str) -> Vec<u8> {
        let note = Self::with_client_id(IMPORT_CLIENT_ID);
        note.set_node(&MarkdownReader::read(markdown));
        note.encode_state_as_update()
    }

    /// A document (with a random client ID) holding the state in a Yjs update.
    pub fn from_update(update: &[u8]) -> Result<Self, Error> {
        let note = Self::new();
        note.apply_update(update)?;
        Ok(note)
    }

    /// Opens a stored document (a v2 update, as [`NoteDoc::encode_state_v2`] writes it) to edit
    /// as `client_id`. Reusing one client ID for every edit a device makes is safe as long as each
    /// edit starts from the stored state, as here: new items continue from the highest clock the
    /// state already holds for that ID. Two live replicas must never share one.
    pub fn load(state: &[u8], client_id: u64) -> Result<Self, Error> {
        let note = Self::with_client_id(client_id);
        note.apply_update_v2(state)?;
        Ok(note)
    }

    // ---------- Reading ---------- //

    /// The underlying yrs document, for observing or syncing it.
    pub fn doc(&self) -> &Doc {
        &self.doc
    }

    /// The document tree (ProseMirror JSON shape).
    pub fn to_node(&self) -> Result<Node, Error> {
        let txn = self.doc.transact();
        let mut content = YReader::children(&txn, &self.fragment)?;
        // An empty fragment opens in the editor as one empty paragraph
        if content.is_empty() {
            content.push(Node::new(NodeType::Paragraph));
        }
        Ok(Node::with_content(NodeType::Doc, content))
    }

    /// The Markdown the editor would write for this document.
    pub fn to_markdown(&self) -> Result<String, Error> {
        Ok(MarkdownWriter::write(&self.to_node()?))
    }

    /// The canonical structure dump compared against y-prosemirror in the cross-check.
    pub fn dump(&self) -> Value {
        dump(&self.doc.transact(), &self.fragment)
    }

    // ---------- Sync ---------- //

    /// The whole document as one Yjs update (v1 encoding, what yjs uses by default).
    pub fn encode_state_as_update(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The whole document as one Yjs update in v2 encoding: about 40% smaller than v1 for notes,
    /// which is how documents are stored and synced.
    pub fn encode_state_v2(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v2(&StateVector::default())
    }

    /// This document's state vector, to ask another replica for what it is missing.
    pub fn state_vector(&self) -> Vec<u8> {
        self.doc.transact().state_vector().encode_v1()
    }

    /// The changes a replica with `state_vector` has not seen yet.
    pub fn encode_diff(&self, state_vector: &[u8]) -> Result<Vec<u8>, Error> {
        let sv = StateVector::decode_v1(state_vector).map_err(|e| Error::Update(e.to_string()))?;
        Ok(self.doc.transact().encode_state_as_update_v1(&sv))
    }

    /// The changes a replica with `state_vector` (v1) has not seen yet, as a v2 update.
    pub fn encode_diff_v2(&self, state_vector: &[u8]) -> Result<Vec<u8>, Error> {
        let sv = StateVector::decode_v1(state_vector).map_err(|e| Error::Update(e.to_string()))?;
        Ok(self.doc.transact().encode_state_as_update_v2(&sv))
    }

    /// Applies a Yjs update from another replica (or from storage).
    pub fn apply_update(&self, update: &[u8]) -> Result<(), Error> {
        let update = Update::decode_v1(update).map_err(|e| Error::Update(e.to_string()))?;
        self.doc
            .transact_mut()
            .apply_update(update)
            .map_err(|e| Error::Update(e.to_string()))
    }

    /// Applies a v2-encoded Yjs update (from storage or the sync log).
    pub fn apply_update_v2(&self, update: &[u8]) -> Result<(), Error> {
        let update = Update::decode_v2(update).map_err(|e| Error::Update(e.to_string()))?;
        self.doc
            .transact_mut()
            .apply_update(update)
            .map_err(|e| Error::Update(e.to_string()))
    }

    /// Starts recording what changes in this document: every transaction that adds or deletes
    /// something, whether it came from an edit or an update, as the v2 update it produced (what
    /// the sync engine sends to other devices). Recording stops when the returned [`Changes`] is
    /// dropped.
    pub fn track_changes(&self) -> Result<Changes, Error> {
        let updates = Arc::new(Mutex::new(Vec::new()));
        let sink = updates.clone();
        let subscription = self
            .doc
            .observe_update_v2(move |_, event| {
                sink.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(event.update.clone())
            })
            .map_err(|e| Error::Update(e.to_string()))?;
        Ok(Changes {
            updates,
            _subscription: subscription,
        })
    }

    /// True when every item in the document was written by [`NoteDoc::import`]: the note has not
    /// been edited since it was converted. The sync engine prefers a server copy over such a
    /// document, so two devices that converted the same note never both upload it.
    pub fn is_pristine_import(&self) -> bool {
        let txn = self.doc.transact();
        txn.state_vector()
            .iter()
            .all(|(client, _)| client.get() == IMPORT_CLIENT_ID)
    }

    // ---------- Editing ---------- //

    /// Replaces the whole body with `doc` in one transaction (for creating a document; to
    /// change an existing one without trampling concurrent edits use [`NoteDoc::apply_markdown`]).
    pub fn set_node(&self, doc: &Node) {
        let mut txn = self.doc.transact_mut();
        let len = self.fragment.len(&txn);
        if len > 0 {
            self.fragment.remove_range(&mut txn, 0, len);
        }
        YWriter::insert(&mut txn, &self.fragment, 0, &doc.content);
    }

    /// Changes the body to `markdown` with the smallest edit: blocks that did not change are left
    /// alone, containers (lists, quotes, tables) are updated child by child, and text inside a
    /// changed paragraph, heading or code block is spliced rather than replaced. Concurrent typing
    /// elsewhere, or in the untouched part of the same paragraph, survives the merge. This is how
    /// an assistant edit, proposed as Markdown, lands on a live document.
    pub fn apply_markdown(&self, markdown: &str) -> Result<(), Error> {
        let target = MarkdownReader::read(markdown);
        // The blocks really in the fragment: an empty one has none, though it opens as one
        // empty paragraph
        let current = YReader::children(&self.doc.transact(), &self.fragment)?;
        let mut txn = self.doc.transact_mut();
        Sync::children(&mut txn, &self.fragment, &current, &target.content);
        Ok(())
    }

    /// Replaces `count` top-level blocks starting at `index` with the blocks `markdown` reads as
    /// (`count` 0 inserts, empty Markdown with a `count` deletes).
    pub fn replace_blocks(&self, index: u32, count: u32, markdown: &str) -> Result<(), Error> {
        let blocks = if markdown.trim().is_empty() {
            Vec::new()
        } else {
            MarkdownReader::read(markdown).content
        };
        let mut txn = self.doc.transact_mut();
        let len = self.fragment.len(&txn);
        if index > len {
            return Err(Error::Edit(format!(
                "block {index} is past the end of the note ({len} blocks)"
            )));
        }
        let count = count.min(len - index);
        if count > 0 {
            self.fragment.remove_range(&mut txn, index, count);
        }
        YWriter::insert(&mut txn, &self.fragment, index, &blocks);
        Ok(())
    }
}

/// What changed in a document since [`NoteDoc::track_changes`] was called.
pub struct Changes {
    updates: Arc<Mutex<Vec<Vec<u8>>>>,
    _subscription: Subscription,
}

impl Changes {
    /// True once any transaction has added or deleted something.
    pub fn any(&self) -> bool {
        !self.lock().is_empty()
    }

    /// The v2 updates recorded so far, one per transaction, oldest first, leaving none behind.
    pub fn take(&self) -> Vec<Vec<u8>> {
        std::mem::take(&mut *self.lock())
    }

    /// The recorded updates. A panic elsewhere never makes them unreadable.
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Vec<u8>>> {
        self.updates
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
