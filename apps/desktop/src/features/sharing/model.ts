/**
 * What the share panel and Shared with me say and allow, worked out from `NoteSharing` and
 * `SharedNote` (crates/domain/src/sharing.rs). Pure, so it is tested without a window.
 *
 * Rules (from the product owner): only the owner manages sharing (people, roles, the link,
 * ownership); editors edit; viewers read. Removing someone or turning the link off moves the note
 * to a new key, so they get nothing new, and their devices remove their copy (they could have
 * copied the text before). Removing someone while anyone with the link can open the note doesn't
 * keep them out if they have the link. Someone without an account gets the link: anyone with it
 * can open the note.
 */
import { colorIndexFor, firstName } from "@/features/collab";
import type {
  ChangedOwnerKeys,
  LinkAccess,
  NoAccount,
  NoteSharing,
  PersonSuggestion,
  SharedNote,
  ShareInvite,
  SharePerson,
  ShareRole,
} from "@/ipc/types";
import { displayTitle } from "@/lib/format";

const DAY = 24 * 60 * 60 * 1000;

// ───────── Roles and access ─────────

export function roleLabel(role: ShareRole): string {
  switch (role) {
    case "viewer":
      return "Can view";
    case "editor":
      return "Can edit";
    case "owner":
      return "Owner";
  }
}

/** The roles someone can be given when added or changed (ownership is handed over separately). */
export const ADD_ROLES = [
  { value: "editor", label: "Can edit" },
  { value: "viewer", label: "Can view" },
] as const satisfies readonly { value: ShareRole; label: string }[];

export type GeneralAccess = "people" | "link";

export function generalAccess(link: LinkAccess): GeneralAccess {
  return link === "off" ? "people" : "link";
}

/** The sentence under General access. */
export function accessLine(link: LinkAccess): string {
  switch (link) {
    case "off":
      return "Only people added can open this note.";
    case "view":
      return "Anyone with the link can open and read this note. They don't need an account.";
    case "edit":
      return "Anyone with the link can open and edit this note. They don't need an account.";
  }
}

/** Only the owner changes who has access. */
export function canManage(sharing: NoteSharing): boolean {
  return sharing.role === "owner";
}

/** Whether the person may change the note's text and title. */
export function canEdit(role: ShareRole | undefined): boolean {
  return role !== "viewer";
}

/** What stops adding people or turning on the link, in words, or `null`. */
export function offerReason(sharing: NoteSharing): string | null {
  const { offer } = sharing;
  if (offer.people && offer.links) return null;
  return (
    offer.reason?.trim() ||
    (!offer.people
      ? "Sharing isn't available on this server. Ask whoever runs it."
      : "Sharing by link isn't available on this server. Add people by email instead.")
  );
}

// ───────── People ─────────

