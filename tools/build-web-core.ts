/**
 * Build the web editor's core (crates/web) for the browser: compile it to wasm32-unknown-unknown
 * and run wasm-bindgen, writing `cilica_web.js` and `cilica_web_bg.wasm` to
 * apps/desktop/src/ipc/web/core/wasm/ (generated, not committed; the types beside them are).
 *
 * The glue and the crate must come from the same wasm-bindgen version, so this checks the CLI
 * against Cargo.lock and says how to install the right one.
 *
 * Run: bun run web-core   (needs the wasm32-unknown-unknown target and wasm-bindgen-cli)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "apps/desktop/src/ipc/web/core/wasm");
/** Where cargo builds: `CARGO_TARGET_DIR` when it's set, as cargo reads it. */
const TARGET = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "target");
const WASM = join(TARGET, "wasm32-unknown-unknown/release/cilica_web.wasm");

/** Runs a command in the repository, failing the build with `hint` when it can't. */
function run(command: string, args: string[], hint: string, env: Record<string, string> = {}): string {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, ...env },
  });
  if (result.error || result.status !== 0) {
    console.error(`\n${hint}\n`);
    process.exit(1);
  }
  return result.stdout;
}

/** The wasm-bindgen version Cargo.lock pins for the crate. */
function lockedBindgenVersion(): string {
  const lock = readFileSync(join(ROOT, "Cargo.lock"), "utf8");
  const match = lock.match(/name = "wasm-bindgen"\nversion = "([^"]+)"/);
  if (!match?.[1]) throw new Error("Cargo.lock has no wasm-bindgen entry.");
  return match[1];
}

// The CLI has to match the crate's wasm-bindgen exactly
const version = lockedBindgenVersion();
const install = `Install it with: cargo install wasm-bindgen-cli --version ${version} --locked`;
const found = run("wasm-bindgen", ["--version"], `wasm-bindgen isn't installed. ${install}`).trim();
if (found !== `wasm-bindgen ${version}`) {
  console.error(`\nFound ${found}, but the web core needs wasm-bindgen ${version}. ${install}\n`);
  process.exit(1);
}

// Compile (unstripped: wasm-bindgen reads the module's feature section, then drops what it can),
// then generate the glue next to the web backend
run(
  "cargo",
  ["build", "-p", "cilica-web", "--target", "wasm32-unknown-unknown", "--release", "--quiet"],
  "The web core didn't build. Add the target with: rustup target add wasm32-unknown-unknown",
  { CARGO_PROFILE_RELEASE_STRIP: "false" },
);
mkdirSync(OUT, { recursive: true });
run(
  "wasm-bindgen",
  ["--target", "web", "--no-typescript", "--out-dir", OUT, "--out-name", "cilica_web", WASM],
  "wasm-bindgen couldn't generate the glue for the web core.",
);
console.log(`Built the web core into ${OUT.replace(`${ROOT}/`, "")}`);
