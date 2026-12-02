//! The macOS app menu. Same as Tauri's default except:
//! - Quit is Cilica's own item, so Cmd+Q can ask before stopping a recording.
//! - Edit has no Undo/Redo items, so Cmd+Z and Cmd+Shift+Z reach the webview, where the keybind
//!   registry handles them (including undoing whole AI turns).
//! - Debug builds add View > Reload (Cmd+R) for development. Release builds leave it out so a
//!   stray Cmd+R can't drop unsaved edits or reset the window.
//! - Close Window is Cilica's own item. While tabs are on it moves to Cmd+Shift+W, so Cmd+W
//!   reaches the webview and closes the tab, as it does in a browser.

use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Wry};

pub const QUIT_ID: &str = "cilica.app.quit";
pub const RELOAD_ID: &str = "cilica.dev.reload";
pub const CLOSE_ID: &str = "cilica.window.close";

/// The menu Cilica starts with, before settings are read (tabs off).
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    build_for(app, false)
}

/// Rebuild the menu when tabs are turned on or off, so Cmd+W follows them.
pub fn sync(app: &AppHandle, tabs: bool) {
    let result = build_for(app, tabs).and_then(|menu| app.set_menu(menu).map(|_| ()));
    if let Err(error) = result {
        tracing::warn!(%error, "could not update the app menu");
    }
}

/// Close Window's accelerator: Cmd+W, or Cmd+Shift+W while Cmd+W closes tabs.
pub fn close_accelerator(tabs: bool) -> &'static str {
    if tabs { "CmdOrCtrl+Shift+W" } else { "CmdOrCtrl+W" }
}

fn build_for(app: &AppHandle, tabs: bool) -> tauri::Result<Menu<Wry>> {
    let info = app.package_info();
    let about = AboutMetadata { name: Some(info.name.clone()), version: Some(info.version.to_string()), ..Default::default() };
    let separator = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(
        app,
        info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Cilica"), Some(about))?,
            &separator()?,
            &PredefinedMenuItem::services(app, None)?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some("Hide Cilica"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &separator()?,
            &MenuItem::with_id(app, QUIT_ID, "Quit Cilica", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(app, "View", true, &[&PredefinedMenuItem::fullscreen(app, None)?])?;
    if cfg!(debug_assertions) {
        view.prepend_items(&[
            &MenuItem::with_id(app, RELOAD_ID, "Reload", true, Some("CmdOrCtrl+R"))?,
            &separator()?,
        ])?;
    }
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &separator()?,
            &MenuItem::with_id(app, CLOSE_ID, "Close Window", true, Some(close_accelerator(tabs)))?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &view, &window])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmd_w_is_left_to_tabs_while_they_are_on() {
        assert_eq!(close_accelerator(false), "CmdOrCtrl+W");
        assert_eq!(close_accelerator(true), "CmdOrCtrl+Shift+W");
    }
}
