/**
 * The share panel, a dropdown under the note's Share button. It leads with what most people want:
 * Copy link (when the note has a link) and a field to add people by name or email with a role
 * (people in your organisations are suggested as you type; someone with no account is offered the
 * note's link instead). Below: everyone who has access (the owner, you, people added, invites
 * waiting to be taken up) with each person's safety code to compare in person, General access
 * (only people added, or anyone with the link who can view or edit), and Stop sharing or Leave.
 * Only the owner changes anything; everyone else sees who has access. When the server or plan
 * doesn't allow a part, it says why and that part is off.
 */
import {
  Crown,
  Globe,
  Link,
  Lock,
  LogOut,
  Mail,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
  UserRoundX,
} from "lucide-react";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import type {
  LinkAccess,
  NoAccount,
  NoteSharing,
  ShareInvite,
  SharePerson,
  ShareRole,
} from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { toast } from "@/lib/toast";
import {
  Avatar,
  Button,
  Collapse,
  ConfirmDialog,
  Field,
  MenuItem,
  MenuSeparator,
  Notice,
  PopoverContent,
  SafetyCode,
  SelectMenu,
  ShareGlyph,
  ShareList,
  ShareOffer,
  ShareRoleText,
  ShareRow,
  ShareSection,
  type ShareSuggestion,
  ShareSuggestions,
  Skeleton,
} from "@/ui";
import { ConfirmKeysButton } from "./ConfirmKeys";
import { useEndSharing, useNoteSharing, usePeopleSearch, useShareChanges } from "./hooks";
import { openMail } from "./mail";
import {
  ADD_ROLES,
  accessLine,
  canManage,
  displayName,
  emailProblem,
  type GeneralAccess,
  generalAccess,
  inviteLine,
  leaveBody,
  linkEmail,
  newSuggestions,
  noAccountCopy,
  offeredAccess,
  offerReason,
  orderedPeople,
  personColor,
  personMeta,
  removeBody,
  roleLabel,
  STOP_BODY,
  safetyGroups,
  safetyHint,
  transferBody,
  waitingForKeyLine,
} from "./model";

const GENERAL = [
  { value: "people", label: "Only people added" },
  { value: "link", label: "Anyone with the link" },
] as const satisfies readonly { value: GeneralAccess; label: string }[];

const LINK_ROLES = [
  { value: "view", label: "Can view" },
  { value: "edit", label: "Can edit" },
] as const satisfies readonly { value: Exclude<LinkAccess, "off">; label: string }[];

/** The panel's content, for a `Popover` whose trigger is the Share button. */
export function SharePanel({
  noteId,
  title,
  onClose,
}: {
  noteId: string;
  title: string;
  onClose: () => void;
}) {
  return (
    <PopoverContent align="end" label={`Share “${displayTitle(title)}”`} className="nt-share-panel">
      <ShareBody noteId={noteId} title={title} onClose={onClose} />
    </PopoverContent>
  );
}

type Confirming =
  | { kind: "remove"; person: SharePerson }
  | { kind: "transfer"; person: SharePerson }
  | { kind: "stop" }
  | { kind: "leave" };

function ShareBody({
  noteId,
  title,
  onClose,
}: {
  noteId: string;
  title: string;
  onClose: () => void;
}) {
  const { data: sharing, isLoading, error } = useNoteSharing(noteId);
  if (isLoading) {
    return (
      <>
        <ShareHeader title={title} />
        <div className="nt-share-loading" aria-busy>
          <Skeleton />
          <Skeleton />
          <Skeleton className="nt-skel-short" />
        </div>
      </>
    );
  }
  if (!sharing) {
    return (
      <>
        <ShareHeader title={title} />
        <Notice tone="warning">
          Sharing for this note couldn't be loaded.{" "}
          {(error as { message?: string } | null)?.message ??
            "Check your connection and try again."}
        </Notice>
      </>
    );
  }
  return <ShareContent sharing={sharing} noteId={noteId} title={title} onClose={onClose} />;
}

