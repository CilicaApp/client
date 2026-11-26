//! The web editor's core, compiled to WebAssembly: the end-to-end encryption of
//! `cilica-crypto` and the Markdown of `cilica-notedoc`, so the browser runs the same
//! security-critical code and gets the same Markdown as the desktop app (docs/proposals/server-plan.md
//! §2, Rust shared core).
//!
//! The module exports one function, [`call`]: the browser sends one framed request (an operation
//! name and its byte arguments, see [`abi`]) and gets one framed reply. Every operation is
//! stateless: keys come in with each call and nothing is kept between calls, so the module never
//! holds a secret longer than one operation, and the request is zeroed once it has run.

pub mod abi;
mod ops;

pub use ops::call;

/// The browser's entry point: runs one framed request (zeroed afterwards) and returns the reply.
#[cfg(all(target_family = "wasm", target_os = "unknown"))]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = call)]
pub fn call_from_js(mut request: Vec<u8>) -> Vec<u8> {
    let reply = call(&request);
    zeroize::Zeroize::zeroize(&mut request);
    reply
}
