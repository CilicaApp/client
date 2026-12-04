/** Test fixtures: an account signed in to a server offering Cilica's own services. */
import type {
  AccountDetails,
  AccountStatus,
  EncryptionStatus,
  TranscriptionService,
} from "@/ipc/types";

export const SONIOX: TranscriptionService = {
  provider: "Soniox",
  protocol: "soniox",
  transport: "stream",
  live_speakers: true,
};

export const READY: EncryptionStatus = {
  type: "ready",
  recovery_key_saved: true,
  password_unlock: false,
};

/** Signed in to a server offering both services, on a plan with `included`. */
export function signedIn(
  included: AccountDetails["entitlements"]["features"],
  over: Partial<AccountDetails["server"]> = {},
): AccountStatus {
  const details: AccountDetails = {
    server: {
      url: "https://cloud.cilica.si",
      name: "Cilica Cloud",
      version: "1",
      sign_in: { password: true, passkey: true, social: [] },
      sign_up: "open",
      features: ["sync", "transcription", "ai"],
      links: { upgrade: "https://cilica.si/pricing", billing: null, privacy: null, support: null },
      max_upload_bytes: 1,
      ai_models: [
        {
          id: "sonnet",
          display_name: "Claude Sonnet",
          protocol: "anthropic",
          context_window: null,
        },
      ],
      transcription: SONIOX,
      ...over,
    },
    account: { id: "u", email: "a@b.c", name: "A", email_verified: true },
    entitlements: {
      plan: { id: "plus", name: "Plus" },
      addons: [],
      features: included,
      quotas: {
        storage_bytes: null,
        transcription_seconds_per_month: 20 * 3600,
        ai_credits_per_month: 5000,
        seats: null,
        remote_tasks: null,
      },
      state: "active",
      valid_until: null,
      usage: {
        period_start: "2026-11-01T00:00:00Z",
        period_end: "2026-12-01T00:00:00Z",
        ai_credits: 1240,
        transcription_seconds: 12_000,
        storage_bytes: 0,
      },
    },
    checked_at: "2026-11-26T10:00:00Z",
  };
  return {
    type: "signed_in",
    connection: {
      url: details.server.url,
      server_name: "Cilica Cloud",
      account_id: "u",
      account_email: "a@b.c",
      signed_in_at: "2026-11-26T10:00:00Z",
    },
    details,
    problem: null,
  };
}
