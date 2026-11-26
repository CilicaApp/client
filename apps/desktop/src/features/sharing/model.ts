/**
 * What the share dialog and Shared with me say and allow, worked out from `NoteSharing` and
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
  LinkAccess,
  NoteSharing,
  SharedNote,
  ShareInvite,
  SharePerson,
  ShareRole,
} from "@/ipc/types";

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

/** Their keys changed and couldn't be verified. */
export function keyChangedLine(person: SharePerson): string {
  return `${possessive(firstName(person.name))} keys changed. Nothing new is shared with them until you compare safety codes.`;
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

/** How to use a safety code. */
export function safetyHint(person: SharePerson): string {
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

/** Newest first. */
export function orderedShared(notes: readonly SharedNote[]): SharedNote[] {
  return [...notes].sort((a, b) => b.shared_at.localeCompare(a.shared_at));
}

// ───────── Helpers ─────────

function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}'` : `${name}'s`;
}