/** The note's name, and Copy link beside it once the note has a link: one click to share. */
function ShareHeader({ title, linkUrl }: { title: string; linkUrl?: string | null }) {
  return (
    <div className="nt-share-header">
      <h2 className="nt-share-title">Share “{displayTitle(title)}”</h2>
      {linkUrl && (
        <Button
          variant="primary"
          size="sm"
          icon={Link}
          iconMotion="copy"
          onClick={() => void copyLink(linkUrl)}
        >
          Copy link
        </Button>
      )}
    </div>
  );
}

function ShareContent({
  sharing,
  noteId,
  title,
  onClose,
}: {
  sharing: NoteSharing;
  noteId: string;
  title: string;
  onClose: () => void;
}) {
  const changes = useShareChanges(noteId);
  const end = useEndSharing(noteId, title);
  // The last question asked stays while its dialog fades out
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const ask = (next: Confirming) => {
    setConfirming(next);
    setConfirmOpen(true);
  };
  const manage = canManage(sharing);
  const reason = offerReason(sharing);
  const people = orderedPeople(sharing.people);

  return (
    <>
      <ShareHeader title={title} linkUrl={sharing.link_url} />
      <div className="nt-share-body">
        {sharing.waiting_for_key && (
          <Notice icon={ShieldAlert}>
            {waitingForKeyLine(sharing.owner_name)}. The note opens here once it does.
          </Notice>
        )}
        {manage && reason && <Notice>{reason}</Notice>}
        {manage && <AddPeople sharing={sharing} changes={changes} title={title} />}

        <ShareSection title="People with access">
          <ShareList>
            {people.map((person) => (
              <PersonRow
                key={person.user_id}
                person={person}
                sharing={sharing}
                changes={changes}
                onRemove={() => ask({ kind: "remove", person })}
                onTransfer={() => ask({ kind: "transfer", person })}
              />
            ))}
            {sharing.invites.map((invite) => (
              <InviteRow
                key={invite.id}
                invite={invite}
                manage={manage}
                onCancel={() => changes.cancelInvite(invite.id, invite.email)}
              />
            ))}
          </ShareList>
        </ShareSection>

        <GeneralAccessSection sharing={sharing} changes={changes} />
      </div>

      {(sharing.shared || !manage) && (
        <div className="nt-share-footer">
          {manage ? (
            <Button
              variant="ghost"
              size="sm"
              icon={UserMinus}
              onClick={() => ask({ kind: "stop" })}
            >
              Stop sharing
            </Button>
          ) : (
            <Button variant="ghost" size="sm" icon={LogOut} onClick={() => ask({ kind: "leave" })}>
              Leave
            </Button>
          )}
        </div>
      )}

      {/* While a question is open the panel steps back, so only the question shows */}
      {confirmOpen && <span className="nt-share-asking" hidden />}
      {confirming && (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          {...confirmation(confirming, sharing, title)}
          onConfirm={() => {
            switch (confirming.kind) {
              case "remove":
                return changes.remove(confirming.person.user_id, confirming.person.name);
              case "transfer":
                return changes.transfer(confirming.person.user_id, confirming.person.name);
              case "stop":
                return end.stop.mutate(undefined, { onSuccess: onClose });
              case "leave":
                return end.leave.mutate(undefined, { onSuccess: onClose });
            }
          }}
        />
      )}
    </>
  );
}

type Changes = ReturnType<typeof useShareChanges>;

