/**
 * The words for a server and an account's plan: what each feature is called, what the plan
 * includes with its limits (a missing quota is unlimited), and what its state means for people.
 * Built only from what the server sends, never from a fixed idea of what a plan includes.
 */
import type {
  EntitlementState,
  Entitlements,
  OperatorLinks,
  ServerFeature,
  SignUpPolicy,
} from "@/ipc/types";

/** What each feature is called in the app. */
export const FEATURE_LABELS: Record<ServerFeature, string> = {
  sync: "Sync across your devices",
  backup: "Encrypted backup",
  web_editor: "Notes in your browser",
  sharing: "Sharing",
  link_sharing: "Sharing by link",
  collaboration: "Editing together",
  transcription: "Cloud transcription",
  ai: "Cilica without your own key",
  remote_tasks: "Tasks while your computer is off",
  passkey_unlock: "Unlock with a passkey",
};

/** Every feature a server can offer, in the order the app lists them. */
export const SERVER_FEATURES = Object.keys(FEATURE_LABELS) as ServerFeature[];

/** The features in running text: "sync across your devices, sharing and cloud transcription". */
export function featureList(features: readonly ServerFeature[]): string {
  // Lower-case each label, except the ones that start with a name
  const labels = features
    .map((f) => FEATURE_LABELS[f])
    .map((l) => (l.startsWith("Cilica") ? l : `${l.charAt(0).toLowerCase()}${l.slice(1)}`));
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/** Who can create an account, as a short line for people choosing a server. */
export function signUpLine(policy: SignUpPolicy): string {
  switch (policy) {
    case "open":
      return "Anyone can create an account.";
    case "invite":
      return "Invite only. Ask whoever runs it for an invite.";
    case "domains":
      return "Open to email addresses its admin allows.";
    case "closed":
      return "Not taking new accounts. You can still sign in with one you have.";
  }
}

/** Who can create an account, in a few words beside a server's address. */
export function signUpShort(policy: SignUpPolicy): string {
  switch (policy) {
    case "open":
      return "Anyone can join";
    case "invite":
      return "Invite only";
    case "domains":
      return "Some email addresses";
    case "closed":
      return "Not taking new accounts";
  }
}

/** One thing a plan includes, with its limit. */
export interface PlanLine {
  feature: ServerFeature;
  label: string;
  /** "Up to 10 GB", "Unlimited". */
  limit: string;
}

/** 1.5 GB, 500 MB. */
export function formatStorage(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const rounded = value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1);
  return `${rounded} ${units[unit]}`;
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** The limit that applies to a feature, as people read it. */
function limitFor(feature: ServerFeature, quotas: Entitlements["quotas"]): string {
  switch (feature) {
    case "sync":
    case "backup":
      return quotas.storage_bytes == null
        ? "Unlimited storage"
        : `Up to ${formatStorage(quotas.storage_bytes)}`;
    case "transcription": {
      const seconds = quotas.transcription_seconds_per_month;
      if (seconds == null) return "Unlimited";
      const hours = seconds / 3600;
      return hours >= 1
        ? `${count(Math.round(hours * 10) / 10, "hour", "hours")} a month`
        : `${count(Math.round(seconds / 60), "minute", "minutes")} a month`;
    }
    case "ai":
      return quotas.ai_credits_per_month == null
        ? "Unlimited"
        : `${count(quotas.ai_credits_per_month, "credit", "credits")} a month`;
    case "remote_tasks":
      return quotas.remote_tasks == null
        ? "Unlimited"
        : count(quotas.remote_tasks, "task", "tasks");
    default:
      return "Included";
  }
}

/** What the plan includes, in the server's order, each with its limit. */
export function planLines(entitlements: Entitlements): PlanLine[] {
  const lines = entitlements.features.map((feature) => ({
    feature,
    label: FEATURE_LABELS[feature],
    limit: limitFor(feature, entitlements.quotas),
  }));
  // Storage is shared by sync and backup: say it once
  const both = lines.some((l) => l.feature === "sync") && lines.some((l) => l.feature === "backup");
  return both
    ? lines.map((l) => (l.feature === "backup" ? { ...l, limit: "Included" } : l))
    : lines;
}

/** Seats on the plan, when it sets a number. */
export function seatsLine(entitlements: Entitlements): string | null {
  const seats = entitlements.quotas.seats;
  return seats == null ? null : count(seats, "seat", "seats");
}

/** 12 March 2027 */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

/** The plan's state as a chip and, when it needs one, a plain explanation. */
export function planState(entitlements: Entitlements): {
  tone: "success" | "warning" | "danger";
  label: string;
  explanation: string | null;
} {
  const until = entitlements.valid_until ? formatDate(entitlements.valid_until) : null;
  const state: EntitlementState = entitlements.state;
  switch (state) {
    case "active":
      return {
        tone: "success",
        label: "Active",
        explanation: until ? `Runs until ${until}.` : null,
      };
    case "grace":
      return {
        tone: "warning",
        label: "Ending",
        explanation: `${until ? `Your plan ended on ${until}. ` : "Your plan has ended. "}Everything keeps working for a short while. Renew it to keep ${entitlements.plan.name}.`,
      };
    case "lapsed":
      return {
        tone: "danger",
        label: "Ended",
        explanation: `Your plan has ended, so this account is back on ${entitlements.plan.name}. Your notes on this computer are untouched.`,
      };
  }
}

/** The operator's links that are set, labelled, in the order people need them. */
export function operatorLinks(links: OperatorLinks): { label: string; url: string }[] {
  const all = [
    { label: "Upgrade", url: links.upgrade },
    { label: "Manage billing", url: links.billing },
    { label: "Privacy", url: links.privacy },
    { label: "Support", url: links.support },
  ];
  return all.filter((l): l is { label: string; url: string } => Boolean(l.url));
}
