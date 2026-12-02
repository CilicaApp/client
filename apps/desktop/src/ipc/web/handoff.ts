/**
 * `/unlock`, the page the desktop app opens in the person's browser for what its own window can't
 * do: touch a passkey (docs/sync/crypto.md §11, §18). The link's fragment names a key relay and
 * carries its secret, which never reaches the server.
 *
 * - `#unlock=<relay>.<secret>`: a new computer is waiting. The passkey (signing in too, when this
 *   browser isn't) opens the account bundle sealed to it, and the bundle goes into the relay
 *   sealed under the secret.
 * - `#add=<relay>.<secret>`: the app put its bundle in the relay. This browser registers a passkey
 *   and lets it unlock, then ends the relay.
 *
 * Nothing is kept once the page closes: no vault and no device. The fragment is kept in
 * `sessionStorage` only while the person signs in on the way.
 */
import { fromBase64Url, toBase64Url, wipe } from "./bytes";
import { loadWebCore, RelayPurpose, type WebCore } from "./core/core";
import { allowPasskey, PasskeyError, Passkeys } from "./passkeys";
import { ServerClient, ServerError } from "./server/client";

/** Where the fragment waits while the person signs in. */
const KEPT = "cilica.passkey-handoff";

/** What the app asked this page to do. */
export interface Handoff {
  mode: "unlock" | "add";
  relayId: string;
  secret: Uint8Array;
}

/** Why the page can't finish, for people. */
export class HandoffError extends Error {
  constructor(
    readonly code: "expired" | "other_account" | "sign_in_again" | "not_ready",
    message: string,
  ) {
    super(message);
    this.name = "HandoffError";
  }
}

// ---------- The link ---------- //

/**
 * The handoff in this page's fragment, which is then taken out of the address bar and history,
 * or the one kept while signing in. Null when the link is incomplete.
 */
export function readHandoff(): Handoff | null {
  const fromLink = parseFragment(location.hash.slice(1));
  if (fromLink) {
    keep(fragmentOf(fromLink));
    history.replaceState(null, "", location.pathname);
    return fromLink;
  }
  try {
    return parseFragment(sessionStorage.getItem(KEPT) ?? "");
  } catch {
    return null;
  }
}

/** Forgets the handoff once it's done or abandoned. */
export function forgetHandoff(): void {
  try {
    sessionStorage.removeItem(KEPT);
  } catch {
    // Nothing kept
  }
}

