/**
 * Before the suite: build the web editor's core (crates/web) so its tests run the real
 * WebAssembly. Cargo and wasm-bindgen only redo what changed, so this is quick when it's current.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

export default function setup(): void {
  const root = resolve(import.meta.dirname, "../../../..");
  const result = spawnSync("bun", ["tools/build-web-core.ts"], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error("The web core didn't build, so its tests can't run. See the message above.");
  }
}
