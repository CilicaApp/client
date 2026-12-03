/**
 * Cilica's own services on the signed-in server: the assistant's models through the server's AI
 * gateway, and Cilica Cloud transcription. Built only from what the server says (its
 * capabilities, the plan and this month's usage) and whether this computer is set up for the
 * account, never from a fixed idea of what a plan includes.
 */
import type {
  AccountStatus,
  AccountUsage,
  EncryptionStatus,
  Entitlements,
  GatewayModel,
  Settings,
  TranscriptionService,
} from "@/ipc/types";
import { usesCilica } from "@/lib/aiModels";

/** Where one service stands for this person. */
export type ServiceState =
  /** Not signed in to a server. */
  | { kind: "signed_out" }
  /** Signed in, waiting for the server to answer. */
  | { kind: "checking" }
  /** The server doesn't offer it. */
  | { kind: "not_offered" }
  /** Offered, but not on this person's plan. `upgradeUrl` is the operator's page, if any. */
  | { kind: "not_included"; upgradeUrl: string | null }
  /** On the plan, but this computer isn't set up for the account yet. */
  | { kind: "needs_device" }
  | { kind: "available" };

export interface ServerServices {
  /** The server's name, when signed in. */
  server: string | null;
  ai: ServiceState;
  /** The models on offer, in the server's order. */
  models: GatewayModel[];
  transcription: ServiceState;
  /** Who transcribes behind the server, when it offers it. */
  relay: TranscriptionService | null;
  usage: AccountUsage | null;
  quotas: Entitlements["quotas"] | null;
}

const NOTHING: ServerServices = {
  server: null,
  ai: { kind: "signed_out" },
  models: [],
  transcription: { kind: "signed_out" },
  relay: null,
  usage: null,
  quotas: null,
};

/** Where both services stand, from the account and this computer's encryption. */
export function serverServices(
  account: AccountStatus | undefined,
  encryption: EncryptionStatus | undefined,
): ServerServices {
  if (!account || account.type === "local") return NOTHING;
  const server = account.connection.server_name;
  const details = account.details;
  if (!details) {
    return { ...NOTHING, server, ai: { kind: "checking" }, transcription: { kind: "checking" } };
  }

  // Offered by the server, included in the plan, and this computer set up: in that order
  const { features, links, ai_models, transcription } = details.server;
  const included = details.entitlements.features;
  const ready = encryption?.type === "ready";
  const state = (offered: boolean, feature: "ai" | "transcription"): ServiceState => {
    if (!offered) return { kind: "not_offered" };
    if (!included.includes(feature)) return { kind: "not_included", upgradeUrl: links.upgrade };
    return ready ? { kind: "available" } : { kind: "needs_device" };
  };
  return {
    server,
    ai: state(features.includes("ai") && ai_models.length > 0, "ai"),
    models: ai_models,
    transcription: state(
      features.includes("transcription") && transcription !== null,
      "transcription",
    ),
    relay: transcription,
    usage: details.entitlements.usage,
    quotas: details.entitlements.quotas,
  };
}

/** Whether a service is worth showing at all: the server offers it. */
export function isOffered(state: ServiceState): boolean {
  return state.kind !== "signed_out" && state.kind !== "not_offered" && state.kind !== "checking";
}

/** What stands in the way, for a status line, or null when nothing does. */
export function serviceProblem(state: ServiceState, what: string): string | null {
  switch (state.kind) {
    case "available":
      return null;
    case "signed_out":
      return `Sign in to a Cilica server in Settings › Account and sync to use ${what}.`;
    case "checking":
      return "Checking with the server…";
    case "not_offered":
      return `This server doesn't offer ${what}.`;
    case "not_included":
      return `${capitalise(what)} isn't included in your plan.${state.upgradeUrl ? " Add it from your account page." : ""}`;
    case "needs_device":
      return "Set up this computer for your account in Settings › Account and sync first.";
  }
}

/** The offers to make after signing in: services on the plan that aren't in use yet. */
export function offersFor(
  services: ServerServices,
  settings: Settings | undefined,
): { transcription: boolean; ai: boolean } {
  return {
    transcription:
      services.transcription.kind === "available" &&
      settings?.transcription.engine !== "cilica_cloud",
    ai: services.ai.kind === "available" && !(settings && usesCilica(settings.ai)),
  };
}

// ---------- Usage ---------- //

/** One service's use this month, as people read it. */
export interface UsageLine {
  /** "1,240 of 5,000 credits", "3 h 20 min of 20 hours", "1,240 credits". */
  used: string;
  /** 0..1 of the allowance, or null when unlimited. */
  fraction: number | null;
  /** "Renews on 1 December." */
  renews: string;
}

const number = (n: number) => Math.round(n).toLocaleString("en-GB");

/** "3 h 20 min", "45 min", "under a minute". */
export function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return seconds > 0 ? "under a minute" : "0 min";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "20 hours", "1 hour", "90 minutes". */
function allowanceDuration(seconds: number): string {
  const hours = seconds / 3600;
  if (Number.isInteger(hours)) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `${number(seconds / 60)} minutes`;
}

/** "Renews on 1 December." from the end of the period, in UTC as the server meters. */
export function renewsLine(usage: AccountUsage): string {
  const day = new Date(usage.period_end).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
  return `Renews on ${day}.`;
}

/** Cilica's own models used this month, or null when the server didn't say. */
export function aiUsage(services: ServerServices): UsageLine | null {
  const { usage, quotas } = services;
  if (!usage) return null;
  const used = usage.ai_credits ?? 0;
  const quota = quotas?.ai_credits_per_month ?? null;
  return {
    used:
      quota === null
        ? `${number(used)} ${used === 1 ? "credit" : "credits"}`
        : `${number(used)} of ${number(quota)} credits`,
    fraction: quota ? Math.min(1, used / quota) : null,
    renews: renewsLine(usage),
  };
}

/** Cilica Cloud transcription used this month, or null when the server didn't say. */
export function transcriptionUsage(services: ServerServices): UsageLine | null {
  const { usage, quotas } = services;
  if (!usage) return null;
  const used = usage.transcription_seconds ?? 0;
  const quota = quotas?.transcription_seconds_per_month ?? null;
  return {
    used:
      quota === null
        ? formatDuration(used)
        : `${formatDuration(used)} of ${allowanceDuration(quota)}`,
    fraction: quota ? Math.min(1, used / quota) : null,
    renews: renewsLine(usage),
  };
}

// ---------- Copy ---------- //

/** "Soniox", or a plain stand-in when the server didn't name one. */
export function relayProvider(relay: TranscriptionService | null): string {
  return relay?.provider.trim() || "the server's transcription service";
}

/** The confirmation before any audio goes to Cilica Cloud, naming who does the work. */
export function relayConsent(relay: TranscriptionService | null, server: string | null) {
  const provider = relayProvider(relay);
  const through = server ?? "your Cilica server";
  return {
    title: `Send meeting audio to ${provider} through ${through}?`,
    body: `While you use Cilica Cloud, the audio of your meetings goes through ${through} to ${provider} to be turned into text. The server passes it on without keeping it, and ${provider}'s terms and privacy policy apply.`,
    confirm: "Use Cilica Cloud",
  };
}

/** How Cilica Cloud reads under "Service". */
export function relayHint(relay: TranscriptionService | null, server: string | null): string {
  const provider = relayProvider(relay);
  const pace = relay?.transport === "file" ? " Text appears after each pause." : "";
  return `${capitalise(provider)} through ${server ?? "your Cilica server"}, in your plan. No key needed.${pace}`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