/** The question, what happens and the button for each thing that asks first. */
function confirmation(c: Confirming, sharing: NoteSharing, title: string) {
  const note = `“${displayTitle(title)}”`;
  switch (c.kind) {
    case "remove":
      return {
        title: `Remove ${c.person.name}?`,
        body: removeBody(c.person, sharing.link),
        confirmLabel: `Remove ${c.person.name}`,
        destructive: true,
      };
    case "transfer":
      return {
        title: `Make ${c.person.name} the owner?`,
        body: transferBody(c.person),
        confirmLabel: `Make ${c.person.name} the owner`,
      };
    case "stop":
      return {
        title: `Stop sharing ${note}?`,
        body: STOP_BODY,
        confirmLabel: "Stop sharing",
        destructive: true,
      };
    case "leave":
      return {
        title: `Leave ${note}?`,
        body: leaveBody(sharing),
        confirmLabel: "Leave note",
        destructive: true,
      };
  }
}

// ───────── Adding people ─────────

/** Someone with no account, the role they were going to get, kept while the offer closes. */
interface Offer {
  noAccount: NoAccount;
  role: ShareRole;
}

function AddPeople({
  sharing,
  changes,
  title,
}: {
  sharing: NoteSharing;
  changes: Changes;
  title: string;
}) {
  const id = useId();
  const listId = `${id}-people`;
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareRole>("editor");
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [listClosed, setListClosed] = useState(false);
  // The last offer stays while it closes
  const [offer, setOffer] = useState<Offer | null>(null);
  const [offerOpen, setOfferOpen] = useState(false);
  const off = !sharing.offer.people;
  const adding = changes.pendingKind === "add";

  // People in my organisations, minus everyone already here; the last list stays while it closes
  const found = newSuggestions(usePeopleSearch(email, !off), sharing);
  const shown = useRef(found);
  if (found.length) shown.current = found;
  const listOpen = found.length > 0 && !listClosed;
  const items: ShareSuggestion[] = shown.current.map((person) => ({
    key: person.user_id,
    leading: <Avatar name={person.name} color={personColor(person)} />,
    name: person.name,
    meta: person.email,
  }));

  const add = (input: string) => {
    const problem = emailProblem(input, sharing);
    setError(problem);
    if (problem) return;
    const added = input.trim();
    changes.add(added, role, false, {
      onDone: ({ noAccount }) => {
        if (noAccount) {
          setOffer({ noAccount, role });
          setOfferOpen(true);
          return;
        }
        setEmail("");
        toast.success(`Shared with ${added}`);
      },
      onError: setError,
    });
  };

  const pick = (index: number) => {
    const person = found[index];
    if (!person) return;
    setEmail(person.email);
    setListClosed(true);
    add(person.email);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!listOpen) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((a) => (a + step + found.length) % found.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(Math.min(active, found.length - 1));
    } else if (event.key === "Escape") {
      // Closes the list, not the panel
      event.preventDefault();
      event.stopPropagation();
      setListClosed(true);
    }
  };

  return (
    <div>
      <form
        className="nt-share-add"
        onSubmit={(event) => {
          event.preventDefault();
          add(email);
        }}
        aria-label="Add people"
      >
        <Field
          id={`${id}-email`}
          type="text"
          inputMode="email"
          autoCapitalize="off"
          icon={UserPlus}
          placeholder="Name or email"
          aria-label="Name or email address"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-activedescendant={listOpen ? `${listId}-${active}` : undefined}
          value={email}
          disabled={off}
          error={error}
          onKeyDown={onKeyDown}
          onChange={(e) => {
            setEmail(e.target.value);
            setActive(0);
            setListClosed(false);
            setOfferOpen(false);
            if (error) setError(null);
          }}
          className="nt-share-add-field"
        />
        <SelectMenu
          label="Role for people you add"
          value={role}
          options={ADD_ROLES}
          onChange={setRole}
          disabled={off}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={off} loading={adding}>
          Add
        </Button>
      </form>
      <Collapse open={listOpen}>
        <ShareSuggestions
          id={listId}
          label="People in your organisation"
          items={items}
          active={active}
          onActive={setActive}
          onPick={pick}
        />
      </Collapse>
      <Collapse open={offerOpen}>
        {offer && (
          <NoAccountOffer
            key={offer.noAccount.email}
            offer={offer}
            sharing={sharing}
            changes={changes}
            title={title}
            onInvited={() => {
              setEmail("");
              setOfferOpen(false);
            }}
            onClose={() => setOfferOpen(false)}
          />
        )}
      </Collapse>
    </div>
  );
}

