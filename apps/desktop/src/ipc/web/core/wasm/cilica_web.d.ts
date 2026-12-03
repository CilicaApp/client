/**
 * Types for the glue wasm-bindgen generates next to this file (`bun run web-core`, not committed).
 * It exports `crates/web`'s one function and the module's initialisers.
 */

/** Fetches and instantiates `cilica_web_bg.wasm` next to the glue (or from `module_or_path`). */
export default function init(input?: { module_or_path?: unknown }): Promise<unknown>;

/** Instantiates the module from its bytes, synchronously (tests in Node). */
export function initSync(input: { module: BufferSource }): unknown;

/** Runs one framed request (crates/web/src/abi.rs) and returns the framed reply. */
export function call(request: Uint8Array): Uint8Array;
