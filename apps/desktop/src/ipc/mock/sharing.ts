/**
 * Sharing in the browser preview: the share dialog's state for every note, Shared with me, and a
 * pretend collaborator in shared notes.
 *
 * - You are Neo (`user_1`, as account.ts). People in your organisation (Priya, Sam, Marco, Lena
 *   at example.com) are suggested as you type and added straight away with their safety codes;
 *   Kim (kim@elsewhere.example) has an account still setting up and gets an invite that expires
 *   in 7 days; any other address has no account, so nothing is created and the dialog offers the
 *   link (and an invite to sign up, which the pretend server allows unless `?sharing=inviteonly`).
 *   Only the owner changes anything; everyone else gets the error the real backend gives.
 * - The demo seed shares "Q3 planning sync" (Sam and Priya can edit, an invite waiting) and
 *   "Onboarding review" (Marco can view and his keys changed; anyone with the link can view).
 *   Priya shared "Hiring plan 2027" with you to edit, Sam shared "Design principles" to view,
 *   Marco shared one whose key hasn't arrived yet, and Lena one that waits for you to confirm
 *   her new keys (compare her safety code in Shared with me).
 * - Presence: opening a shared note brings in the first other person who can edit it. They show
 *   up at once, type a sentence into the note word by word (a real Yjs edit, so it merges with
 *   yours), select it for a moment, then stay with their caret there. Their awareness renews
 *   itself like a real client's; they never leave while you're there.
 *
 * URL flags: `?sharing=signedout` (nothing can be shared, with the reason), `?sharing=nolinks`
 * (people can be added, links can't) or `?sharing=inviteonly` (nobody new can sign up).
 */
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { colorIndexFor } from "@/features/collab/colors";
import { FRAGMENT, fromBase64, toBase64 } from "@/features/note/noteDoc";
import { snippetFrom } from "@/ipc/local/notes";
import type {
  AddedPerson,
  LinkAccess,
  Note,
  NoteSharing,
  PersonSuggestion,
  SharedNote,
  ShareInvite,
  SharePerson,
  ShareRole,
  SharingOffer,
} from "@/ipc/types";
import type { SeedKind } from "./seed";
import type { MockContext } from "./state";
import { Timers } from "./timers";
import { ago, appError, flag, iso, newId, notFound, time } from "./util";

/** The documents of the mock's notes (notedocs.ts), for the pretend collaborator. */
export interface MockNoteDocs {
  open(noteId: string): Promise<Y.Doc>;
  commit(noteId: string): Promise<void>;
}

interface Account {
  user_id: string;
  name: string;
  email: string;
}

export const ME: Account = { user_id: "user_1", name: "Neo", email: "neo@example.com" };

/** People with an account on the pretend server. */
const DIRECTORY: Account[] = [
  { user_id: "user_priya", name: "Priya Shah", email: "priya@example.com" },
  { user_id: "user_sam", name: "Sam Lee", email: "sam@example.com" },
  { user_id: "user_marco", name: "Marco Diaz", email: "marco@example.com" },
  { user_id: "user_lena", name: "Lena Fischer", email: "lena@example.com" },
];

/** Accounts on the pretend server that haven't set up encryption yet. */
const SETTING_UP = ["kim@elsewhere.example"];

/** Most people one search suggests, as the server does. */
const SEARCH_RESULTS = 10;

interface Member extends Account {
  role: ShareRole;
  waiting_for_key: boolean;
  key_changed: boolean;
}

interface Share {
  note_id: string;
  space_id: string;
  owner_id: string;
  members: Member[];
  invites: ShareInvite[];
  link: LinkAccess;
  /** The key in the link's fragment; a new one each time the link goes off and on. */
  link_key: string | null;
  shared_at: string;
}

/** A note shared with you whose key hasn't arrived. */
interface Waiting {
  space_id: string;
  owner_name: string;
  role: ShareRole;
  shared_at: string;
  /** The owner's keys changed: their id, until you confirm. */
  keys_changed?: string;
}

const INVITE_DAYS = 7;

/** What the pretend collaborator types into each shared note. */
const TYPED: Record<string, string> = {
  note_q3: "Agreed: three partners for the pricing test, starting the week after launch.",
  note_shared_hiring: "Lena can run the design exercise if we keep it to one afternoon.",
};
const TYPED_DEFAULT = "Added a line here so we remember to come back to it.";

/** How fast the pretend collaborator works. */
const JOIN_TYPING_MS = 2500;
const WORD_MS = 380;
const SELECT_AFTER_MS = 2200;
const SELECT_FOR_MS = 3200;

