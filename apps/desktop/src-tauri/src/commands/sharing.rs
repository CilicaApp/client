//! Sharing notes and editing them together (docs/proposals/server-plan.md §9): the share dialog,
//! Shared with me, and presence in shared notes. The work lives in `cilica_sync::Sharing`; keys
//! never cross IPC, only what the dialog shows.

use std::sync::Arc;

use cilica_domain::*;
use cilica_sync::{Account, Keys, Sharing};
use tauri::{AppHandle, Manager, State};

use crate::commands::recording::AreaSink;
use crate::core::Core;

// ---------- Setup ---------- //

/// Builds the sharing service (call after `encryption::setup`), beside the account and keys, and
/// has it run while this computer holds the account's keys.
pub fn setup(app: &AppHandle, core: &Core) -> AppResult<()> {
    let account = Arc::clone(app.state::<Arc<Account>>().inner());
    let keys = Arc::clone(app.state::<Arc<Keys>>().inner());
    let events: Events = Arc::new(AreaSink { inner: core.events.clone(), app: app.clone() });
    let sharing = Sharing::new(account, Arc::clone(&keys), core.db.clone(), events);

    // Follow encryption and the account, as sync does
    let follower = Arc::clone(&sharing);
    core.on_event(move |event| {
        let sharing = Arc::clone(&follower);
        match event {
            AppEvent::EncryptionChanged { status } => {
                let status = status.clone();
                tauri::async_runtime::spawn(async move { sharing.encryption_changed(&status) });
            }
            AppEvent::AccountChanged { status } => {
                let status = status.clone();
                tauri::async_runtime::spawn(async move { sharing.account_changed(&status) });
            }
            _ => {}
        }
    });
    let starter = Arc::clone(&sharing);
    tauri::async_runtime::spawn(async move { starter.encryption_changed(&keys.status()) });
    app.manage(sharing);
    Ok(())
}

type Svc<'a> = State<'a, Arc<Sharing>>;

// ---------- The share dialog ---------- //

/// What the share dialog shows for a note: people, invites, the link, this person's role.
#[tauri::command]
#[specta::specta]
pub async fn sharing_get(sharing: Svc<'_>, note_id: Id) -> AppResult<NoteSharing> {
    Ok(sharing.get(note_id).await?)
}

/// Adds someone by email with a role. A note that isn't shared yet moves into its own space
/// first. An account still setting up gets an invite email with no key in it. Nobody with that
/// email comes back as `no_account`, with nothing created; `invite` then invites them to sign up,
/// where the server's sign-up policy allows it.
#[tauri::command]
#[specta::specta]
pub async fn sharing_add_person(sharing: Svc<'_>, note_id: Id, email: String, role: ShareRole, invite: bool) -> AppResult<AddedPerson> {
    Ok(sharing.add_person(note_id, &email, role, invite).await?)
}

/// People in this person's organisations whose name or email has `query` in it (two letters or
/// more), to suggest in the share dialog.
#[tauri::command]
#[specta::specta]
pub async fn sharing_search_people(sharing: Svc<'_>, query: String) -> AppResult<Vec<PersonSuggestion>> {
    Ok(sharing.search_people(&query).await?)
}

/// Changes someone's role (viewer or editor).
#[tauri::command]
#[specta::specta]
pub async fn sharing_set_role(sharing: Svc<'_>, note_id: Id, user_id: String, role: ShareRole) -> AppResult<NoteSharing> {
    Ok(sharing.set_role(note_id, &user_id, role).await?)
}

/// Removes someone: they get nothing new, and their devices remove their copy.
#[tauri::command]
#[specta::specta]
pub async fn sharing_remove_person(sharing: Svc<'_>, note_id: Id, user_id: String) -> AppResult<NoteSharing> {
    Ok(sharing.remove_person(note_id, &user_id).await?)
}

/// Cancels an invite nobody has taken up.
#[tauri::command]
#[specta::specta]
pub async fn sharing_cancel_invite(sharing: Svc<'_>, note_id: Id, invite_id: String) -> AppResult<NoteSharing> {
    Ok(sharing.cancel_invite(note_id, &invite_id).await?)
}

/// General access: only people added, or anyone with the link who can view or edit.
#[tauri::command]
#[specta::specta]
pub async fn sharing_set_link(sharing: Svc<'_>, note_id: Id, access: LinkAccess) -> AppResult<NoteSharing> {
    Ok(sharing.set_link(note_id, access).await?)
}

/// Makes another person the owner; this person becomes an editor.
#[tauri::command]
#[specta::specta]
pub async fn sharing_transfer(sharing: Svc<'_>, note_id: Id, user_id: String) -> AppResult<NoteSharing> {
    Ok(sharing.transfer(note_id, &user_id).await?)
}

/// After comparing safety codes, accepts someone's new keys so sharing with them can go on.
/// `safety_code` is the code the person compared; keys that changed again since are refused.
#[tauri::command]
#[specta::specta]
pub async fn sharing_trust_new_keys(sharing: Svc<'_>, note_id: Id, user_id: String, safety_code: String) -> AppResult<NoteSharing> {
    Ok(sharing.trust_new_keys(note_id, &user_id, &safety_code).await?)
}

/// After comparing safety codes, accepts the new keys of the owner of a note in Shared with me
/// that hasn't opened here, so it opens. `safety_code` is the code the person compared; keys that
/// changed again since are refused.
#[tauri::command]
#[specta::specta]
pub async fn sharing_trust_owner_keys(sharing: Svc<'_>, space_id: String, user_id: String, safety_code: String) -> AppResult<()> {
    Ok(sharing.trust_owner_keys(&space_id, &user_id, &safety_code).await?)
}

/// Stops sharing (the owner): the note moves back to this person's own notes, and everyone
/// else's devices remove their copy.
#[tauri::command]
#[specta::specta]
pub async fn sharing_stop(sharing: Svc<'_>, note_id: Id) -> AppResult<()> {
    Ok(sharing.stop(note_id).await?)
}

/// Leaves a note someone else shared. The copy here is removed.
#[tauri::command]
#[specta::specta]
pub async fn sharing_leave(sharing: Svc<'_>, note_id: Id) -> AppResult<()> {
    Ok(sharing.leave(note_id).await?)
}

// ---------- Shared with me ---------- //

/// Notes other people shared with this person, including ones still waiting for a key.
#[tauri::command]
#[specta::specta]
pub async fn sharing_shared_with_me(sharing: Svc<'_>) -> AppResult<Vec<SharedNote>> {
    Ok(sharing.shared_with_me().await?)
}

// ---------- Presence ---------- //

/// This person's presence in a shared note (a Yjs awareness update, base64): sealed and sent to
/// the others in the note, never stored. Ignored for notes that aren't shared.
#[tauri::command]
#[specta::specta]
pub async fn sharing_presence(sharing: Svc<'_>, note_id: Id, update: String) -> AppResult<()> {
    Ok(sharing.presence(note_id, &update).await?)
}
