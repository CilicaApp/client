/**
 * Servers and accounts in the browser preview. Any address finds a server: `cloud.cilica.si` is
 * Cilica Cloud with a paid plan and operator links, anything else a self-hosted "Home server".
 * An address with "offline" in it can't be reached and one with "old" is too old. A password
 * sign-in takes any email and password but "wrong"; an email with "2fa" in it then asks for a
 * code, which takes anything but "000000". A browser (passkey) sign-in is approved by itself
 * after a few seconds (declined when the address has "decline" in it).
 *
 * URL flags: `?signedIn` starts signed in to Cilica Cloud; `&plan=grace` or `&plan=lapsed`
 * shows a plan that has ended. `?fresh` makes signing in to Cilica Cloud create a new account: no
 * keys yet and a free plan without sync, which turns paid the first time the app asks again a few
 * seconds after signing in (as if the person paid in the browser). Cilica Cloud offers its own models and cloud transcription
 * (Soniox); the plan includes transcription, and the AI add-on with `&ai`. `&relay=file` makes
 * the transcription provider a file-based one (OpenAI).
 */
import type {
  AccountDetails,
  AccountStatus,
  AppError,
  BrowserSignIn,
  EntitlementState,
  PasswordSignIn,
  ServerInfo,
} from "@/ipc/types";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { appError, flag, iso, newId, time } from "./util";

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
    sign_in: { password: true, passkey: true, social: cloud ? ["google"] : [] },
    sign_up: cloud ? "open" : "invite",
    features: cloud
      ? ["sync", "backup", "web_editor", "sharing", "transcription", "ai", "remote_tasks"]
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

/** How long after signing in the pretend new account has paid for its plan (with `?fresh`). */
const PAY_MS = 5000;

/** The account and plan the preview signs in to. `unpaid` is a new Cilica Cloud account. */
function detailsFor(server: ServerInfo, state: EntitlementState, unpaid = false): AccountDetails {
  const cloud = server.name === "Cilica Cloud";
  if (cloud && unpaid) {
    const paid = detailsFor(server, state);
    return {
      ...paid,
      entitlements: {
        ...paid.entitlements,
        plan: { id: "free", name: "Free" },
        features: [],
        valid_until: null,
      },
    };
  }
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
            ...(flag("ai") !== null ? (["ai", "remote_tasks"] as const) : []),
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
  onChange: (status: AccountStatus, withPassword: boolean) => void = () => {},
) {
  const timers = new Timers();
  let status = initialStatus();
  let pending: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let awaitingCode: ServerInfo | null = null;

  const finish = (id: string, error: AppError | null) =>
    emit({ type: "sign_in_finished", id, error });
  const change = (next: AccountStatus, withPassword = false) => {
    status = next;
    emit({ type: "account_changed", status });
    onChange(status, withPassword);
  };
  const signInTo = (server: ServerInfo): AccountStatus => {
    awaitingCode = null;
    change(signedIn(detailsFor(server, "active", flag("fresh") !== null)), true);
    return status;
  };
  const notSignedIn = () => {
    if (status.type === "signed_in")
      throw appError(
        "conflict",
        `You're signed in to ${status.connection.server_name}. Sign out first to use another server.`,
      );
  };

  return {
    accountStatus: (): AccountStatus => status,
    accountRefresh: (): AccountStatus => {
      if (
        status.type === "signed_in" &&
        status.details?.entitlements.plan.id === "free" &&
        Date.now() - Date.parse(status.connection.signed_in_at) >= PAY_MS
      ) {
        change(signedIn(detailsFor(status.details.server, "active")));
        return status;
      }
      if (status.type === "signed_in" && status.details) {
        status = { ...status, details: { ...status.details, checked_at: iso() } };
      }
      return status;
    },
    accountInspectServer: (address: string): ServerInfo => serverAt(normalise(address)),
    accountSignInWithPassword: (
      address: string,
      email: string,
      password: string,
    ): PasswordSignIn => {
      notSignedIn();
      const server = serverAt(normalise(address));
      if (password === "wrong")
        throw appError("permission_denied", "That email and password don't match.");
      if (email.includes("2fa")) {
        awaitingCode = server;
        return { type: "needs_code", server };
      }
      return { type: "signed_in", status: signInTo(server) };
    },
    accountVerifyCode: (code: string, _backup: boolean): AccountStatus => {
      if (!awaitingCode)
        throw appError("invalid", "That sign-in has ended. Sign in again with your password.");
      if (code.trim() === "000000")
        throw appError("invalid", "That code isn't right. Check it and try again.");
      return signInTo(awaitingCode);
    },
    accountCancelCode: (): null => {
      awaitingCode = null;
      return null;
    },
    accountStartSignIn: (address: string): BrowserSignIn => {
      notSignedIn();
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
              "The sign-in was cancelled in your browser. Start again if that was a mistake.",
            ),
          );
          return;
        }
        change(signedIn(detailsFor(server, "active", flag("fresh") !== null)));
        finish(id, null);
      });
      pending = { id, timer };
      return {
        id,
        url: `${server.url}/desktop-sign-in?client_id=cilica-desktop&state=${id}`,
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
