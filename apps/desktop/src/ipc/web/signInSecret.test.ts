import { afterEach, describe, expect, it, vi } from "vitest";
import { toBase64Url } from "./bytes";
import { claimSignInSecret, takePasswordSecret, takeSignInSecret } from "./signInSecret";

const KEY = "cilica.passkey-unlock";
const prf = toBase64Url(new Uint8Array(32).fill(3));

describe("takeSignInSecret", () => {
  afterEach(() => sessionStorage.clear());

  it("takes the sign-in page's passkey answer once", () => {
    sessionStorage.setItem(KEY, JSON.stringify({ credentialId: "cred", prf, at: Date.now() }));
    expect(takeSignInSecret()).toEqual({ credentialId: "cred", prf: new Uint8Array(32).fill(3) });
    expect(takeSignInSecret()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("ignores an old, malformed or short answer, and removes it", () => {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ credentialId: "cred", prf, at: Date.now() - 3 * 60_000 }),
    );
    expect(takeSignInSecret()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    sessionStorage.setItem(KEY, "not json");
    expect(takeSignInSecret()).toBeNull();
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ credentialId: "cred", prf: "AAAA", at: Date.now() }),
    );
    expect(takeSignInSecret()).toBeNull();
  });

  it("leaves storage as the page starts, and is still taken once from memory", () => {
    sessionStorage.setItem(KEY, JSON.stringify({ credentialId: "cred", prf, at: Date.now() }));
    claimSignInSecret();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(takeSignInSecret()).toEqual({ credentialId: "cred", prf: new Uint8Array(32).fill(3) });
    expect(takeSignInSecret()).toBeNull();
  });
});

describe("takePasswordSecret", () => {
  const PASSWORD_KEY = "cilica.password-unlock";
  const exportKey = toBase64Url(new Uint8Array(64).fill(5));
  afterEach(() => sessionStorage.clear());

  it("takes the sign-in page's export key once, and removes it from storage", () => {
    sessionStorage.setItem(PASSWORD_KEY, JSON.stringify({ exportKey, at: Date.now() }));
    claimSignInSecret();
    expect(sessionStorage.getItem(PASSWORD_KEY)).toBeNull();
    expect(takePasswordSecret()).toEqual(new Uint8Array(64).fill(5));
    expect(takePasswordSecret()).toBeNull();
  });

  it("ignores one older than two minutes, or the wrong length", () => {
    sessionStorage.setItem(
      PASSWORD_KEY,
      JSON.stringify({ exportKey, at: Date.now() - 3 * 60_000 }),
    );
    expect(takePasswordSecret()).toBeNull();
    sessionStorage.setItem(
      PASSWORD_KEY,
      JSON.stringify({ exportKey: toBase64Url(new Uint8Array(32)), at: Date.now() }),
    );
    expect(takePasswordSecret()).toBeNull();
  });

  it("waits in memory once picked up fresh, however long until it's taken", () => {
    sessionStorage.setItem(PASSWORD_KEY, JSON.stringify({ exportKey, at: Date.now() }));
    claimSignInSecret();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    try {
      expect(takePasswordSecret()).toEqual(new Uint8Array(64).fill(5));
    } finally {
      clock.mockRestore();
    }
  });

  it("is kept apart from a passkey's touch", () => {
    sessionStorage.setItem(PASSWORD_KEY, JSON.stringify({ exportKey, at: Date.now() }));
    expect(takeSignInSecret()).toBeNull();
    expect(takePasswordSecret()).toEqual(new Uint8Array(64).fill(5));
  });
});
