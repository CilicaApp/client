import { describe, expect, it } from "vitest";
import { passkeyScreen } from "./passkeyScreen";

describe("passkeyScreen", () => {
  it("waits while loading, asks to touch, and says when it's done", () => {
    expect(passkeyScreen({ type: "loading" }).kind).toBe("wait");
    expect(passkeyScreen({ type: "ready", mode: "unlock" }).kind).toBe("ask");
    expect(passkeyScreen({ type: "working", mode: "add" }).kind).toBe("ask");
    expect(passkeyScreen({ type: "done", mode: "unlock" })).toMatchObject({
      kind: "done",
      title: "Cilica is unlocked",
      art: "laptopCheck",
    });
    expect(passkeyScreen({ type: "done", mode: "add" })).toMatchObject({
      kind: "done",
      art: "keyCheck",
    });
  });

  it("stops on an incomplete link and faults on a problem, with its message", () => {
    expect(passkeyScreen({ type: "incomplete" })).toMatchObject({
      kind: "stop",
      art: "linkOff",
    });
    const problem = passkeyScreen({
      type: "problem",
      mode: "unlock",
      message: "The passkey prompt closed.",
      fix: "retry",
    });
    expect(problem).toMatchObject({
      kind: "fault",
      line: "The passkey prompt closed.",
    });
  });

  it("names every state in the tab", () => {
    expect(passkeyScreen({ type: "ready", mode: "add" }).tab).toBe(
      "Add a passkey",
    );
    expect(
      passkeyScreen({ type: "done", mode: "add", already: true }).tab,
    ).toBe("Passkey here");
  });
});
