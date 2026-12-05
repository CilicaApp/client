/**
 * Confirming someone's new keys after comparing safety codes: the button the share panel shows
 * under a person whose keys changed, and the panel Shared with me opens for a note that hasn't
 * opened here because its owner's keys changed. Nothing is confirmed without the person's click.
 */
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { ChangedOwnerKeys } from "@/ipc/types";
import { Button, Notice, PopoverContent, SafetyCode } from "@/ui";
import { useConfirmOwnerKeys } from "./hooks";
import { ownerKeysLine, safetyGroups, safetyHint } from "./model";

/** "The codes match: confirm new keys". */
export function ConfirmKeysButton({
  loading,
  onConfirm,
}: {
  loading: boolean;
  onConfirm: () => void;
}) {
  return (
    <Button variant="secondary" size="sm" icon={ShieldCheck} loading={loading} onClick={onConfirm}>
      The codes match: confirm new keys
    </Button>
  );
}

/** The owner's safety code to compare, and the confirm button, for a note from Shared with me. */
export function OwnerKeysPanel({
  spaceId,
  owner,
  onClose,
}: {
  spaceId: string;
  owner: ChangedOwnerKeys;
  onClose: () => void;
}) {
  const confirm = useConfirmOwnerKeys(spaceId, owner);
  return (
    <PopoverContent
      side="right"
      label={`Confirm ${owner.name}'s new keys`}
      className="nt-share-panel"
    >
      <div className="nt-share-header">
        <h2 className="nt-share-title">Confirm {owner.name}'s new keys</h2>
      </div>
      <div className="nt-share-body">
        <Notice tone="warning" icon={ShieldAlert}>
          {ownerKeysLine(owner)}
        </Notice>
        <SafetyCode
          groups={safetyGroups(owner.safety_code)}
          label={`Safety code for ${owner.name}`}
          hint={safetyHint(owner)}
          action={
            <ConfirmKeysButton
              loading={confirm.isPending}
              onConfirm={() => confirm.mutate(undefined, { onSuccess: onClose })}
            />
          }
        />
      </div>
    </PopoverContent>
  );
}
