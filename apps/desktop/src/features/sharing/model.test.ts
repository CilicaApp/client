import { describe, expect, it } from "vitest";
import type { NoAccount, NoteSharing, SharedNote, SharePerson } from "@/ipc/types";
import {
  accessLine,
  canEdit,
  canManage,
  canOpen,
  displayName,
  emailProblem,
  generalAccess,
  inviteLine,
  keyChangedLine,
  LINK_OFF_LINE,
  leaveBody,
  linkEmail,
  newSuggestions,
  noAccountCopy,
  offeredAccess,
  offerReason,
  orderedPeople,
  orderedShared,
  ownerKeysLine,
  ownerKeysToConfirm,
  personMeta,
  removeBody,
  roleLabel,
  STOP_BODY,
  safetyGroups,
  searchQuery,
  sharedLabel,
  waitingForKeyLine,
} from "./model";

function person(over: Partial<SharePerson> = {}): SharePerson {
  return {
    user_id: "user_sam",
    name: "Sam Lee",
    email: "sam@example.com",
    role: "editor",
    is_you: false,
    waiting_for_key: false,
    safety_code: null,
    key_changed: false,
    ...over,
  };
}

const NEO = person({
  user_id: "user_1",
  name: "Neo",
  email: "neo@example.com",
  role: "owner",
  is_you: true,
});

function sharing(over: Partial<NoteSharing> = {}): NoteSharing {
  return {
    note_id: "note_1",
    shared: true,
    role: "owner",
    owner_name: "Neo",
    people: [NEO, person()],
    invites: [],
    link: "off",
    link_url: null,
    waiting_for_key: false,
    offer: { people: true, links: true, reason: null },
    ...over,
  };
}

describe("roles and access", () => {
  it("names roles the way the menu does", () => {
    expect(roleLabel("viewer")).toBe("Can view");
    expect(roleLabel("editor")).toBe("Can edit");
    expect(roleLabel("owner")).toBe("Owner");
  });

  it("lets only the owner manage, and everyone but viewers edit", () => {
    expect(canManage(sharing())).toBe(true);
    expect(canManage(sharing({ role: "editor" }))).toBe(false);
    expect(canEdit("viewer")).toBe(false);
    expect(canEdit("editor")).toBe(true);
    // Not shared, or not known yet: the note is your own
    expect(canEdit(undefined)).toBe(true);
  });

  it("splits general access into people or the link", () => {
    expect(generalAccess("off")).toBe("people");
    expect(generalAccess("view")).toBe("link");
    expect(generalAccess("edit")).toBe("link");
    expect(accessLine("off")).toMatch(/only people added/i);
    expect(accessLine("edit")).toMatch(/edit/);
  });

  it("gives the server's reason when sharing is limited, or a fallback", () => {
    expect(offerReason(sharing())).toBeNull();
    const reason = "Your plan doesn't include sharing by link.";
    expect(offerReason(sharing({ offer: { people: true, links: false, reason } }))).toBe(reason);
    expect(offerReason(sharing({ offer: { people: false, links: false, reason: null } }))).toMatch(
      /isn't available/,
    );
  });
});