/** The owner first, then you, then everyone else by name. */
export function orderedPeople(people: readonly SharePerson[]): SharePerson[] {
  const rank = (p: SharePerson) => (p.role === "owner" ? 0 : p.is_you ? 1 : 2);
  return [...people].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function displayName(person: SharePerson): string {
  return person.is_you ? `${person.name} (you)` : person.name;
}

export function personColor(person: { user_id: string }): number {
  return colorIndexFor(person.user_id);
}

/** "Waiting for Neo's computer to share the key". */
export function waitingForKeyLine(ownerName: string, ownerIsYou = false): string {
  return ownerIsYou
    ? "Waiting for your computer to share the key"
    : `Waiting for ${possessive(firstName(ownerName))} computer to share the key`;
}

/** Their keys changed and couldn't be verified: an owner's keep the note closed here. */
export function keyChangedLine(person: SharePerson): string {
  const whose = possessive(firstName(person.name));
  return person.role === "owner"
    ? `${whose} keys changed. The note stays closed until you compare safety codes.`
    : `${whose} keys changed. Nothing new is shared with them until you compare safety codes.`;
}

export interface PersonMeta {
  text: string;
  tone: "neutral" | "warning";
}

/** The line under a person's name: what needs attention first, then their email. */
export function personMeta(person: SharePerson, sharing: NoteSharing): PersonMeta | null {
  if (person.key_changed) return { text: keyChangedLine(person), tone: "warning" };
  if (person.waiting_for_key) {
    const ownerIsYou = sharing.role === "owner";
    return { text: waitingForKeyLine(sharing.owner_name, ownerIsYou), tone: "neutral" };
  }
  if (person.email) return { text: person.email, tone: "neutral" };
  return null;
}

/** What removing someone does, said plainly. */
export function removeBody(person: SharePerson, link: LinkAccess): string {
  const name = firstName(person.name);
  const base = `${name} gets nothing new, and the note is removed from their devices the next time they're online. They could have copied its text before then.`;
  return link === "off"
    ? base
    : `${base} Anyone with the link can still open this note, so if ${name} has the link, turn it off too.`;
}

/** What handing over ownership does. */
export function transferBody(person: SharePerson): string {
  const name = firstName(person.name);
  return `${name} will decide who has access, and only ${name} can change that. You'll stay on as an editor.`;
}

/** What stopping sharing does. */
export const STOP_BODY =
  "The note goes back to being only yours. It's removed from everyone else's devices the next time they're online, and the link stops working. They could have copied its text before then.";

/** What leaving does. */
export function leaveBody(sharing: NoteSharing): string {
  return `The copy on this computer is removed. To get it back, ask ${firstName(sharing.owner_name)} to add you again.`;
}

/** What turning the link off does. */
export const LINK_OFF_LINE =
  "The link stops working, and pages open with it stop showing the note. Anyone could have copied its text before then.";

// ───────── Adding people ─────────

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Why `input` can't be added, or `null` when it can. */
export function emailProblem(input: string, sharing: NoteSharing): string | null {
  const email = input.trim().toLowerCase();
  if (!email) return "Enter an email address to add someone.";
  if (!EMAIL.test(email))
    return `“${input.trim()}” isn't an email address. Check it and try again.`;
  const person = sharing.people.find((p) => p.email?.toLowerCase() === email);
  if (person?.is_you) return "That's you. Enter someone else's email.";
  if (person) return `${person.name} already has access.`;
  if (sharing.invites.some((i) => i.email.toLowerCase() === email)) {
    return `${email} is already invited.`;
  }
  return null;
}

// ───────── Finding people ─────────

/** Fewest letters worth searching for. */
export const SEARCH_MIN = 2;

/** What to search for, or `null` while it's too short to ask. */
export function searchQuery(input: string): string | null {
  const query = input.trim();
  return query.length >= SEARCH_MIN && query.length <= 100 ? query : null;
}

/** Suggestions minus everyone who already has access or an invite. */
export function newSuggestions(
  people: readonly PersonSuggestion[],
  sharing: NoteSharing,
): PersonSuggestion[] {
  const taken = new Set([
    ...sharing.people.flatMap((p) => (p.email ? [p.email.toLowerCase()] : [])),
    ...sharing.invites.map((i) => i.email.toLowerCase()),
  ]);
  const ids = new Set(sharing.people.map((p) => p.user_id));
  return people.filter((p) => !ids.has(p.user_id) && !taken.has(p.email.toLowerCase()));
}

// ───────── Someone without an account ─────────

/** What the link would let them do: the link's own role when it's on, else the role picked. */
export function offeredAccess(link: LinkAccess, picked: ShareRole): Exclude<LinkAccess, "off"> {
  if (link !== "off") return link;
  return picked === "viewer" ? "view" : "edit";
}

/** What the panel says when nobody has that email, and what it offers instead. */
export function noAccountCopy(
  noAccount: NoAccount,
  sharing: NoteSharing,
  access: Exclude<LinkAccess, "off">,
): { title: string; body: string } {
  const title = `${noAccount.email} doesn't have an account on this server`;
  const does = access === "edit" ? "open and edit" : "open and read";
  if (!sharing.offer.links) {
    return {
      title,
      body: noAccount.can_sign_up
        ? "Sharing by link isn't available here, so they need an account first. Invite them to sign up, and they'll get the note once they've set up Cilica."
        : "Sharing by link isn't available here, and this server doesn't let them sign up. Ask whoever runs it for an account for them.",
    };
  }
  const link =
    sharing.link === "off"
      ? `You can send them the note's link instead. This turns the link on: anyone who has it can ${does} this note, without an account.`
      : `You can send them the note's link instead. Anyone who has it can ${does} this note, without an account.`;
  return {
    title,
    body: noAccount.can_sign_up
      ? `${link} Or invite them to sign up, and they'll get the note once they've set up Cilica.`
      : link,
  };
}

/**
 * A `mailto:` that opens the person's own mail app with the link in it, so the key in the link's
 * fragment never passes through the server.
 */
export function linkEmail({
  to,
  ownerName,
  title,
  url,
  access,
}: {
  to: string;
  ownerName: string;
  title: string;
  url: string;
  access: Exclude<LinkAccess, "off">;
}): string {
  const note = displayTitle(title);
  const who = ownerName.trim() || "Someone";
  const subject = `${who} shared “${note}” with you`;
  const can = access === "edit" ? "read and edit" : "read";
  const body = `${who} shared “${note}” with you in Cilica. You can ${can} it here, without an account:\n\n${url}\n\nAnyone with this link can open the note, so keep it to yourself.`;
  // The address keeps its @; everything else is escaped, the link's # included
  const address = encodeURIComponent(to).replace(/%40/g, "@");
  return `mailto:${address}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

// ───────── Invites ─────────

/** "Invited · expires in 6 days", or that it has expired. */
export function inviteLine(invite: ShareInvite, now: Date = new Date()): string {
  const left = new Date(invite.expires_at).getTime() - now.getTime();
  if (Number.isNaN(left) || left <= 0) return "Invite expired. Cancel it and add them again.";
  const days = Math.floor(left / DAY);
  if (days === 0) return "Invited · expires today";
  if (days === 1) return "Invited · expires tomorrow";
  return `Invited · expires in ${days} days`;
}

// ───────── Safety codes ─────────

/** Twelve groups of five digits, for showing in a grid; `[]` when the code isn't usable. */
export function safetyGroups(code: string | null | undefined): string[] {
  const digits = (code ?? "").replace(/\D/g, "");
  if (digits.length !== 60) return [];
  return Array.from({ length: 12 }, (_, i) => digits.slice(i * 5, i * 5 + 5));
}

/** How to use a safety code with someone. */
export function safetyHint(person: { name: string }): string {
  const name = firstName(person.name);
  return `Compare these numbers with the ones ${name} sees for you, in person or on a call you trust. If they match, it's really ${name}.`;
}

// ───────── Shared with me ─────────

/** A shared note's name in the sidebar: its title, or who it is from until it arrives. */
export function sharedLabel(note: SharedNote): string {
  return note.title.trim() || `From ${note.owner_name}`;
}

export function canOpen(note: SharedNote): note is SharedNote & { note_id: string } {
  return !note.waiting_for_key && Boolean(note.note_id);
}

/**
 * The owner whose new keys a note that hasn't opened here waits on, with a safety code that can be
 * shown, or `null`.
 */
export function ownerKeysToConfirm(note: SharedNote): ChangedOwnerKeys | null {
  const owner = note.owner_keys_changed;
  return !canOpen(note) && owner && safetyGroups(owner.safety_code).length > 0 ? owner : null;
}

/** "Lena's keys changed. The note opens here once you compare safety codes." */
export function ownerKeysLine(owner: ChangedOwnerKeys): string {
  return `${possessive(firstName(owner.name))} keys changed. The note opens here once you compare safety codes.`;
}

/** Newest first. */
export function orderedShared(notes: readonly SharedNote[]): SharedNote[] {
  return [...notes].sort((a, b) => b.shared_at.localeCompare(a.shared_at));
}

// ───────── Helpers ─────────

function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}'` : `${name}'s`;
}
