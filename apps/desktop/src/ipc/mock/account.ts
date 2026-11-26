/**
 * Servers and accounts in the browser preview. Any address finds a server: `cloud.cilica.si` is
 * Cilica Cloud with a paid plan and operator links, anything else a self-hosted "Home server".
 * An address with "offline" in it can't be reached and one with "old" is too old. Sign-in is
 * approved by itself after a few seconds (declined when the address has "decline" in it).
 *
 * URL flags: `?signedIn` starts signed in to Cilica Cloud; `&plan=grace` or `&plan=lapsed`
 * shows a plan that has ended. Cilica Cloud offers its own models and cloud transcription
 * (Soniox); the plan includes transcription, and the AI add-on with `&ai`. `&relay=file` makes
 * the transcription provider a file-based one (OpenAI).
 */
import type {
  AccountDetails,
  AccountStatus,
  AppError,
  EntitlementState,
  ServerInfo,
  SignInCode,
} from "@/ipc/types";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { appError, iso, newId, time } from "./util";

/** How long the pretend person takes to approve in the browser. */
const APPROVE_MS = 4000;

/** A typed address in its normal form, or the error the real backend would give. */
function normalise(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw appError("invalid", "Enter your server's address, like notes.example.com.");
  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw appError("invalid", `“${trimmed}” isn't a web address. Check it and try again.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // A bare address on this computer is a local server without TLS
  if (local && !trimmed.includes("://")) url = new URL(`http://${trimmed}`);
  if (url.protocol === "http:" && !local)
    throw appError(
      "invalid",
      "Use https:// for this server. Cilica only connects without encryption to a server on this computer, so nobody can read your sign-in on the way.",
    );
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw appError("invalid", "Use an address that starts with https://.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** A URL flag, when running in a browser. */
function flag(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

/** The server the preview pretends lives at `url`. */
function serverAt(url: string): ServerInfo {
  const host = new URL(url).host;
  if (host.includes("offline"))
    throw appError(
      "upstream",
      `Cilica could not reach ${host}. Check the address and your internet connection, then try again.`,
    );
  if (host.includes("old"))
    throw appError(
      "invalid",
      "This server is too old for this version of Cilica. Ask whoever runs it to update it.",
    );
  const cloud = host === "cloud.cilica.si";
  return {
    url,
    name: cloud ? "Cilica Cloud" : "Home server",
    version: "0.1.0",
    sign_in: { password: true, magic_link: cloud, passkey: true, social: cloud ? ["google"] : [] },
    sign_up: cloud ? "open" : "invite",
    features: cloud
      ? ["sync", "backup", "web_editor", "sharing", "transcription", "ai"]
      : ["sync", "backup"],
    links: cloud
      ? {
          upgrade: "https://cilica.si/pricing",
          billing: "https://cilica.si/billing",
          privacy: "https://cilica.si/privacy",
          support: "https://cilica.si/support",
        }
      : { upgrade: null, billing: null, privacy: null, support: null },
    max_upload_bytes: 512 * 1024 * 1024,
    ai_models: cloud
      ? [
          {
            id: "cilica-sonnet",
            display_name: "Claude Sonnet",
            protocol: "anthropic",
            context_window: 200_000,
          },
          {
            id: "cilica-haiku",
            display_name: "Claude Haiku",
            protocol: "anthropic",
            context_window: 200_000,
          },
          {
            id: "open-weights",
            display_name: "Qwen 3 (open weights)",
            protocol: "openai",
            context_window: 32_000,
          },
        ]
      : [],
    transcription: cloud
      ? flag("relay") === "file"
        ? { provider: "OpenAI", protocol: "openai", transport: "file", live_speakers: false }
        : { provider: "Soniox", protocol: "soniox", transport: "stream", live_speakers: true }
      : null,
  };
}

/** The account and plan the preview signs in to. */
function detailsFor(server: ServerInfo, state: EntitlementState): AccountDetails {
  const cloud = server.name === "Cilica Cloud";
  return {
    server,
    account: { id: "user_1", email: "neo@example.com", name: "Neo", email_verified: true },
    entitlements: {
      plan: cloud ? { id: "plus", name: "Cilica Plus" } : { id: "default", name: "Everyone" },
      addons: [],
      features: cloud
        ? [
            "sync",
            "backup",
            "web_editor",
            "sharing",
            "transcription",
            ...(flag("ai") !== null ? (["ai"] as const) : []),
          ]
        : server.features,
      quotas: cloud
        ? {
            storage_bytes: 50 * 1024 ** 3,
            transcription_seconds_per_month: 20 * 3600,
            ai_credits_per_month: flag("ai") !== null ? 5000 : null,
            seats: null,
            remote_tasks: null,
          }
        : {
            storage_bytes: null,
            transcription_seconds_per_month: null,
            ai_credits_per_month: null,
            seats: null,
            remote_tasks: null,
          },
      state,
      valid_until:
        state === "active" && !cloud
          ? null
          : iso(Date.now() + (state === "active" ? 30 : -3) * time.DAY),
      usage: usageThisMonth(),
    },
    checked_at: iso(),
  };
}

/** A little of this month's allowances used. */
function usageThisMonth(): AccountDetails["entitlements"]["usage"] {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return {
    period_start: start.toISOString(),
    period_end: end.toISOString(),
    ai_credits: 1240,
    transcription_seconds: 3 * 3600 + 20 * 60,
    storage_bytes: 1.2 * 1024 ** 3,
  };
}

function signedIn(details: AccountDetails): AccountStatus {
  return {
    type: "signed_in",
    connection: {
      url: details.server.url,
      server_name: details.server.name,
      account_id: details.account.id,
      account_email: details.account.email,
      signed_in_at: iso(),
    },
    details,
    problem: null,
  };
}

/** The status the preview opens with, from the URL flags. */
function initialStatus(): AccountStatus {
  const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  if (!params?.has("signedIn")) return { type: "local" };
  const plan = params.get("plan");
  const state: EntitlementState = plan === "grace" || plan === "lapsed" ? plan : "active";
  return signedIn(detailsFor(serverAt("https://cloud.cilica.si"), state));
}

export function accountCommands(
  { emit }: Pick<MockContext, "emit">,
  onChange: (status: AccountStatus) => void = () => {},
) {
  const timers = new Timers();
  let status = initialStatus();
  let pending: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;

  const finish = (id: string, error: AppError | null) =>
    emit({ type: "sign_in_finished", id, error });
  const change = (next: AccountStatus) => {
    status = next;
    emit({ type: "account_changed", status });
    onChange(status);
  };

  return {
    accountStatus: (): AccountStatus => status,
    accountRefresh: (): AccountStatus => {
      if (status.type === "signed_in" && status.details) {
        status = { ...status, details: { ...status.details, checked_at: iso() } };
      }
      return status;
    },
    accountInspectServer: (address: string): ServerInfo => serverAt(normalise(address)),
    accountStartSignIn: (address: string): SignInCode => {
      if (status.type === "signed_in")
        throw appError(
          "conflict",
          `You're signed in to ${status.connection.server_name}. Sign out first to use another server.`,
        );
      const server = serverAt(normalise(address));
      if (pending) {
        timers.stop(pending.timer);
        finish(pending.id, appError("cancelled", "Sign-in cancelled."));
      }
      const id = newId("signin");
      const declined = address.includes("decline");
      const timer = timers.later(APPROVE_MS, () => {
        pending = null;
        if (declined) {
          finish(
            id,
            appError(
              "permission_denied",
              "The sign-in was declined in your browser. Start again if that was a mistake.",
            ),
          );
          return;
        }
        change(signedIn(detailsFor(server, "active")));
        finish(id, null);
      });
      pending = { id, timer };
      return {
        id,
        user_code: "WDJB-MJHT",
        verification_uri: `${server.url}/device`,
        verification_uri_complete: `${server.url}/device?user_code=WDJB-MJHT`,
        server,
      };
    },
    accountCancelSignIn: (): null => {
      if (pending) {
        timers.stop(pending.timer);
        finish(pending.id, appError("cancelled", "Sign-in cancelled."));
        pending = null;
      }
      return null;
    },
    accountSignOut: (): AccountStatus => {
      if (pending) timers.stop(pending.timer);
      pending = null;
      change({ type: "local" });
      return status;
    },
    dispose: () => timers.clear(),
  };
}