describe("people", () => {
  it("puts the owner first, then you, then everyone by name", () => {
    const you = person({ user_id: "u_me", name: "Neo", is_you: true, role: "editor" });
    const owner = person({ user_id: "u_p", name: "Priya Shah", role: "owner" });
    const ann = person({ user_id: "u_a", name: "Ann" });
    const zed = person({ user_id: "u_z", name: "Zed" });
    expect(orderedPeople([zed, you, ann, owner]).map((p) => p.name)).toEqual([
      "Priya Shah",
      "Neo",
      "Ann",
      "Zed",
    ]);
    expect(displayName(you)).toBe("Neo (you)");
  });

  it("says what needs attention before the email", () => {
    const changed = person({ key_changed: true });
    expect(personMeta(changed, sharing())).toEqual({
      text: keyChangedLine(changed),
      tone: "warning",
    });
    expect(keyChangedLine(changed)).toBe(
      "Sam's keys changed. Nothing new is shared with them until you compare safety codes.",
    );
    expect(keyChangedLine(person({ key_changed: true, role: "owner" }))).toBe(
      "Sam's keys changed. The note stays closed until you compare safety codes.",
    );
    expect(personMeta(person({ waiting_for_key: true }), sharing())?.text).toBe(
      "Waiting for your computer to share the key",
    );
    expect(
      personMeta(
        person({ waiting_for_key: true }),
        sharing({ role: "editor", owner_name: "Priya Shah" }),
      )?.text,
    ).toBe("Waiting for Priya's computer to share the key");
    expect(personMeta(person(), sharing())?.text).toBe("sam@example.com");
    expect(personMeta(person({ email: null }), sharing())).toBeNull();
  });

  it("writes possessives for names ending in s", () => {
    expect(waitingForKeyLine("James Wood")).toBe("Waiting for James' computer to share the key");
  });

  it("says removing someone takes the note off their devices, honestly, and warns about the link", () => {
    expect(removeBody(person(), "off")).toBe(
      "Sam gets nothing new, and the note is removed from their devices the next time they're online. They could have copied its text before then.",
    );
    expect(removeBody(person(), "view")).toMatch(/Anyone with the link can still open this note/);
    expect(STOP_BODY).toMatch(/removed from everyone else's devices/);
    expect(STOP_BODY).toMatch(/could have copied/);
    expect(LINK_OFF_LINE).toMatch(/stops working/);
  });

  it("says leaving removes the copy here", () => {
    expect(leaveBody(sharing({ owner_name: "Priya Shah" }))).toMatch(/ask Priya to add you again/);
  });
});

describe("adding people", () => {
  it("wants an email address", () => {
    expect(emailProblem("  ", sharing())).toMatch(/Enter an email/);
    expect(emailProblem("sam", sharing())).toBe(
      "“sam” isn't an email address. Check it and try again.",
    );
    expect(emailProblem("lena@example.com", sharing())).toBeNull();
  });

  it("catches you, people already in and people already invited", () => {
    expect(emailProblem("NEO@example.com", sharing())).toMatch(/That's you/);
    expect(emailProblem("sam@example.com", sharing())).toBe("Sam Lee already has access.");
    const invited = sharing({
      invites: [
        { id: "i", email: "jo@studio.example", role: "viewer", expires_at: "2030-01-01T00:00:00Z" },
      ],
    });
    expect(emailProblem("Jo@Studio.example", invited)).toBe(
      "jo@studio.example is already invited.",
    );
  });
});

describe("invites", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const invite = (expires: string) => ({
    id: "i",
    email: "a@b.c",
    role: "viewer" as const,
    expires_at: expires,
  });

  it("counts the days left", () => {
    expect(inviteLine(invite("2026-12-02T13:00:00Z"), now)).toBe("Invited · expires in 6 days");
    expect(inviteLine(invite("2026-11-27T13:00:00Z"), now)).toBe("Invited · expires tomorrow");
    expect(inviteLine(invite("2026-11-26T20:00:00Z"), now)).toBe("Invited · expires today");
  });

  it("says when one has expired and what to do", () => {
    expect(inviteLine(invite("2026-11-20T00:00:00Z"), now)).toBe(
      "Invite expired. Cancel it and add them again.",
    );
  });
});

describe("safety codes", () => {
  it("splits twelve groups of five digits", () => {
    const code = Array.from({ length: 12 }, (_, i) => String(i).padStart(5, "0")).join(" ");
    const groups = safetyGroups(code);
    expect(groups).toHaveLength(12);
    expect(groups[0]).toBe("00000");
    expect(groups[11]).toBe("00011");
  });

  it("shows nothing for a code that isn't whole", () => {
    expect(safetyGroups(null)).toEqual([]);
    expect(safetyGroups("12345 67890")).toEqual([]);
  });
});

describe("shared with me", () => {
  const shared = (over: Partial<SharedNote>): SharedNote => ({
    note_id: "n",
    space_id: "s",
    title: "Hiring plan",
    owner_name: "Priya Shah",
    role: "editor",
    waiting_for_key: false,
    owner_keys_changed: null,
    shared_at: "2026-11-26T10:00:00Z",
    ...over,
  });

  it("asks to confirm an owner's new keys only for a note that hasn't opened, with a code to show", () => {
    const code = Array.from({ length: 12 }, (_, i) => String(10000 + i)).join(" ");
    const lena = { user_id: "u_lena", name: "Lena Fischer", safety_code: code };
    const held = shared({ note_id: null, waiting_for_key: true, owner_keys_changed: lena });
    expect(ownerKeysToConfirm(held)).toEqual(lena);
    expect(canOpen(held)).toBe(false);
    expect(ownerKeysToConfirm(shared({ owner_keys_changed: lena }))).toBeNull();
    expect(
      ownerKeysToConfirm({ ...held, owner_keys_changed: { ...lena, safety_code: "12345" } }),
    ).toBeNull();
    expect(ownerKeysToConfirm(shared({ note_id: null, waiting_for_key: true }))).toBeNull();
    expect(ownerKeysLine(lena)).toBe(
      "Lena's keys changed. The note opens here once you compare safety codes.",
    );
  });

  it("opens notes that arrived, not ones waiting for a key", () => {
    expect(canOpen(shared({}))).toBe(true);
    expect(canOpen(shared({ note_id: null, waiting_for_key: true }))).toBe(false);
  });

  it("names a note by who it's from until its title arrives", () => {
    expect(sharedLabel(shared({}))).toBe("Hiring plan");
    expect(sharedLabel(shared({ title: "", owner_name: "Marco Diaz" }))).toBe("From Marco Diaz");
  });

  it("lists the newest first", () => {
    const older = shared({ space_id: "a", shared_at: "2026-11-01T00:00:00Z" });
    const newer = shared({ space_id: "b", shared_at: "2026-11-25T00:00:00Z" });
    expect(orderedShared([older, newer]).map((n) => n.space_id)).toEqual(["b", "a"]);
  });
});

describe("finding people", () => {
  it("only searches once there are two letters", () => {
    expect(searchQuery(" p ")).toBeNull();
    expect(searchQuery(" pr ")).toBe("pr");
    expect(searchQuery("x".repeat(101))).toBeNull();
  });

  it("leaves out everyone who already has access or an invite", () => {
    const found = [
      { user_id: "user_sam", name: "Sam Lee", email: "sam@example.com" },
      { user_id: "user_jo", name: "Jo Park", email: "JO@studio.example" },
      { user_id: "user_lena", name: "Lena Fischer", email: "lena@example.com" },
    ];
    const s = sharing({
      invites: [{ id: "i", email: "jo@studio.example", role: "viewer", expires_at: "" }],
    });
    expect(newSuggestions(found, s).map((p) => p.name)).toEqual(["Lena Fischer"]);
  });
});

describe("someone without an account", () => {
  const nobody: NoAccount = { email: "kim@nowhere.example", can_sign_up: false };

  it("offers the link with what it allows, saying anyone with it can open the note", () => {
    expect(offeredAccess("off", "viewer")).toBe("view");
    expect(offeredAccess("off", "editor")).toBe("edit");
    expect(offeredAccess("view", "editor")).toBe("view");

    const off = noAccountCopy(nobody, sharing(), "edit");
    expect(off.title).toBe("kim@nowhere.example doesn't have an account on this server");
    expect(off.body).toBe(
      "You can send them the note's link instead. This turns the link on: anyone who has it can open and edit this note, without an account.",
    );
    const on = noAccountCopy(nobody, sharing({ link: "view" }), "view");
    expect(on.body).toMatch(
      /^You can send them the note's link instead\. Anyone who has it can open and read/,
    );
    expect(on.body).not.toMatch(/sign up/);
  });

  it("offers an invite to sign up only where the server would let them", () => {
    const open = noAccountCopy({ ...nobody, can_sign_up: true }, sharing(), "view");
    expect(open.body).toMatch(/Or invite them to sign up/);
    const noLinks = sharing({ offer: { people: true, links: false, reason: null } });
    expect(noAccountCopy(nobody, noLinks, "view").body).toMatch(/doesn't let them sign up/);
    expect(noAccountCopy({ ...nobody, can_sign_up: true }, noLinks, "view").body).toMatch(
      /Invite them to sign up/,
    );
  });

  it("writes an email with the whole link, its key in the fragment included", () => {
    const url =
      "https://cloud.cilica.si/shared/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b#AbC-_dEf0123456789AbC-_dEf0123456789AbC-_dE";
    const href = linkEmail({
      to: "kim+notes@nowhere.example",
      ownerName: "Neo",
      title: "Launch & plan",
      url,
      access: "view",
    });
    expect(href.startsWith("mailto:kim%2Bnotes@nowhere.example?subject=")).toBe(true);
    // Nothing outside the address and the two fields: the link's # is escaped in the body
    expect(href.split("#")).toHaveLength(1);
    const query = new URLSearchParams(href.slice(href.indexOf("?") + 1));
    expect(query.get("subject")).toBe("Neo shared “Launch & plan” with you");
    expect(query.get("body")).toContain(`\n\n${url}\n\n`);
    expect(query.get("body")).toMatch(/You can read it here, without an account/);
    expect(query.get("body")).toMatch(/Anyone with this link can open the note/);
  });
});