/** `unlock=<uuid>.<43 base64url>` or `add=…`. */
export function parseFragment(fragment: string): Handoff | null {
  const match = /^(unlock|add)=([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(
    fragment,
  );
  if (!match) return null;
  const secret = fromBase64Url(match[3] as string);
  if (secret.length !== 32) return null;
  return {
    mode: match[1] as Handoff["mode"],
    relayId: match[2] as string,
    secret,
  };
}

/** The fragment for a handoff, as the app wrote it. */
function fragmentOf(handoff: Handoff): string {
  return `${handoff.mode}=${handoff.relayId}.${toBase64Url(handoff.secret)}`;
}

/** Keeps the fragment for the way back from signing in. */
function keep(fragment: string): void {
  try {
    sessionStorage.setItem(KEPT, fragment);
  } catch {
    // Private browsing: signing in first means opening the link from the app again
  }
}

// ---------- The work ---------- //

/** Does what the link asks, with the server's client and the browser's crypto core. */
export class HandoffRunner {
  private constructor(
    private readonly core: WebCore,
    private readonly client: ServerClient,
    private readonly passkeys: Passkeys,
  ) {}

  /** Loads the crypto core. */
  static async load(): Promise<HandoffRunner> {
    const core = await loadWebCore();
    const client = new ServerClient();
    return new HandoffRunner(
      core,
      client,
      new Passkeys(client, core.passkeyPrfSalt()),
    );
  }

  /** Whether this browser is signed in. */
  async signedIn(): Promise<boolean> {
    return (await this.client.session().catch(() => null)) !== null;
  }

  /**
   * Unlocks the waiting computer: touches the passkey (signing in with it when this browser isn't
   * signed in), opens the bundle sealed to it, and relays the bundle sealed under the link's
   * secret. The computer checks the keys against the ones it pinned.
   */
  async unlock(handoff: Handoff): Promise<void> {
    // One touch: sign in with the passkey, or just ask it when already signed in
    let touch: Awaited<ReturnType<Passkeys["touch"]>>;
    if (await this.signedIn()) {
      const { passkeys } = await this.client.passkeys();
      touch = await this.passkeys.touch(
        passkeys.filter((p) => p.unlock).map((p) => p.credentialId),
      );
    } else {
      touch = await this.passkeys.signIn();
    }

    // The bundle sealed to that passkey, at the account's published keys
    let bundle: Uint8Array | null = null;
    try {
      const { accountId, published, generation } = await this.account();
      const { wrap } = await this.client
        .passkeyWrap(touch.credentialId)
        .catch((error: unknown) => {
          throw error instanceof ServerError && error.status === 404
            ? cantUnlock()
            : error;
        });
      bundle = this.core.passkeyOpen(
        touch.prf,
        accountId,
        fromBase64Url(wrap),
        published,
        generation,
      );
      const sealed = this.core.relaySeal({
        key: handoff.secret,
        accountId,
        relayId: handoff.relayId,
        purpose: RelayPurpose.Unlock,
        bundle,
      });
      await this.client
        .fillRelay(handoff.relayId, toBase64Url(sealed))
        .catch((error: unknown) => {
          throw relayEnded(error);
        });
    } finally {
      wipe(touch.prf, ...(bundle ? [bundle] : []));
    }
  }

  /**
   * Adds a passkey with the bundle the app put in the relay: opens it, registers the passkey,
   * certifies its key and seals the bundle to it, then ends the relay.
   */
  async add(handoff: Handoff): Promise<void> {
    const { accountId, published, generation } = await this.account();
    const relay = await this.client
      .relay(handoff.relayId)
      .catch((error: unknown) => {
        throw relayEnded(error);
      });
    if (!relay.sealed) {
      throw new HandoffError(
        "not_ready",
        "Cilica hasn't finished getting ready. Go back to Cilica and choose Add a passkey again.",
      );
    }
    const bundle = this.core.relayOpen({
      key: handoff.secret,
      accountId,
      relayId: handoff.relayId,
      purpose: RelayPurpose.AddPasskey,
      sealed: fromBase64Url(relay.sealed),
      expected: published,
      generation,
    });
    try {
      const touch = await this.passkeys.register();
      try {
        await allowPasskey(this.core, this.client, {
          accountId,
          bundle,
          ...touch,
        });
      } finally {
        wipe(touch.prf);
      }
    } finally {
      wipe(bundle);
    }
    await this.client.endRelay(handoff.relayId).catch(() => {
      // It expires by itself
    });
  }

  /** Signs out here, so the person can sign in again (fresh) or as another account. */
  async signOut(): Promise<void> {
    await this.client.signOut().catch(() => {
      // Already signed out
    });
  }

  /** The signed-in account and its published keys. */
  private async account() {
    const [me, directory] = await Promise.all([
      this.client.me(),
      this.client.keyStatus(),
    ]);
    if (!directory.account) {
      throw new HandoffError(
        "other_account",
        "This account has no encryption keys yet. Sign in here with the account Cilica uses.",
      );
    }
    return {
      accountId: me.account.id,
      published: {
        signPk: fromBase64Url(directory.account.signPk),
        encPk: fromBase64Url(directory.account.encPk),
      },
      generation: directory.account.generation ?? 0,
    };
  }
}

/** The passkey signs in but the account never let it unlock. */
function cantUnlock(): PasskeyError {
  return new PasskeyError(
    "no_prf",
    "That passkey can't unlock your notes yet. Go back to Cilica and use another way, then add it in Settings.",
  );
}

/** The relay is gone: expired, or it belongs to another account. */
function relayEnded(error: unknown): unknown {
  if (error instanceof ServerError && error.status === 404) {
    return new HandoffError(
      "expired",
      "This page expired, or you're signed in here with another account. Go back to Cilica and try again.",
    );
  }
  return error;
}