// ───────── Seed ─────────

const HIRING_BODY = `## Roles
- Senior product designer, starting Q1
- Two backend engineers, one with sync experience

## Process
1. Intro call with Priya
2. Design exercise, take-home or live
3. Team lunch

## Open questions
- Do we pay for take-home exercises? Leaning yes.
`;

const PRINCIPLES_BODY = `## Calm over clever
Nothing moves unless it has a reason to. Delight lives in the details.

## Your notes are yours
Everything works offline. Nothing leaves the computer unless you send it.

## One accent
Colour is for status, recording and people. Everything else is graphite.
`;

function member(account: Account, role: ShareRole, extra: Partial<Member> = {}): Member {
  return { ...account, role, waiting_for_key: false, key_changed: false, ...extra };
}

function person(name: string): Account {
  const found = DIRECTORY.find((a) => a.name === name);
  if (!found) throw new Error(`no such mock account: ${name}`);
  return found;
}

function linkKey(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function seedShares(ctx: MockContext, now: number): { shares: Share[]; waiting: Waiting[] } {
  const shares: Share[] = [];
  const state = ctx.state;
  if (state.notes.has("note_q3")) {
    shares.push({
      note_id: "note_q3",
      space_id: "space_q3",
      owner_id: ME.user_id,
      members: [
        member(ME, "owner"),
        member(person("Sam Lee"), "editor"),
        member(person("Priya Shah"), "editor"),
      ],
      invites: [
        {
          id: "invite_jo",
          email: "jo@studio.example",
          role: "viewer",
          expires_at: iso(now + 6 * time.DAY),
        },
      ],
      link: "off",
      link_key: null,
      shared_at: ago(now, { days: 2 }),
    });
  }
  if (state.notes.has("note_onboarding")) {
    shares.push({
      note_id: "note_onboarding",
      space_id: "space_onboarding",
      owner_id: ME.user_id,
      members: [member(ME, "owner"), member(person("Marco Diaz"), "viewer", { key_changed: true })],
      invites: [],
      link: "view",
      link_key: linkKey(),
      shared_at: ago(now, { days: 5 }),
    });
  }

  // Notes others shared with you arrive as notes here
  const arrive = (id: string, title: string, body: string, updated: number) => {
    const at = iso(now - updated);
    const note: Note = {
      id,
      title,
      body_md: body,
      snippet: snippetFrom(body),
      category_id: null,
      kind: "manual",
      meeting_app: null,
      started_at: null,
      ended_at: null,
      position: 100 + state.notes.size,
      created_at: at,
      updated_at: at,
      deleted_at: null,
    };
    state.notes.set(id, note);
  };
  arrive("note_shared_hiring", "Hiring plan 2027", HIRING_BODY, 3 * time.HOUR);
  shares.push({
    note_id: "note_shared_hiring",
    space_id: "space_hiring",
    owner_id: "user_priya",
    members: [
      member(person("Priya Shah"), "owner"),
      member(ME, "editor"),
      member(person("Lena Fischer"), "editor", { waiting_for_key: true }),
    ],
    invites: [],
    link: "off",
    link_key: null,
    shared_at: ago(now, { hours: 5 }),
  });
  arrive("note_shared_principles", "Design principles", PRINCIPLES_BODY, 2 * time.DAY);
  shares.push({
    note_id: "note_shared_principles",
    space_id: "space_principles",
    owner_id: "user_sam",
    members: [member(person("Sam Lee"), "owner"), member(ME, "viewer")],
    invites: [],
    link: "off",
    link_key: null,
    shared_at: ago(now, { days: 3 }),
  });

  const waiting: Waiting[] = [
    {
      space_id: "space_offsite",
      owner_name: "Marco Diaz",
      role: "editor",
      shared_at: ago(now, { minutes: 20 }),
    },
    {
      space_id: "space_roadmap",
      owner_name: "Lena Fischer",
      role: "viewer",
      shared_at: ago(now, { hours: 2 }),
      keys_changed: person("Lena Fischer").user_id,
    },
  ];
  return { shares, waiting };
}

// ───────── Safety codes ─────────

/** Twelve groups of five digits, the same for a person every time. */
export function mockSafetyCode(userId: string): string {
  let seed = 0;
  for (let i = 0; i < userId.length; i++) seed = (Math.imul(seed, 31) + userId.charCodeAt(i)) >>> 0;
  const groups: string[] = [];
  for (let g = 0; g < 12; g++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    groups.push(String(seed % 100000).padStart(5, "0"));
  }
  return groups.join(" ");
}

// ───────── Commands ─────────

export function sharingCommands(ctx: MockContext, seed: SeedKind, docs: MockNoteDocs) {
  const timers = new Timers();
  const seeded = seed === "demo" ? seedShares(ctx, Date.now()) : { shares: [], waiting: [] };
  const shares = new Map(seeded.shares.map((s) => [s.note_id, s]));
  const waiting = seeded.waiting;
  const presence = new Map<string, Room>();

  const offer = (): SharingOffer => {
    switch (flag("sharing")) {
      case "signedout":
        return {
          people: false,
          links: false,
          reason:
            "Sign in to a Cilica server in Settings › Account and sync to share notes. Sharing goes through your server, end-to-end encrypted.",
        };
      case "nolinks":
        return {
          people: true,
          links: false,
          reason:
            "Your plan doesn't include sharing by link. Add people by email, or upgrade to turn on links.",
        };
      default:
        return { people: true, links: true, reason: null };
    }
  };

  const liveNote = (noteId: string): Note => {
    const note = ctx.state.notes.get(noteId);
    if (!note || note.deleted_at) throw notFound("note");
    return note;
  };

  const ownerOf = (share: Share) => share.members.find((m) => m.user_id === share.owner_id);

  /** What the dialog shows to you. */
  const view = (noteId: string): NoteSharing => {
    liveNote(noteId);
    const share = shares.get(noteId);
    if (!share) {
      return {
        note_id: noteId,
        shared: false,
        role: "owner",
        owner_name: ME.name,
        people: [toPerson(member(ME, "owner"), true)],
        invites: [],
        link: "off",
        link_url: null,
        waiting_for_key: false,
        offer: offer(),
      };
    }
    const mine = share.members.find((m) => m.user_id === ME.user_id);
    const role = mine?.role ?? "viewer";
    const owner = role === "owner";
    return {
      note_id: noteId,
      shared: true,
      role,
      owner_name: ownerOf(share)?.name ?? "",
      people: share.members.map((m) => toPerson(m, owner)),
      invites: owner ? share.invites.map((i) => ({ ...i })) : [],
      link: share.link,
      link_url:
        share.link !== "off" && share.link_key
          ? `https://cloud.cilica.si/shared/${share.space_id}#${share.link_key}`
          : null,
      waiting_for_key: mine?.waiting_for_key ?? false,
      offer: offer(),
    };
  };

  const changed = (noteId: string | null) => ctx.emit({ type: "sharing_changed", note_id: noteId });

  /** The note's share for a change only its owner may make. */
  const owned = (noteId: string): Share | null => {
    liveNote(noteId);
    const share = shares.get(noteId) ?? null;
    if (share && share.owner_id !== ME.user_id) {
      const owner = ownerOf(share)?.name ?? "the owner";
      throw appError(
        "permission_denied",
        `Only ${owner} can change who has access to this note. Ask them to make the change.`,
      );
    }
    return share;
  };

  const requireShared = (noteId: string): Share => {
    const share = owned(noteId);
    if (!share) throw appError("invalid", "This note isn't shared. Add someone first.");
    return share;
  };

  const requireMember = (share: Share, userId: string): Member => {
    const found = share.members.find((m) => m.user_id === userId);
    if (!found)
      throw appError(
        "not_found",
        "That person no longer has access. Reopen Share to see who does.",
      );
    return found;
  };

  const notYou = (userId: string, what: string) => {
    if (userId === ME.user_id) throw appError("invalid", what);
  };

  return {
    /** Stop the pretend collaborators. */
    dispose() {
      timers.clear();
      for (const room of presence.values()) room.destroy();
      presence.clear();
    },

    sharingGet(noteId: string): NoteSharing {
      return view(noteId);
    },

    sharingAddPerson(noteId: string, email: string, role: ShareRole, invite: boolean): AddedPerson {
      const current = offer();
      if (!current.people) throw appError("permission_denied", current.reason ?? "Sharing is off.");
      if (role === "owner")
        throw appError("invalid", "Add them as an editor first, then make them the owner.");
      const address = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
        throw appError(
          "invalid",
          `“${email.trim()}” isn't an email address. Check it and try again.`,
        );
      if (address === ME.email)
        throw appError("invalid", "That's you. Enter someone else's email.");
      let share = owned(noteId);
      if (share?.members.some((m) => m.email === address))
        throw appError("conflict", "They already have access.");
      if (share?.invites.some((i) => i.email === address))
        throw appError("conflict", `${address} is already invited.`);
      // Sharing a note for the first time moves it into a space of its own
      if (!share) {
        share = {
          note_id: noteId,
          space_id: newId("space"),
          owner_id: ME.user_id,
          members: [member(ME, "owner")],
          invites: [],
          link: "off",
          link_key: null,
          shared_at: iso(),
        };
        shares.set(noteId, share);
      }
      const account = DIRECTORY.find((a) => a.email === address);
      const canSignUp = flag("sharing") !== "inviteonly";
      if (account) share.members.push(member(account, role));
      else if (!SETTING_UP.includes(address) && !invite) {
        // Nobody with that email: nothing is created, and the dialog offers the link
        changed(noteId);
        return { sharing: view(noteId), no_account: { email: address, can_sign_up: canSignUp } };
      } else if (!SETTING_UP.includes(address) && !canSignUp)
        throw appError(
          "permission_denied",
          "They don't have an account on this server, and it doesn't let them sign up. Send them the note's link instead.",
        );
      else
        share.invites.push({
          id: newId("invite"),
          email: address,
          role,
          expires_at: iso(Date.now() + INVITE_DAYS * time.DAY),
        });
      changed(noteId);
      return { sharing: view(noteId), no_account: null };
    },

    sharingSearchPeople(query: string): PersonSuggestion[] {
      const needle = query.trim().toLowerCase();
      if (needle.length < 2)
        throw appError("invalid", "Type between 2 and 100 letters of a name or email to search.");
      return DIRECTORY.filter(
        (a) => a.name.toLowerCase().includes(needle) || a.email.includes(needle),
      )
        .slice(0, SEARCH_RESULTS)
        .map(({ user_id, name, email }) => ({ user_id, name, email }));
    },

    sharingSetRole(noteId: string, userId: string, role: ShareRole): NoteSharing {
      const share = requireShared(noteId);
      notYou(userId, "You're the owner. To hand the note over, make someone else the owner.");
      if (role === "owner")
        throw appError("invalid", "Use Make owner to hand the note over to someone.");
      requireMember(share, userId).role = role;
      changed(noteId);
      return view(noteId);
    },

    sharingRemovePerson(noteId: string, userId: string): NoteSharing {
      const share = requireShared(noteId);
      notYou(userId, "You can't remove yourself. Stop sharing instead.");
      requireMember(share, userId);
      share.members = share.members.filter((m) => m.user_id !== userId);
      // The note moves to a new key: the link changes too
      if (share.link_key) share.link_key = linkKey();
      changed(noteId);
      return view(noteId);
    },

    sharingCancelInvite(noteId: string, inviteId: string): NoteSharing {
      const share = requireShared(noteId);
      if (!share.invites.some((i) => i.id === inviteId))
        throw appError("not_found", "That invite was already taken up or cancelled.");
      share.invites = share.invites.filter((i) => i.id !== inviteId);
      changed(noteId);
      return view(noteId);
    },

    sharingSetLink(noteId: string, access: LinkAccess): NoteSharing {
      const current = offer();
      if (access !== "off" && !current.links)
        throw appError("permission_denied", current.reason ?? "Links are off.");
      let share = owned(noteId);
      if (!share) {
        if (access === "off") return view(noteId);
        share = {
          note_id: noteId,
          space_id: newId("space"),
          owner_id: ME.user_id,
          members: [member(ME, "owner")],
          invites: [],
          link: "off",
          link_key: null,
          shared_at: iso(),
        };
        shares.set(noteId, share);
      }
      // Off moves the note to a new key, so a link turned on again is a new one
      if (access === "off") share.link_key = null;
      else share.link_key ??= linkKey();
      share.link = access;
      changed(noteId);
      return view(noteId);
    },

    sharingTransfer(noteId: string, userId: string): NoteSharing {
      const share = requireShared(noteId);
      notYou(userId, "You're already the owner.");
      const next = requireMember(share, userId);
      if (next.waiting_for_key || next.key_changed)
        throw appError(
          "invalid",
          `${next.name} can't take over until their keys are confirmed. Compare safety codes first.`,
        );
      next.role = "owner";
      requireMember(share, ME.user_id).role = "editor";
      share.owner_id = userId;
      changed(noteId);
      return view(noteId);
    },

    sharingTrustNewKeys(noteId: string, userId: string, safetyCode: string): NoteSharing {
      liveNote(noteId);
      const share = shares.get(noteId);
      if (!share) throw appError("invalid", "This note isn't shared.");
      const them = requireMember(share, userId);
      if (safetyCode !== mockSafetyCode(userId))
        throw appError(
          "conflict",
          `${them.name}'s keys changed again since you looked. Compare the new safety code with ${them.name}, then confirm.`,
        );
      them.key_changed = false;
      changed(noteId);
      return view(noteId);
    },

    sharingTrustOwnerKeys(spaceId: string, userId: string, safetyCode: string): null {
      const entry = waiting.find((w) => w.space_id === spaceId);
      if (!entry?.keys_changed || entry.keys_changed !== userId)
        throw appError("invalid", "There are no new keys to confirm for that note.");
      if (safetyCode !== mockSafetyCode(userId))
        throw appError(
          "conflict",
          `${entry.owner_name}'s keys changed again since you looked. Compare the new safety code with ${entry.owner_name}, then confirm.`,
        );
      entry.keys_changed = undefined;
      changed(null);
      return null;
    },

    sharingStop(noteId: string): null {
      requireShared(noteId);
      shares.delete(noteId);
      presence.get(noteId)?.destroy();
      presence.delete(noteId);
      changed(noteId);
      return null;
    },

    sharingLeave(noteId: string): null {
      liveNote(noteId);
      const share = shares.get(noteId);
      if (!share) throw appError("invalid", "This note isn't shared.");
      if (share.owner_id === ME.user_id)
        throw appError(
          "invalid",
          "You own this note. Make someone else the owner first, or stop sharing.",
        );
      shares.delete(noteId);
      presence.get(noteId)?.destroy();
      presence.delete(noteId);
      ctx.state.notes.delete(noteId);
      ctx.emit({ type: "data_changed", scopes: ["notes"], note_id: null });
      changed(noteId);
      return null;
    },

    sharingSharedWithMe(): SharedNote[] {
      const arrived = [...shares.values()]
        .filter((s) => s.owner_id !== ME.user_id && ctx.state.notes.has(s.note_id))
        .map((s): SharedNote => {
          const mine = s.members.find((m) => m.user_id === ME.user_id);
          return {
            note_id: s.note_id,
            space_id: s.space_id,
            title: ctx.state.notes.get(s.note_id)?.title ?? "",
            owner_name: ownerOf(s)?.name ?? "",
            role: mine?.role ?? "viewer",
            waiting_for_key: false,
            owner_keys_changed: null,
            shared_at: s.shared_at,
          };
        });
      const pending = waiting.map(
        (w): SharedNote => ({
          note_id: null,
          space_id: w.space_id,
          title: "",
          owner_name: w.owner_name,
          role: w.role,
          waiting_for_key: true,
          owner_keys_changed: w.keys_changed
            ? {
                user_id: w.keys_changed,
                name: w.owner_name,
                safety_code: mockSafetyCode(w.keys_changed),
              }
            : null,
          shared_at: w.shared_at,
        }),
      );
      return [...arrived, ...pending];
    },

    sharingPresence(noteId: string, update: string): null {
      const share = shares.get(noteId);
      // Ignored for notes that aren't shared, as the real backend does
      if (!share) return null;
      let room = presence.get(noteId);
      if (!room) {
        const peer = share.members.find(
          (m) => m.user_id !== ME.user_id && m.role !== "viewer" && !m.waiting_for_key,
        );
        room = new Room(ctx, noteId, peer ?? null, docs, timers);
        presence.set(noteId, room);
      }
      room.hear(fromBase64(update));
      return null;
    },
  };
}

function toPerson(m: Member, ownerView: boolean): SharePerson {
  const you = m.user_id === ME.user_id;
  return {
    user_id: m.user_id,
    name: m.name,
    email: ownerView || you ? m.email : null,
    role: m.role,
    is_you: you,
    waiting_for_key: m.waiting_for_key,
    safety_code: m.waiting_for_key ? null : mockSafetyCode(m.user_id),
    key_changed: m.key_changed,
  };
}

// ───────── Presence ─────────

/**
 * One shared note's presence: what you sent (to know when you arrive and leave) and the
 * pretend collaborator, who writes into the mock's own copy of the note.
 */
class Room {
  /** Your states, as the others see them. */
  private readonly heard = new Awareness(new Y.Doc());
  private peer: Awareness | null = null;
  private doc: Y.Doc | null = null;
  private typedOnce = false;
  private typedCount = 0;
  private readonly busy = new Set<ReturnType<typeof setTimeout>>();
  private destroyed = false;

  constructor(
    private readonly ctx: MockContext,
    private readonly noteId: string,
    private readonly who: Member | null,
    private readonly docs: MockNoteDocs,
    private readonly timers: Timers,
  ) {}

  hear(update: Uint8Array) {
    const before = new Set(this.heard.getStates().keys());
    applyAwarenessUpdate(this.heard, update, "remote");
    const after = [...this.heard.getStates().keys()];
    if (after.length === 0) {
      // You left: the collaborator stops what they were doing and stays
      this.stopTyping();
      return;
    }
    if (after.some((id) => !before.has(id))) void this.join();
  }

  destroy() {
    this.destroyed = true;
    this.stopTyping();
    this.heard.destroy();
    this.peer?.destroy();
  }

  /** You arrived: the collaborator shows up (again) and, the first time, starts typing. */
  private async join() {
    if (!this.who || this.destroyed) return;
    this.doc ??= await this.docs.open(this.noteId);
    if (this.destroyed) return;
    if (!this.peer) {
      const peer = new Awareness(this.doc);
      peer.on("update", (_: unknown, origin: unknown) => {
        if (origin !== "local" || this.destroyed) return;
        this.ctx.emit({
          type: "presence",
          note_id: this.noteId,
          author: `device_${this.who?.user_id ?? "peer"}`,
          update: toBase64(encodeAwarenessUpdate(peer, [peer.clientID])),
        });
      });
      this.peer = peer;
      const text = this.paragraph();
      peer.setLocalState({
        user: {
          id: this.who.user_id,
          name: this.who.name,
          colorIndex: colorIndexFor(this.who.user_id),
        },
        typed: 0,
        cursor: text ? caretAt(text, text.length) : null,
      });
    } else {
      // Say hello again so you see them straight away
      this.peer.setLocalState({ ...this.peer.getLocalState() });
    }
    if (!this.typedOnce) {
      this.typedOnce = true;
      this.later(JOIN_TYPING_MS, () => void this.type());
    }
  }

  /** The last paragraph with words in it, where the collaborator writes. */
  private paragraph(): Y.XmlText | null {
    const fragment = this.doc?.getXmlFragment(FRAGMENT);
    if (!fragment) return null;
    const blocks = fragment.toArray();
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if (block instanceof Y.XmlElement && block.nodeName === "paragraph") {
        // The end of the paragraph: its last run of text, after any links in it
        const last = block.toArray().at(-1);
        if (last instanceof Y.XmlText && last.length > 0) return last;
      }
    }
    return null;
  }

  private type() {
    const peer = this.peer;
    const doc = this.doc;
    const text = this.paragraph();
    if (!peer || !doc || !text || this.destroyed) return;
    const words = (TYPED[this.noteId] ?? TYPED_DEFAULT).split(" ");
    const start = text.length;
    let i = 0;
    const step = () => {
      if (this.destroyed || i >= words.length) {
        if (!this.destroyed) this.later(SELECT_AFTER_MS, () => this.select(text, start));
        return;
      }
      const word = `${i === 0 && !text.toString().endsWith(" ") ? " " : ""}${words[i]}${i < words.length - 1 ? " " : ""}`;
      doc.transact(() => text.insert(text.length, word));
      i += 1;
      this.typedCount += 1;
      peer.setLocalState({
        ...peer.getLocalState(),
        typed: this.typedCount,
        cursor: caretAt(text, text.length),
      });
      void this.docs.commit(this.noteId);
      this.later(WORD_MS, step);
    };
    step();
  }

  /** Select what they wrote for a moment, then leave the caret at its end. */
  private select(text: Y.XmlText, from: number) {
    const peer = this.peer;
    if (!peer || this.destroyed) return;
    const anchor = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from));
    const head = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, text.length));
    peer.setLocalState({ ...peer.getLocalState(), cursor: { anchor, head } });
    this.later(SELECT_FOR_MS, () => {
      if (!this.destroyed)
        peer.setLocalState({ ...peer.getLocalState(), cursor: { anchor: head, head } });
    });
  }

  private later(ms: number, fn: () => void) {
    const handle = this.timers.later(ms, () => {
      this.busy.delete(handle);
      fn();
    });
    this.busy.add(handle);
  }

  private stopTyping() {
    for (const handle of this.busy) this.timers.stop(handle);
    this.busy.clear();
  }
}

function caretAt(text: Y.XmlText, index: number) {
  const at = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index));
  return { anchor: at, head: at };
}
