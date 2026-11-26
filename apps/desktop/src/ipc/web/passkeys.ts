/**
 * Passkeys in the browser (docs/sync/crypto.md §11): asking a passkey for its PRF output, signing
 * in with one, and registering one. The PRF output is the one secret here; it stays in this page,
 * and every assertion or registration sent to Better Auth leaves out `clientExtensionResults`, where
 * the browser puts it.
 *
 * The server's sign-in page asks for the same output when someone signs in with a passkey on their
 * way to `/app` or `/unlock`, and hands it over in `sessionStorage` (see `takeSignInSecret`), so
 * signing in and unlocking take one touch.
 */
import {
  type AuthenticationResponseJSON,
  browserSupportsWebAuthn,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  startAuthentication,
  startRegistration,
  WebAuthnError,
} from "@simplewebauthn/browser";
import { fromBase64Url, toBase64Url } from "./bytes";
import type { WebCore } from "./core/core";
import { deviceName } from "./device";
import type { ServerClient } from "./server/client";

/** Where the sign-in page leaves a passkey's PRF output for the page it signs in to. */
const SIGN_IN_SECRET = "cilica.passkey-unlock";

/** How long that output stays usable after signing in. */
const SIGN_IN_SECRET_MS = 2 * 60_000;

/** How long the browser's prompt waits. */
const PROMPT_MS = 120_000;

/** A passkey's answer: which credential it was, and its PRF output. */
export interface PasskeyTouch {
  credentialId: string;
  prf: Uint8Array;
}

/** Why a passkey couldn't be used, for people. */
export class PasskeyError extends Error {
  constructor(
    readonly code: "cancelled" | "no_prf" | "unsupported" | "known" | "stale_session",
    message: string,
  ) {
    super(message);
    this.name = "PasskeyError";
  }
}

// ---------- Passkeys ---------- //

/** Passkey ceremonies for one server, with the PRF input every client asks for. */
export class Passkeys {
  constructor(
    private readonly client: ServerClient,
    private readonly prfSalt: Uint8Array,
  ) {}

  /** Whether this browser can use passkeys at all. */
  static supported(): boolean {
    return browserSupportsWebAuthn();
  }

  /**
   * Asks one of `credentialIds` (any passkey for this site when empty) for its PRF output, without
   * telling the server: the challenge is local, since nothing is signed in.
   */
  async touch(credentialIds: string[]): Promise<PasskeyTouch> {
    const options: PublicKeyCredentialRequestOptionsJSON = {
      challenge: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      rpId: location.hostname,
      allowCredentials: credentialIds.map((id) => ({ id, type: "public-key" })),
      userVerification: "required",
      timeout: PROMPT_MS,
    };
    const response = await this.authenticate(options);
    return { credentialId: response.id, prf: this.prfOf(response.clientExtensionResults) };
  }

  /** Signs in with a passkey and gets its PRF output in the same touch. */
  async signIn(): Promise<PasskeyTouch> {
    const options =
      (await this.client.passkeyAuthenticateOptions()) as unknown as PublicKeyCredentialRequestOptionsJSON;
    const response = await this.authenticate(options);
    const { clientExtensionResults, ...assertion } = response;
    await this.client.passkeyVerifyAuthentication(assertion);
    return { credentialId: response.id, prf: this.prfOf(clientExtensionResults) };
  }

  /**
   * Registers a new passkey for the signed-in account and gets its PRF output, asking a second
   * time when the passkey doesn't answer during registration (most don't yet).
   */
  async register(): Promise<PasskeyTouch> {
    let options: PublicKeyCredentialCreationOptionsJSON;
    try {
      options =
        (await this.client.passkeyRegisterOptions()) as unknown as PublicKeyCredentialCreationOptionsJSON;
    } catch (error) {
      throw staleSession(error) ?? error;
    }
    const extensions = { ...options.extensions, prf: { eval: { first: this.prfSalt } } };
    let response: RegistrationResponseJSON;
    try {
      response = await startRegistration({
        optionsJSON: { ...options, extensions } as PublicKeyCredentialCreationOptionsJSON,
      });
    } catch (error) {
      const failure = prompted(error);
      if (failure.code === "known") return this.existing();
      throw failure;
    }

    // Better Auth keeps the passkey; the PRF answer stays here
    const { clientExtensionResults, ...registration } = response;
    try {
      await this.client.passkeyVerifyRegistration(registration, deviceName());
    } catch (error) {
      throw staleSession(error) ?? error;
    }
    const results = clientExtensionResults as {
      prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
    };
    if (results.prf?.enabled === false) throw noPrf();
    const first = results.prf?.results?.first;
    if (first) return { credentialId: response.id, prf: new Uint8Array(first) };
    return this.touch([response.id]);
  }

