/**
 * Settings › Account and sync, signed in: end-to-end encryption (with the flow to set it up or
 * unlock this computer), the account's devices with Remove, and the recovery key with Make a new
 * one.
 */
import { CircleCheck, KeyRound, LockKeyhole, ShieldAlert, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { can } from "@/app/platform";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import type { AccountDevice } from "@/ipc/types";
import { toast } from "@/lib/toast";
import { Button, Chip, ConfirmDialog, SettingsGroup, SettingsRow, SkeletonText } from "@/ui";
import { EncryptionFlow } from "./EncryptionFlow";
import { deviceLine, encryptionSummary } from "./encryption";
import {
  type EncryptionFlow as Flow,
  useDevices,
  useEncryptionFlow,
  useEncryptionStatus,
  useRemoveDevice,
} from "./useEncryption";

export function EncryptionSettings() {
  const { data: status } = useEncryptionStatus(true);
  const flow = useEncryptionFlow();
  if (!status) return null;
  const summary = encryptionSummary(status, THIS_DEVICE);
  const ready = status.type === "ready";

  return (
    <>
      <SettingsGroup
        title="Encryption"
        footer={
          ready
            ? undefined
            : "Signing in is not unlocking: your password never opens your notes, only your devices and your recovery key do."
        }
      >
        <SettingsRow
          label="End-to-end encryption"
          description={
            flow.recoveryKey
              ? "Encryption is on. Save your recovery key to finish."
              : summary.description
          }
          control={
            <Chip
              tone={summary.tone}
              icon={
                summary.tone === "success"
                  ? CircleCheck
                  : summary.tone === "danger"
                    ? ShieldAlert
                    : summary.tone === "warning"
                      ? TriangleAlert
                      : LockKeyhole
              }
            >
              {summary.label}
            </Chip>
          }
        >
          {status.type !== "ready" || !status.recovery_key_saved || flow.recoveryKey ? (
            <div className="nt-settings-flow">
              <EncryptionFlow status={status} flow={flow} size="sm" />
            </div>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
      {ready && <Devices />}
      {ready && status.recovery_key_saved && !flow.recoveryKey && can.manageKeys && (
        <RecoveryKeyGroup flow={flow} />
      )}
    </>
  );
}

// ───────── Devices ─────────

/** The account's devices, this one first, each other one with Remove. */
function Devices() {
  const { data: devices, isError } = useDevices(true);
  const remove = useRemoveDevice();
  const [removing, setRemoving] = useState<AccountDevice | null>(null);

  return (
    <SettingsGroup
      title="Devices"
      footer={
        can.manageKeys
          ? "Removing a device signs it out and changes your encryption key, so it can't read anything new. Notes already on it stay there."
          : "To remove another device, use Cilica on your computer: it also changes your encryption key. Signing out here removes this browser."
      }
    >
      {!devices ? (
        <SettingsRow
          label={isError ? "Cilica couldn't load your devices" : "Loading your devices…"}
          description={
            isError ? (
              "Check your connection, then open this page again."
            ) : (
              <SkeletonText lines={1} />
            )
          }
        />
      ) : (
        devices.map((device) => (
          <SettingsRow
            key={device.id}
            label={
              <span className="nt-settings-label-chips">
                {device.name}
                {device.this_device && <Chip>This device</Chip>}
                {!device.verified && (
                  <Chip tone="danger" icon={ShieldAlert}>
                    Not approved by you
                  </Chip>
                )}
              </span>
            }
            description={
              device.verified
                ? deviceLine(device)
                : `${deviceLine(device)} None of your devices approved it. Remove it unless you know why it's here.`
            }
            control={
              // The web editor removes only itself, by signing out
              device.this_device || !can.manageKeys ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={remove.isPending && remove.variables === device.id}
                  onClick={() => setRemoving(device)}
                >
                  Remove
                </Button>
              )
            }
          />
        ))
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? "this device"}?`}
        body={`${removing?.name ?? "It"} is signed out and can't read anything new. Notes already on it stay there. To use it again, approve it from one of your devices or use your recovery key.`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (!removing) return;
          const name = removing.name;
          remove.mutate(removing.id, { onSuccess: () => toast.success(`Removed ${name}`) });
        }}
      />
    </SettingsGroup>
  );
}

// ───────── Recovery key ─────────

/** Making a new recovery key, which replaces the old one. */
function RecoveryKeyGroup({ flow }: { flow: Flow }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <SettingsGroup title="Recovery key">
      <SettingsRow
        label="Recovery key"
        description="Unlocks your notes on a new device when none of your other devices is at hand. Make a new one if you've lost it or think someone else has seen it."
        control={
          <Button
            size="sm"
            icon={KeyRound}
            loading={flow.newRecoveryKey.isPending}
            onClick={() => setConfirming(true)}
          >
            Make a new one
          </Button>
        }
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Make a new recovery key?"
        body="Your current recovery key stops working, so throw away any copies of it. You'll save the new one next."
        confirmLabel="Make a new one"
        onConfirm={() => flow.newRecoveryKey.mutate()}
      />
    </SettingsGroup>
  );
}
