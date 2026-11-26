/**
 * The web core for tests in Node: the module `bun run web-core` built (the suite's global setup
 * runs it), instantiated from its bytes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WebCore } from "./core";
import * as glue from "./wasm/cilica_web.js";

let core: WebCore | null = null;

/** The core, instantiated once per test file. */
export function testCore(): WebCore {
  if (!core) {
    glue.initSync({ module: readFileSync(join(import.meta.dirname, "wasm/cilica_web_bg.wasm")) });
    core = new WebCore(glue);
  }
  return core;
}
