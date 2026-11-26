/**
 * The encryption flow after signing in, shared by the setup step and Settings › Account and
 * sync: set up the account's keys on its first device, unlock a new device (approval from another
 * device, or the recovery key), and show a recovery key until the person confirms they saved it.
 * Renders nothing when there is nothing to do.
 */
import { CircleAlert, Copy, Download, KeyRound, LockKeyhole, ShieldCheck } from "lucide-react";
import { useId, useState } from "react";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { errorMessage, toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { matchesLastGroup, recoveryKeyGroups, recoveryKeyShape } from "@/lib/recoveryKey";
import { toast } from "@/lib/toast";
import { Button, Field, Icon, RecoveryKeyPanel, SignInCodePanel } from "@/ui";
import { type EncryptionFlow as Flow, saveRecoveryKeyFile } from "./useEncryption";

/** The promise every recovery key comes with. */
const KEEP_IT_SAFE =
  "Save this somewhere safe. Without it and without your devices, your notes can't be recovered.";

export function EncryptionFlow({
  status,
  flow,
  size = "md",
}: {
  status: EncryptionStatus;
  flow: Flow;
  /** `sm` inside Settings rows. */
  size?: "sm" | "md";
}) {
  // A recovery key on screen comes first, whatever else is going on
  if (flow.recoveryKey) return <SaveRecoveryKey code={flow.recoveryKey} flow={flow} size={size} />;

  switch (status.type) {
    case "needs_set_up":
      return <SetUp flow={flow} size={size} />;
    case "needs_unlock":
    case "awaiting_approval":
      return <Unlock status={status} flow={flow} size={size} />;
    case "ready":
      return status.recovery_key_saved ? null : (
        <div className="nt-signin-actions">
          <Button
            size={size}
            variant="primary"
            icon={KeyRound}
            loading={flow.newRecoveryKey.isPending}
            onClick={() => flow.newRecoveryKey.mutate()}
          >
            Make a recovery key
          </Button>
        </div>
      );
    default:
      return null;
  }
}

// ───────── First device ─────────

/** Turns encryption on for an account that has none yet. */
function SetUp({ flow, size }: { flow: Flow; size: "sm" | "md" }) {
  const failed = flow.setUp.isError ? toAppError(flow.setUp.error).message : null;
  return (
    <div className="nt-signin-actions">
      <Button
        size={size}
        variant="primary"
        icon={ShieldCheck}
        loading={flow.setUp.isPending}
        onClick={() => flow.setUp.mutate()}
      >
        Set up encryption
      </Button>
      {failed && <Problem>{failed}</Problem>}
    </div>
  );
}

// ───────── Recovery key ─────────

/**
 * Shows the recovery key with ways to keep it, then checks the person has it by asking for its
 * last group before letting the flow go on.
 */
function SaveRecoveryKey({ code, flow, size }: { code: string; flow: Flow; size: "sm" | "md" }) {
  const [checking, setChecking] = useState(false);
  const [typed, setTyped] = useState("");
  const [saved, setSaved] = useState(false);
  const fieldId = useId();
  const groups = recoveryKeyGroups(code);
  const matches = matchesLastGroup(code, typed);
  const wrong = typed.replace(/[\s-]/g, "").length >= 4 && !matches;

  const copy = () =>
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setSaved(true);
        toast.success("Recovery key copied", {
          description: "Paste it into your password manager, then clear it from the clipboard.",
        });
      })
      .catch((error) =>
        toast.error("Cilica did not copy it", { description: errorMessage(error) }),
      );
  const saveFile = () =>
    void saveRecoveryKeyFile(code)
      .then((done) => done && setSaved(true))
      .catch((error) =>
        toast.error("Cilica did not save the file", { description: errorMessage(error) }),
      );

  if (!checking) {
    return (
      <RecoveryKeyPanel groups={groups} hint={KEEP_IT_SAFE}>
        <div className="nt-signin-actions">
          <Button size={size} icon={Download} onClick={saveFile}>
            Save as file…
          </Button>
          <Button size={size} icon={Copy} onClick={copy}>
            Copy
          </Button>
          <Button
            size={size}
            variant={saved ? "primary" : "secondary"}
            onClick={() => setChecking(true)}
          >
            I've saved it
          </Button>
        </div>
      </RecoveryKeyPanel>
    );
  }

  const failed = flow.confirmRecoveryKey.isError
    ? toAppError(flow.confirmRecoveryKey.error).message
    : null;
  return (
    <RecoveryKeyPanel
      groups={groups.map((group, index) => (index === groups.length - 1 ? "····" : group))}
      hint={
        <label htmlFor={fieldId}>
          To check you have it, type the last four characters of your recovery key.
        </label>
      }
    >
      <div className="nt-recovery-check">
        <Field
          id={fieldId}
          size={size}
          className="nt-recovery-last"
          value={typed}
          maxLength={6}
          autoFocus
          aria-invalid={wrong || undefined}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matches) flow.confirmRecoveryKey.mutate();
          }}
        />
        <Button
          size={size}
          variant="primary"
          disabled={!matches}
          loading={flow.confirmRecoveryKey.isPending}
          onClick={() => flow.confirmRecoveryKey.mutate()}
        >
          Done
        </Button>
        <Button
          size={size}
          variant="ghost"
          onClick={() => {
            setChecking(false);
            setTyped("");
          }}
        >
          Show the key again
        </Button>
      </div>
      {wrong && <Problem>That doesn't match. Check the last group of the key you saved.</Problem>}
      {failed && <Problem>{failed}</Problem>}
    </RecoveryKeyPanel>
  );
}

