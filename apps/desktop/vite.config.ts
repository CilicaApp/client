import { execSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const PORT = 1420;

/** Before the dev server binds, name the process already holding the port. */
function portInUseHint(): Plugin {
  return {
    name: "port-in-use-hint",
    apply: "serve",
    configureServer(server) {
      // Vitest starts a server of its own that never binds the port: let tests run beside the app.
      if (process.env.VITEST) return;
      // The port asked for (`--port` overrides PORT, so a second checkout can run beside this one).
      const port = server.config.server.port ?? PORT;
      let pids = "";
      try {
        pids = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: "utf8" }).trim();
      } catch {
        return; // lsof exits non-zero when nothing is listening.
      }
      if (!pids) return;
      const list = pids.split("\n");
      const details = list
        .map((pid) => {
          try {
            return `  ${pid}  ${execSync(`ps -o command= -p ${pid}`, { encoding: "utf8" }).trim()}`;
          } catch {
            return `  ${pid}`;
          }
        })
        .join("\n");
      console.error(
        `\nPort ${port} is already in use by:\n${details}\n\nStop it with: kill ${list.join(" ")}\n`,
      );
      process.exit(1);
    },
  };
}

/**
 * Makes the web editor's first paint wait for the app's script (Vite writes the entry tag itself
 * and keeps no attribute of its own on it). Without this, Chrome sometimes reveals the empty page
 * before the app loads and skips the fade in from the account pages, then shows it blank and dark.
 */
function renderBlockingEntry(): Plugin {
  return {
    name: "render-blocking-entry",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (html) =>
        html.replace('<script type="module" ', '<script type="module" blocking="render" '),
    },
  };
}

const host = process.env.TAURI_DEV_HOST;

/**
 * The web editor (`bun run build:web`, mode `web`): the same app built to dist-web/ for a Cilica
 * server to serve at /app, with its own backend (src/ipc/web). Assets are never inlined as data:
 * URLs, so the server's Content-Security-Policy can stay strict.
 */
const webEditor = (mode: string) =>
  mode === "web"
    ? { base: "/app/", build: { outDir: "dist-web", assetsInlineLimit: 0 } }
    : { base: "/", build: {} };

export default defineConfig(({ mode }) => ({
  base: webEditor(mode).base,
  plugins: [
    portInUseHint(),
    react(),
    tailwindcss(),
    ...(mode === "web" ? [renderBlockingEntry()] : []),
  ],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  clearScreen: false,
  server: {
    port: PORT,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "safari16",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    ...webEditor(mode).build,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    globalSetup: ["./src/test/globalSetup.ts"],
    css: false,
    passWithNoTests: true,
  },
}));
