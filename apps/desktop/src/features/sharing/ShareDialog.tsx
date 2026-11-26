/**
 * The share dialog: add people by email with a role, everyone who has access (the owner, you,
 * people added, invites waiting to be taken up), each person's safety code to compare in person,
 * General access (only people added, or anyone with the link who can view or edit) with Copy
 * link, and Stop sharing or Leave. Only the owner changes anything; everyone else sees who has
 * access. When the server or plan doesn't allow a part, it says why and that part is off.
 */
import {
  Crown,
  Globe,
  Link,
  Lock,
  LogOut,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { LinkAccess, NoteSharing, ShareInvite, SharePerson, ShareRole } from "@/ipc/types";
import { displayTitle } from "@/lib/format";
import { toast } from "@/lib/toast";
import {
  Avatar,
  Button,
  ConfirmDialog,
  DialogActions,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  Field,
  MenuItem,
  MenuSeparator,
  Notice,
  SafetyCode,
  SelectMenu,
  ShareGlyph,
  ShareList,
  ShareRoleText,
  ShareRow,
  ShareSection,
  Skeleton,
} from "@/ui";
import { useEndSharing, useNoteSharing, useShareChanges } from "./hooks";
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

export function ShareDialog({
  noteId,
  title,
  open,
  onOpenChange,
}: {
  noteId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open && <ShareBody noteId={noteId} title={title} onClose={() => onOpenChange(false)} />}
    </DialogRoot>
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
  const name = displayTitle(title);
  return (
    <DialogSurface className="nt-dialog-wide nt-share-dialog">
      <DialogTitle>Share “{name}”</DialogTitle>
      {isLoading ? (
        <div className="nt-share-loading" aria-busy>
          <Skeleton />
          <Skeleton />
          <Skeleton className="nt-skel-short" />
        </div>
      ) : !sharing ? (
        <Notice tone="warning">
          Sharing for this note couldn't be loaded.{" "}
          {(error as { message?: string } | null)?.message ??
            "Check your connection and try again."}
        </Notice>
      ) : (
        <ShareContent sharing={sharing} noteId={noteId} title={title} onClose={onClose} />
      )}
      {!sharing && (
        <DialogActions>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </DialogActions>
      )}
    </DialogSurface>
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
      <div className="nt-share-body">
        {sharing.waiting_for_key && (
          <Notice icon={ShieldAlert}>
            {waitingForKeyLine(sharing.owner_name)}. The note opens here once it does.
          </Notice>
        )}
        {manage && reason && <Notice>{reason}</Notice>}
        {manage && <AddPeople sharing={sharing} changes={changes} />}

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

      <DialogActions>
        {manage && sharing.shared && (
          <Button
            variant="ghost"
            icon={UserMinus}
            className="nt-share-end"
            onClick={() => ask({ kind: "stop" })}
          >
            Stop sharing
          </Button>
        )}
        {!manage && (
          <Button
            variant="ghost"
            icon={LogOut}
            className="nt-share-end"
            onClick={() => ask({ kind: "leave" })}
          >
            Leave
          </Button>
        )}
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </DialogActions>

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

function AddPeople({ sharing, changes }: { sharing: NoteSharing; changes: Changes }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareRole>("editor");
  const [error, setError] = useState<string | null>(null);
  const off = !sharing.offer.people;
  const adding = changes.pendingKind === "add";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = emailProblem(email, sharing);
    setError(problem);
    if (problem) return;
    const added = email.trim();
    changes.add(added, role, {
      onDone: () => {
        setEmail("");
        toast.success(`Shared with ${added}`);
      },
      onError: setError,
    });
  };

  return (
    <form className="nt-share-add" onSubmit={submit} aria-label="Add people">
      <Field
        id={`${id}-email`}
        type="email"
        icon={UserPlus}
        placeholder="name@example.com"
        aria-label="Email address"
        value={email}
        disabled={off}
        error={error}
        onChange={(e) => {
          setEmail(e.target.value);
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
  );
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
              person.key_changed ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={ShieldCheck}
                  loading={changes.pendingKind === "trust"}
                  onClick={() => changes.trust(person.user_id, person.name)}
                >
                  The codes match: confirm new keys
                </Button>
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

  const copy = async () => {
    if (!sharing.link_url) return;
    try {
      await navigator.clipboard.writeText(sharing.link_url);
      toast.success("Copied the link");
    } catch {
      toast.error("The link was not copied", {
        description: "The clipboard is not available. Try again.",
      });
    }
  };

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
        {sharing.link_url && (
          <Button variant="secondary" size="sm" icon={Link} iconMotion="copy" onClick={copy}>
            Copy link
          </Button>
        )}
      </div>
    </ShareSection>
  );
}
