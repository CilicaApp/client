import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import { toBase64 } from "@/features/note/noteDoc";
import type { AppError, BackendEvent, BackendEventOf } from "@/ipc/types";
import { createMockBackend, type MockBackend } from "./index";
import { mockSafetyCode } from "./sharing";

let backend: MockBackend;
let events: BackendEvent[];

beforeEach(() => {
  backend = createMockBackend({ latencyMs: 0 });
  events = [];
  backend.subscribe((e) => events.push(e));
});

afterEach(() => {
  backend.dispose();
});

const api = () => backend.commands;
const ofType = <T extends BackendEvent["type"]>(type: T) =>
  events.filter((e): e is BackendEventOf<T> => e.type === type);

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected the command to reject");
}

describe("the share dialog", () => {
  it("shows a note nobody else has as only yours", async () => {
    const s = await api().sharingGet("note_release");
    expect(s.shared).toBe(false);
    expect(s.role).toBe("owner");
    expect(s.people).toHaveLength(1);
    expect(s.people[0]?.is_you).toBe(true);
    expect(s.link).toBe("off");
    expect(s.offer).toEqual({ people: true, links: true, reason: null });
  });

  it("seeds a note you share, with an invite and safety codes", async () => {
    const s = await api().sharingGet("note_q3");
    expect(s.shared).toBe(true);
    expect(s.people.map((p) => p.name)).toEqual(["Neo", "Sam Lee", "Priya Shah"]);
    expect(s.invites).toHaveLength(1);
    const sam = s.people.find((p) => p.name === "Sam Lee");
    expect(sam?.email).toBe("sam@example.com");
    expect(sam?.safety_code?.split(" ")).toHaveLength(12);
    expect(sam?.safety_code).toBe(mockSafetyCode("user_sam"));
  });

  it("adds people with keys, invites accounts still setting up, and creates nothing for nobody", async () => {
    let added = await api().sharingAddPerson("note_release", "Lena@Example.com", "viewer", false);
    expect(added.sharing.shared).toBe(true);
    expect(added.no_account).toBeNull();
    expect(added.sharing.people.find((p) => p.name === "Lena Fischer")?.role).toBe("viewer");
    added = await api().sharingAddPerson("note_release", "kim@elsewhere.example", "editor", false);
    expect(added.sharing.invites.map((i) => i.email)).toEqual(["kim@elsewhere.example"]);
    const days = (Date.parse(added.sharing.invites[0]?.expires_at ?? "") - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(7);

    // Nobody with that email: the answer says so, and only an explicit invite creates one
    added = await api().sharingAddPerson("note_release", "new@nowhere.example", "viewer", false);
    expect(added.no_account).toEqual({ email: "new@nowhere.example", can_sign_up: true });
    expect(added.sharing.invites).toHaveLength(1);
    added = await api().sharingAddPerson("note_release", "new@nowhere.example", "viewer", true);
    expect(added.sharing.invites).toHaveLength(2);
    expect(ofType("sharing_changed").map((e) => e.note_id)).toEqual([
      "note_release",
      "note_release",
      "note_release",
      "note_release",
    ]);
  });

  it("suggests people in your organisation by name or email", async () => {
    expect((await api().sharingSearchPeople("pri")).map((p) => p.name)).toEqual(["Priya Shah"]);
    expect((await api().sharingSearchPeople("EXAMPLE.COM")).length).toBe(4);
    expect(await api().sharingSearchPeople("nobody")).toEqual([]);
    expect((await rejection(api().sharingSearchPeople("p"))).code).toBe("invalid");
  });

  it("refuses bad, repeated and owner adds", async () => {
    expect((await rejection(api().sharingAddPerson("note_q3", "nope", "editor", false))).code).toBe(
      "invalid",
    );
    expect(
      (await rejection(api().sharingAddPerson("note_q3", "sam@example.com", "editor", false))).code,
    ).toBe("conflict");
    expect(
      (await rejection(api().sharingAddPerson("note_q3", "jo@studio.example", "editor", false)))
        .code,
    ).toBe("conflict");
    expect(
      (await rejection(api().sharingAddPerson("note_q3", "lena@example.com", "owner", false))).code,
    ).toBe("invalid");
    expect(
      (await rejection(api().sharingAddPerson("note_q3", "neo@example.com", "viewer", false)))
        .message,
    ).toMatch(/That's you/);
  });

  it("changes roles, removes people and cancels invites", async () => {
    let s = await api().sharingSetRole("note_q3", "user_sam", "viewer");
    expect(s.people.find((p) => p.user_id === "user_sam")?.role).toBe("viewer");
    s = await api().sharingRemovePerson("note_q3", "user_priya");
    expect(s.people.some((p) => p.user_id === "user_priya")).toBe(false);
    s = await api().sharingCancelInvite("note_q3", "invite_jo");
    expect(s.invites).toEqual([]);
    expect((await rejection(api().sharingRemovePerson("note_q3", "user_1"))).code).toBe("invalid");
  });

  it("turns the link on and off, with a new key each time it comes back", async () => {
    let s = await api().sharingSetLink("note_q3", "edit");
    expect(s.link).toBe("edit");
    const first = s.link_url;
    expect(first).toMatch(/^https:\/\/cloud\.cilica\.si\/shared\/space_q3#/);
    s = await api().sharingSetLink("note_q3", "view");
    expect(s.link_url).toBe(first);
    s = await api().sharingSetLink("note_q3", "off");
    expect(s.link_url).toBeNull();
    s = await api().sharingSetLink("note_q3", "view");
    expect(s.link_url).not.toBe(first);
  });

  it("hands over ownership, after which you can't manage it", async () => {
    const s = await api().sharingTransfer("note_q3", "user_sam");
    expect(s.role).toBe("editor");
    expect(s.owner_name).toBe("Sam Lee");
    // Only the owner sees emails
    expect(s.people.find((p) => p.user_id === "user_priya")?.email).toBeNull();
    const error = await rejection(
      api().sharingAddPerson("note_q3", "lena@example.com", "editor", false),
    );
    expect(error.code).toBe("permission_denied");
    expect(error.message).toMatch(/Only Sam Lee can change who has access/);
  });

  it("won't hand over to someone whose keys changed until they're confirmed", async () => {
    let s = await api().sharingGet("note_onboarding");
    expect(s.people.find((p) => p.user_id === "user_marco")?.key_changed).toBe(true);
    expect((await rejection(api().sharingTransfer("note_onboarding", "user_marco"))).code).toBe(
      "invalid",
    );
    const stale = "0".repeat(60);
    expect(
      (await rejection(api().sharingTrustNewKeys("note_onboarding", "user_marco", stale))).code,
    ).toBe("conflict");
    s = await api().sharingTrustNewKeys(
      "note_onboarding",
      "user_marco",
      mockSafetyCode("user_marco"),
    );
    expect(s.people.find((p) => p.user_id === "user_marco")?.key_changed).toBe(false);
  });

  it("stops sharing", async () => {
    await api().sharingStop("note_q3");
    const s = await api().sharingGet("note_q3");
    expect(s.shared).toBe(false);
    expect(s.people).toHaveLength(1);
  });

  it("shows a note shared with you to view read-only, and refuses changes", async () => {
    const s = await api().sharingGet("note_shared_principles");
    expect(s.role).toBe("viewer");
    expect(s.owner_name).toBe("Sam Lee");
    expect(s.invites).toEqual([]);
    expect((await rejection(api().sharingSetLink("note_shared_principles", "view"))).code).toBe(
      "permission_denied",
    );
  });

  it("says who in a shared note is still waiting for a key", async () => {
    const s = await api().sharingGet("note_shared_hiring");
    const lena = s.people.find((p) => p.name === "Lena Fischer");
    expect(lena?.waiting_for_key).toBe(true);
    expect(lena?.safety_code).toBeNull();
  });
});

describe("shared with me", () => {
  it("lists notes that arrived and one still waiting for its key", async () => {
    const list = await api().sharingSharedWithMe();
    expect(
      list
        .map((n) => n.title)
        .filter(Boolean)
        .sort(),
    ).toEqual(["Design principles", "Hiring plan 2027"]);
    const waiting = list.find((n) => n.waiting_for_key);
    expect(waiting).toMatchObject({ note_id: null, title: "", owner_name: "Marco Diaz" });
    // Arrived notes open like any note
    const note = await api().getNote("note_shared_hiring");
    expect(note.title).toBe("Hiring plan 2027");
  });

  it("leaving takes the note off this computer", async () => {
    await api().sharingLeave("note_shared_hiring");
    const list = await api().sharingSharedWithMe();
    expect(list.some((n) => n.note_id === "note_shared_hiring")).toBe(false);
    expect((await rejection(api().getNote("note_shared_hiring"))).code).toBe("not_found");
    expect(ofType("sharing_changed").at(-1)?.note_id).toBe("note_shared_hiring");
    expect((await rejection(api().sharingLeave("note_q3"))).code).toBe("invalid");
  });

  it("is empty on a fresh install", async () => {
    const fresh = createMockBackend({ latencyMs: 0, seed: "empty" });
    expect(await fresh.commands.sharingSharedWithMe()).toEqual([]);
    fresh.dispose();
  });
});

describe("presence", () => {
  const hello = () => {
    const me = new Awareness(new Y.Doc());
    me.setLocalState({ user: { id: "user_1", name: "Neo", colorIndex: 2 }, typed: 0 });
    return me;
  };

  it("ignores notes that aren't shared", async () => {
    const me = hello();
    await api().sharingPresence("note_release", toBase64(encodeAwarenessUpdate(me, [me.clientID])));
    await new Promise((r) => setTimeout(r, 20));
    expect(ofType("presence")).toEqual([]);
    me.destroy();
  });

  it("brings in a collaborator when you open a shared note", async () => {
    const me = hello();
    await api().sharingPresence("note_q3", toBase64(encodeAwarenessUpdate(me, [me.clientID])));
    await vi.waitFor(() => expect(ofType("presence").length).toBeGreaterThan(0), { timeout: 3000 });
    const event = ofType("presence")[0];
    expect(event?.note_id).toBe("note_q3");
    expect(event?.author).toBe("device_user_sam");

    // Leaving says so with a null state; the collaborator stays quiet after
    removeAwarenessStates(me, [me.clientID], "local");
    await api().sharingPresence("note_q3", toBase64(encodeAwarenessUpdate(me, [me.clientID])));
    me.destroy();
  });
});