/**
 * Nobody has that email: say so, and offer the note's link (turning it on when it's off, which
 * only the owner can) by email from their own mail app or to copy, or an invite to sign up where
 * the server's sign-up policy would let them.
 */
function NoAccountOffer({
  offer,
  sharing,
  changes,
  title,
  onInvited,
  onClose,
}: {
  offer: Offer;
  sharing: NoteSharing;
  changes: Changes;
  title: string;
  onInvited: () => void;
  onClose: () => void;
}) {
  const { noAccount } = offer;
  const [picked, setPicked] = useState(offeredAccess("off", offer.role));
  const access = sharing.link === "off" ? picked : sharing.link;
  const copy = noAccountCopy(noAccount, sharing, access);
  const links = sharing.offer.links;
  const turningOn = changes.pendingKind === "link";

  /** The link, turned on first when it's off. */
  const withLink = (then: (url: string) => void) => {
    if (sharing.link_url) return then(sharing.link_url);
    changes.setLink(picked, sharing.link, {
      onDone: ({ sharing: next }) => {
        if (next.link_url) then(next.link_url);
      },
    });
  };
  const email = () =>
    withLink(
      (url) =>
        void openMail(
          linkEmail({ to: noAccount.email, ownerName: sharing.owner_name, title, url, access }),
        ),
    );
  const invite = () =>
    changes.add(noAccount.email, offer.role, true, {
      onDone: () => {
        toast.success(`Invited ${noAccount.email} to sign up`);
        onInvited();
      },
      onError: (message) => toast.error("They were not invited", { description: message }),
    });

  return (
    <ShareOffer
      icon={UserRoundX}
      title={copy.title}
      actions={
        <>
          {links && (
            <Button variant="secondary" size="sm" icon={Mail} loading={turningOn} onClick={email}>
              Email the link
            </Button>
          )}
          {links && (
            <Button
              variant="ghost"
              size="sm"
              icon={Link}
              iconMotion="copy"
              onClick={() => withLink((url) => void copyLink(url))}
            >
              Copy link
            </Button>
          )}
          {links && sharing.link === "off" && (
            <SelectMenu
              label="What people with the link can do"
              variant="ghost"
              value={picked}
              options={LINK_ROLES}
              onChange={setPicked}
            />
          )}
          {noAccount.can_sign_up && (
            <Button
              variant="ghost"
              size="sm"
              loading={changes.pendingKind === "add"}
              onClick={invite}
            >
              Invite to sign up
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {copy.body}
    </ShareOffer>
  );
}

/** Copies the note's link, saying whether it worked. */
async function copyLink(url: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url);
    toast.success("Copied the link");
  } catch {
    toast.error("The link was not copied", {
      description: "The clipboard is not available. Try again.",
    });
  }
}

// ───────── People ─────────

function PersonRow({
  person,
  sharing,
  changes,
  onRemove,
  onTransfer,
}: {
  person: SharePerson;
  sharing: NoteSharing;
  changes: Changes;
  onRemove: () => void;
  onTransfer: () => void;
}) {
  const id = useId();
  const groups = safetyGroups(person.safety_code);
  // Changed keys open the code straight away: comparing it is the next step
  const [showCode, setShowCode] = useState(person.key_changed);
  // Confirming sends the code shown, so keys that change again meanwhile are refused
  const confirmCode = person.key_changed ? person.safety_code : null;
  const meta = personMeta(person, sharing);
  const manageThem = canManage(sharing) && !person.is_you && person.role !== "owner";

  return (
    <ShareRow
      leading={<Avatar name={person.name} color={personColor(person)} />}
      name={displayName(person)}
      meta={meta?.text}
      metaTone={meta?.tone}
      trailing={
        <>
          {groups.length > 0 && !person.is_you && (
            <Button
              variant="ghost"
              size="sm"
              icon={person.key_changed ? ShieldAlert : ShieldCheck}
              aria-expanded={showCode}
              aria-controls={`${id}-code`}
              className="nt-share-code-btn"
              onClick={() => setShowCode((s) => !s)}
            >
              {showCode ? "Hide code" : "Safety code"}
            </Button>
          )}
          {manageThem ? (
            <SelectMenu
              label={`Access for ${person.name}`}
              variant="ghost"
              value={person.role}
              options={ADD_ROLES}
              onChange={(role) => role !== person.role && changes.setRole(person.user_id, role)}
            >
              <MenuItem
                icon={Crown}
                disabled={person.waiting_for_key || person.key_changed}
                onSelect={onTransfer}
              >
                Make owner
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon={Trash2} iconMotion="trash" danger onSelect={onRemove}>
                Remove
              </MenuItem>
            </SelectMenu>
          ) : (
            <ShareRoleText>{roleLabel(person.role)}</ShareRoleText>
          )}
        </>
      }
      belowId={`${id}-code`}
      belowOpen={showCode}
      below={
        groups.length > 0 && !person.is_you ? (
          <SafetyCode
            groups={groups}
            label={`Safety code for ${person.name}`}
            hint={safetyHint(person)}
            action={
              confirmCode ? (
                <ConfirmKeysButton
                  loading={changes.pendingKind === "trust"}
                  onConfirm={() => changes.trust(person.user_id, person.name, confirmCode)}
                />
              ) : undefined
            }
          />
        ) : undefined
      }
    />
  );
}

function InviteRow({
  invite,
  manage,
  onCancel,
}: {
  invite: ShareInvite;
  manage: boolean;
  onCancel: () => void;
}) {
  return (
    <ShareRow
      leading={<Avatar name={invite.email} color={1} pending />}
      name={invite.email}
      meta={`${inviteLine(invite)} · ${roleLabel(invite.role)}`}
      trailing={
        manage ? (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel invite
          </Button>
        ) : (
          <ShareRoleText>{roleLabel(invite.role)}</ShareRoleText>
        )
      }
    />
  );
}

// ───────── General access ─────────

function GeneralAccessSection({ sharing, changes }: { sharing: NoteSharing; changes: Changes }) {
  const manage = canManage(sharing);
  const general = generalAccess(sharing.link);
  const linkOff = !sharing.offer.links;
  const linkChoice = sharing.link === "off" ? "view" : sharing.link;

  return (
    <ShareSection title="General access">
      <div className="nt-share-access">
        <ShareGlyph icon={general === "link" ? Globe : Lock} />
        <div className="nt-share-access-what">
          {manage ? (
            <span className="nt-share-access-pickers">
              <SelectMenu
                label="General access"
                variant="ghost"
                align="start"
                value={general}
                options={GENERAL}
                // Turning the link on is what the plan may not allow; turning it off always works
                disabled={linkOff && general === "people"}
                onChange={(next) =>
                  changes.setLink(next === "people" ? "off" : linkChoice, sharing.link)
                }
              />
              {general === "link" && (
                <SelectMenu
                  label="What people with the link can do"
                  variant="ghost"
                  align="start"
                  value={linkChoice}
                  options={LINK_ROLES}
                  disabled={linkOff}
                  onChange={(next) => changes.setLink(next, sharing.link)}
                />
              )}
            </span>
          ) : (
            <span className="nt-share-access-label">
              {general === "people"
                ? "Only people added"
                : `Anyone with the link ${sharing.link === "edit" ? "can edit" : "can view"}`}
            </span>
          )}
          <span className="nt-share-meta">{accessLine(sharing.link)}</span>
        </div>
      </div>
    </ShareSection>
  );
}
