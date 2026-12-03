import React from "react";
import ReactDOM from "react-dom/client";
import { api, isTauri } from "@/ipc/client";
import { claimSignInSecret } from "@/ipc/web/signInSecret";
import "@/styles/index.css";

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
const windowKind = new URLSearchParams(window.location.search).get("window");
const isOnboarding = windowKind === "onboarding";
const isInstaller = windowKind === "installer";

/** Windows start hidden to avoid a white flash; show this one once the first render ran. */
function showWhenRendered(show: () => Promise<unknown>, name: string) {
  if (!isTauri) return;
  setTimeout(() => {
    show().catch((error: unknown) => console.error(`${name} failed`, error));
  }, 0);
}

// A passkey's secret from signing in leaves sessionStorage on every web page, used or not
if (import.meta.env.MODE === "web") claimSignInSecret();

if (import.meta.env.MODE === "web" && window.location.pathname.startsWith("/shared/")) {
  // A shared link, opened without an account (features/shared-link): same build, its own root
  void import("@/app/trustedTypes")
    .then(({ installTrustedTypes }) => {
      installTrustedTypes();
      return import("@/features/shared-link/SharedLinkApp");
    })
    .then(({ SharedLinkApp }) => {
      root.render(
        <React.StrictMode>
          <SharedLinkApp />
        </React.StrictMode>,
      );
    });
} else if (import.meta.env.MODE === "web" && window.location.pathname === "/unlock") {
  // The passkey page the desktop app opens (features/passkey-page): same build, its own root
  void import("@/app/trustedTypes")
    .then(({ installTrustedTypes }) => {
      installTrustedTypes();
      return import("@/features/passkey-page/PasskeyPage");
    })
    .then(({ PasskeyPageApp }) => {
      root.render(
        <React.StrictMode>
          <PasskeyPageApp />
        </React.StrictMode>,
      );
    });
} else if (import.meta.env.MODE === "web" && window.location.pathname === "/start-over") {
  // Starting over, for someone who lost every way to unlock (features/start-over): its own root
  void import("@/app/trustedTypes")
    .then(({ installTrustedTypes }) => {
      installTrustedTypes();
      return import("@/features/start-over/StartOverPage");
    })
    .then(({ StartOverApp }) => {
      root.render(
        <React.StrictMode>
          <StartOverApp />
        </React.StrictMode>,
      );
    });
} else if (import.meta.env.MODE === "web") {
  // The web editor, served by a Cilica server at /app (src/ipc/web). A literal at build time, so
  // its bundle leaves out the windows below
  void import("@/app/trustedTypes")
    .then(async ({ installTrustedTypes }) => {
      // Before anything renders: every HTML string from here on goes through the policy
      installTrustedTypes();
      // Everything, or only what's shared with this person (their plan decides). The backend reads
      // the same answer; when the server can't say, only shared notes open
      const [{ ServerClient }, { webScope }] = await Promise.all([
        import("@/ipc/web/server/client"),
        import("@/app/platform"),
      ]);
      const editor = await new ServerClient().webEditor().catch(() => null);
      webScope.onlyShared = editor === null || editor.scope === "shared";
      webScope.upgradeUrl = editor?.upgradeUrl ?? null;
      return import("@/app/WebApp");
    })
    .then(({ WebApp }) => {
      root.render(
        <React.StrictMode>
          <WebApp />
        </React.StrictMode>,
      );
    });
} else if (windowKind === "web" && !isTauri) {
  // The web editor's screens in the browser preview, on the mock backend (`?signedIn&keys=locked`)
  void import("@/app/WebApp").then(({ WebApp }) => {
    root.render(
      <React.StrictMode>
        <WebApp />
      </React.StrictMode>,
    );
  });
} else if (isInstaller) {
  // Cilica Setup's window on Windows (apps/setup), a separate program with its own commands.
  void Promise.all([
    import("@/features/installer/InstallerWindow"),
    import("@/ipc/installer/client"),
  ]).then(([{ InstallerWindow }, { setupApi }]) => {
    root.render(
      <React.StrictMode>
        <InstallerWindow />
      </React.StrictMode>,
    );
    showWhenRendered(() => setupApi.showWindow(), "showWindow");
  });
} else if (isOnboarding) {
  // First-run setup is its own window (shell/onboarding.rs); the main window waits behind it.
  void import("@/features/onboarding/OnboardingWindow")
    .then(({ OnboardingWindow }) => {
      root.render(
        <React.StrictMode>
          <OnboardingWindow />
        </React.StrictMode>,
      );
    })
    .finally(() => showWhenRendered(() => api.showOnboardingWindow(), "showOnboardingWindow"));
} else {
  void import("@/app/App")
    .then(({ App }) => {
      root.render(
        <React.StrictMode>
          <App />
        </React.StrictMode>,
      );
    })
    .finally(() => showWhenRendered(() => api.showMainWindow(), "showMainWindow"));
}
