import { describe, expect, it } from "vitest";
import type { ServerInfo, SignInCode } from "@/ipc/types";
import {
  initialSignIn,
  isBusy,
  type SignInAction,
  type SignInState,
  shownServer,
  signInReducer,
} from "./signIn";

const server: ServerInfo = {
  url: "https://notes.example.com",
  name: "Home server",
  version: "0.1.0",
  sign_in: { password: true, magic_link: false, passkey: true, social: [] },
  sign_up: "invite",
  features: ["sync"],
  links: { upgrade: null, billing: null, privacy: null, support: null },
  max_upload_bytes: 1024,
  ai_models: [],
  transcription: null,
};

const code = (id: string): SignInCode => ({
  id,
  user_code: "ABCD-EFGH",
  verification_uri: `${server.url}/device`,
  verification_uri_complete: `${server.url}/device?user_code=ABCD-EFGH`,
  server,
});

const run = (...actions: SignInAction[]): SignInState =>
  actions.reduce(signInReducer, initialSignIn);

describe("browser sign-in", () => {
  it("looks up a server, then waits for the browser, then is signed in", () => {
    const found = run({ type: "check" }, { type: "found", server });
    expect(shownServer(found)).toBe(server);
    const starting = signInReducer(found, { type: "start" });
    expect(isBusy(starting)).toBe(true);
    expect(shownServer(starting)).toBe(server);
    const waiting = signInReducer(starting, { type: "started", code: code("a") });
    expect(waiting.phase).toBe("waiting");
    expect(signInReducer(waiting, { type: "finished", id: "a", error: null })).toEqual({
      phase: "signed_in",
    });
  });

  it("ignores a sign-in that finishes after a newer one started", () => {
    const waiting = run({ type: "start" }, { type: "started", code: code("new") });
    expect(signInReducer(waiting, { type: "finished", id: "old", error: null })).toBe(waiting);
  });

  it("keeps the server on screen when the code runs out, so it can start again", () => {
    const failed = run(
      { type: "found", server },
      { type: "start" },
      { type: "started", code: code("a") },
      {
        type: "finished",
        id: "a",
        error: { code: "invalid", message: "The sign-in code ran out." },
      },
    );
    expect(failed).toEqual({ phase: "failed", message: "The sign-in code ran out.", server });
  });

  it("goes back to the server card when cancelled", () => {
    const waiting = run(
      { type: "found", server },
      { type: "start" },
      { type: "started", code: code("a") },
    );
    expect(signInReducer(waiting, { type: "cancel" })).toEqual({ phase: "found", server });
    // The backend's own "cancelled" result lands the same way
    expect(
      signInReducer(waiting, {
        type: "finished",
        id: "a",
        error: { code: "cancelled", message: "Sign-in cancelled." },
      }),
    ).toEqual({ phase: "found", server });
  });

  it("says why an address did not work", () => {
    const failed = run({ type: "check" }, { type: "failed", message: "Use https://." });
    expect(failed).toEqual({ phase: "failed", message: "Use https://.", server: null });
    expect(signInReducer(failed, { type: "reset" })).toBe(initialSignIn);
  });
});