// ───────── A new device ─────────

/** Unlocks this device: approval from another device, or the recovery key. */
function Unlock({
  status,
  flow,
  size,
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" | "awaiting_approval" }>;
  flow: Flow;
  size: "sm" | "md";
}) {
  const [usingKey, setUsingKey] = useState(false);
  const requestFailed = flow.requestApproval.isError
    ? toAppError(flow.requestApproval.error).message
    : null;

  if (usingKey)
    return <EnterRecoveryKey flow={flow} size={size} onBack={() => setUsingKey(false)} />;

  if (status.type === "awaiting_approval") {
    return (
      <SignInCodePanel
        code={status.pairing_code}
        hint={`On one of your other devices, open Cilica and check it shows this code, then allow ${THIS_DEVICE}.`}
        waiting="Waiting for approval…"
        actions={
          <>
            <Button
              size={size}
              variant="secondary"
              icon={KeyRound}
              onClick={() => setUsingKey(true)}
            >
              Use your recovery key instead
            </Button>
            <Button
              size={size}
              variant="ghost"
              loading={flow.cancelApproval.isPending}
              onClick={() => flow.cancelApproval.mutate()}
            >
              Cancel
            </Button>
          </>
        }
      />
    );
  }

  return (
    <div className="nt-recovery-form">
      {status.problem && <Problem>{status.problem}</Problem>}
      <div className="nt-signin-actions">
        <Button
          size={size}
          variant="primary"
          icon={LockKeyhole}
          loading={flow.requestApproval.isPending}
          onClick={() => flow.requestApproval.mutate()}
        >
          Approve from another device
        </Button>
        {status.has_recovery_key && (
          <Button size={size} icon={KeyRound} onClick={() => setUsingKey(true)}>
            Use your recovery key
          </Button>
        )}
      </div>
      {requestFailed && <Problem>{requestFailed}</Problem>}
    </div>
  );
}

/** The recovery key field: says what's missing as the person types, then unlocks. */
function EnterRecoveryKey({
  flow,
  size,
  onBack,
}: {
  flow: Flow;
  size: "sm" | "md";
  onBack: () => void;
}) {
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const shape = recoveryKeyShape(typed);
  const failed = flow.recover.isError ? toAppError(flow.recover.error).message : null;
  const hint =
    shape.kind === "stray"
      ? `“${shape.character}” can't appear in a recovery key. Check that character.`
      : shape.kind === "long"
        ? "That's longer than a recovery key. Check for extra characters."
        : null;
  const unlock = () => {
    if (shape.kind === "complete") flow.recover.mutate(typed);
  };

  return (
    <div className="nt-recovery-form">
      <label htmlFor={fieldId} className="nt-signin-hint">
        Enter the recovery key you saved when you set up encryption. Hyphens and capitals don't
        matter.
      </label>
      <Field
        id={fieldId}
        size={size}
        className="nt-recovery-input"
        value={typed}
        autoFocus
        error={hint ?? failed}
        placeholder="7K3M-Q9WD-2HXR-…"
        onChange={(e) => {
          setTyped(e.target.value);
          if (flow.recover.isError) flow.recover.reset();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") unlock();
        }}
      />
      <div className="nt-signin-actions">
        <Button
          size={size}
          variant="primary"
          disabled={shape.kind !== "complete"}
          loading={flow.recover.isPending}
          onClick={unlock}
        >
          Unlock
        </Button>
        <Button size={size} variant="ghost" onClick={onBack}>
          Back
        </Button>
        {shape.kind === "short" && typed.trim() && (
          <span className="nt-signin-wait">{shape.missing} more characters</span>
        )}
      </div>
    </div>
  );
}

/** A problem in the flow, said plainly. */
function Problem({ children }: { children: string }) {
  return (
    <p className="nt-key-bad" role="alert">
      <Icon icon={CircleAlert} size="sm" />
      {children}
    </p>
  );
}
