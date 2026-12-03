import { afterEach, describe, expect, it } from "vitest";
import { toBase64Url } from "./bytes";
import { claimSignInSecret, takeSignInSecret } from "./signInSecret";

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