  /**
   * This device already has a passkey for the account: one that only signs in is touched so it can
   * unlock too. When every passkey already unlocks, there's nothing to add here.
   */
  private async existing(): Promise<PasskeyTouch> {
    const { passkeys } = await this.client.passkeys();
    const signInOnly = passkeys
      .filter((passkey) => !passkey.unlock)
      .map((passkey) => passkey.credentialId);
    if (signInOnly.length === 0) {
      throw new PasskeyError(
        "known",
        "This device's passkey already unlocks your notes. To add another, use a different device or a security key.",
      );
    }
    return this.touch(signInOnly);
  }

  /** Runs the browser's prompt with the PRF input added. */
  private async authenticate(
    options: PublicKeyCredentialRequestOptionsJSON,
  ): Promise<AuthenticationResponseJSON> {
    const extensions = { ...options.extensions, prf: { eval: { first: this.prfSalt } } };
    try {
      return await startAuthentication({
        optionsJSON: { ...options, extensions } as PublicKeyCredentialRequestOptionsJSON,
      });
    } catch (error) {
      throw prompted(error);
    }
  }

  /** The PRF output from an assertion, or why there isn't one. */
  private prfOf(results: AuthenticationResponseJSON["clientExtensionResults"]): Uint8Array {
    const first = (results as { prf?: { results?: { first?: ArrayBuffer } } }).prf?.results?.first;
    if (!first) throw noPrf();
    return new Uint8Array(first);
  }
}

// ---------- Allowing a passkey to unlock ---------- //

/**
 * Seals the account bundle to the key a passkey's PRF output derives, certified by the account key,
 * and lets that passkey unlock the account (crypto.md §11). Used when adding a passkey in the web
 * editor, and on `/unlock` when the app hands over its bundle.
 */
export async function allowPasskey(
  core: WebCore,
  client: ServerClient,
  input: { accountId: string; bundle: Uint8Array; credentialId: string; prf: Uint8Array },
): Promise<void> {
  const passkeyPk = core.passkeyPublicKey(input.prf, input.accountId);
  const { certificate, wrap } = core.passkeyAdd({
    bundle: input.bundle,
    accountId: input.accountId,
    credentialId: input.credentialId,
    passkeyPk,
    createdAtMs: Date.now(),
  });
  const { passkeys } = await client.passkeys();
  const row = passkeys.find((passkey) => passkey.credentialId === input.credentialId);
  if (!row) {
    throw new PasskeyError(
      "cancelled",
      "The server didn't keep the new passkey. Try adding it again.",
    );
  }
  await client.allowPasskey(row.id, {
    certificate: toBase64Url(certificate),
    wrap: toBase64Url(wrap),
  });
}

// ---------- One touch from the sign-in page ---------- //

/**
 * The PRF output the server's sign-in page left when someone signed in with a passkey on their way
 * here, removed as it's read so it's used at most once. Null when there's none or it's too old.
 */
export function takeSignInSecret(): PasskeyTouch | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(SIGN_IN_SECRET);
    sessionStorage.removeItem(SIGN_IN_SECRET);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { credentialId?: unknown; prf?: unknown; at?: unknown };
    if (typeof value.credentialId !== "string" || typeof value.prf !== "string") return null;
    if (typeof value.at !== "number" || Date.now() - value.at > SIGN_IN_SECRET_MS) return null;
    const prf = fromBase64Url(value.prf);
    return prf.length === 32 ? { credentialId: value.credentialId, prf } : null;
  } catch {
    return null;
  }
}

// ---------- Errors ---------- //

/** The browser's prompt failed: cancelled, or a passkey the account already has. */
function prompted(error: unknown): PasskeyError {
  if (
    error instanceof WebAuthnError &&
    error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED"
  ) {
    return new PasskeyError("known", "This device already has a passkey for your account.");
  }
  if (!browserSupportsWebAuthn()) {
    return new PasskeyError(
      "unsupported",
      "This browser can't use passkeys. Try another browser, or use another way to unlock.",
    );
  }
  return new PasskeyError(
    "cancelled",
    "The passkey prompt closed before it finished. Try again when you're ready.",
  );
}

/** A passkey that can sign in but not unlock. */
function noPrf(): PasskeyError {
  return new PasskeyError(
    "no_prf",
    "This passkey can sign you in but can't unlock your notes. Try a passkey saved in iCloud Keychain, Google Password Manager or a security key, or use another way to unlock.",
  );
}

/** Better Auth wants a recent sign-in before adding a passkey. */
function staleSession(error: unknown): PasskeyError | null {
  const code = (error as { code?: string } | null)?.code ?? "";
  if (!/SESSION_NOT_FRESH|SESSION_EXPIRED|FRESH/i.test(code)) return null;
  return new PasskeyError(
    "stale_session",
    "For your security, sign in again before adding a passkey.",
  );
}
