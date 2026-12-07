/**
 * The encryption flow after signing in, shared by the setup step and Settings › Account and
 * sync: make the account's keys on its first device (by itself: encryption isn't optional, so
 * there's nothing to ask), unlock a new device (the password, a passkey, or the recovery key), continue after the account started over, and show a recovery key until the
 * person confirms they saved it. Renders nothing when there is nothing to do.
 */
import { CircleAlert, Copy, Download, KeyRound, RotateCw } from "lucide-react";
import { useId, useState } from "react";
import { errorMessage, toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { matchesLastGroup, recoveryKeyGroups, recoveryKeyShape } from "@/lib/recoveryKey";
import { toast } from "@/lib/toast";
import { Button, Field, Icon, type PixelArtName, RecoveryKeyPanel, Spinner } from "@/ui";
import { StartOverLink, UnlockChoices, WaitingForPasskey } from "./UnlockChoices";
import { type EncryptionFlow as Flow, saveRecoveryKeyFile, useAutoSetUp } from "./useEncryption";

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
  useAutoSetUp(status, flow);

  // A recovery key on screen comes first, whatever else is going on
  if (flow.recoveryKey) return <SaveRecoveryKey code={flow.recoveryKey} flow={flow} size={size} />;

  switch (status.type) {
    case "needs_set_up":
      return <MakingKeys flow={flow} size={size} />;
    case "started_over":
      return <StartedOver flow={flow} size={size} />;
    case "needs_unlock":
    case "awaiting_passkey":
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

/** While the first device makes the account's keys, or why it couldn't, with Try again. */
function MakingKeys({ flow, size }: { flow: Flow; size: "sm" | "md" }) {
  if (!flow.setUp.isError)
    return (
      <p className="nt-signin-wait" aria-live="polite">
        <Spinner />
        Making your keys…
      </p>
    );
  return (
    <div className="nt-signin-actions">
      <Button size={size} variant="primary" icon={RotateCw} onClick={() => flow.setUp.mutate()}>
        Try again
      </Button>
      <EncryptionProblem>{toAppError(flow.setUp.error).message}</EncryptionProblem>
    </div>
  );
}

/** The account started over elsewhere: continue, which forgets the old keys and makes new ones. */
function StartedOver({ flow, size }: { flow: Flow; size: "sm" | "md" }) {
  const failed = flow.startFresh.isError ? toAppError(flow.startFresh.error).message : null;
  return (
    <div className="nt-signin-actions">
      <Button
        size={size}
        variant="primary"
        loading={flow.startFresh.isPending}
        onClick={() => flow.startFresh.mutate()}
      >
        Continue
      </Button>
      {failed && <EncryptionProblem>{failed}</EncryptionProblem>}
    </div>
  );
}

// ───────── Recovery key ─────────

/**
 * Shows the recovery key with ways to keep it, then checks the person has it by asking for its
 * last group before letting the flow go on.
 */
export function SaveRecoveryKey({
  code,
  flow,
  size,
  art,
}: {
  code: string;
  flow: Flow;
  size: "sm" | "md";
  /** An illustration beside the key, where there's room (setting up sync). */
  art?: PixelArtName;
}) {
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
        toast.error("Cilica did not copy it", {
          description: errorMessage(error),
        }),
      );
  const saveFile = () =>
    void saveRecoveryKeyFile(code)
      .then((done) => done && setSaved(true))
      .catch((error) =>
        toast.error("Cilica did not save the file", {
          description: errorMessage(error),
        }),
      );

  if (!checking) {
    return (
      <RecoveryKeyPanel groups={groups} hint={KEEP_IT_SAFE} art={art}>
        <div className="nt-recovery-actions">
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
      art={art}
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
      {wrong && (
        <EncryptionProblem>
          That doesn't match. Check the last group of the key you saved.
        </EncryptionProblem>
      )}
      {failed && <EncryptionProblem>{failed}</EncryptionProblem>}
    </RecoveryKeyPanel>
  );
}

// ───────── A new device ─────────

/** Unlocks this device: the password, a passkey, or the recovery key. */
function Unlock({
  status,
  flow,
  size,
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" | "awaiting_passkey" }>;
  flow: Flow;
  size: "sm" | "md";
}) {
  const [typing, setTyping] = useState<"recovery_key" | "password" | null>(null);
  const back = () => setTyping(null);

  if (typing === "recovery_key") return <EnterRecoveryKey flow={flow} size={size} onBack={back} />;
  if (typing === "password") return <EnterPassword flow={flow} size={size} onBack={back} />;
  if (status.type === "awaiting_passkey") return <WaitingForPasskey flow={flow} />;

  return (
    <UnlockChoices
      status={status}
      flow={flow}
      onRecoveryKey={() => setTyping("recovery_key")}
      onPassword={() => setTyping("password")}
    />
  );
}

/** The account's password, to unlock without signing in again. */
export function EnterPassword({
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
  const failed = flow.unlockWithPassword.isError
    ? toAppError(flow.unlockWithPassword.error).message
    : null;
  const unlock = () => {
    if (typed) flow.unlockWithPassword.mutate(typed);
  };

  return (
    <div className="nt-recovery-form">
      <label htmlFor={fieldId} className="nt-signin-hint">
        Enter the password you sign in to your account with.
      </label>
      <Field
        id={fieldId}
        size={size}
        type="password"
        autoComplete="current-password"
        icon={KeyRound}
        value={typed}
        autoFocus
        error={failed}
        onChange={(e) => {
          setTyped(e.target.value);
          if (flow.unlockWithPassword.isError) flow.unlockWithPassword.reset();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") unlock();
        }}
      />
      <div className="nt-signin-actions">
        <Button
          size={size}
          variant="primary"
          disabled={!typed}
          loading={flow.unlockWithPassword.isPending}
          onClick={unlock}
        >
          Unlock
        </Button>
        <Button size={size} variant="ghost" onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}

/** The recovery key field: says what's missing as the person types, then unlocks. */
export function EnterRecoveryKey({
  flow,
  size,
  onBack,
  label = "Enter the recovery key Cilica showed when it made your keys. Hyphens and capitals don't matter.",
  backLabel = "Back",
}: {
  flow: Flow;
  size: "sm" | "md";
  onBack: () => void;
  /** What the field asks for, above it. */
  label?: string;
  backLabel?: string;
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
        {label}
      </label>
      <Field
        id={fieldId}
        size={size}
        className="nt-recovery-input"
        value={typed}
        autoFocus
        error={hint ?? failed}
        placeholder="XXXX-XXXX-XXXX-…"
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
          {backLabel}
        </Button>
        {shape.kind === "short" && typed.trim() && (
          <span className="nt-signin-wait">{shape.missing} more characters</span>
        )}
      </div>
      {failed && <StartOverLink />}
    </div>
  );
}

/** A problem in the flow, said plainly. */
export function EncryptionProblem({ children }: { children: string }) {
  return (
    <p className="nt-key-bad" role="alert">
      <Icon icon={CircleAlert} size="sm" />
      {children}
    </p>
  );
}
