/**
 * The web editor's way in. The server only serves it to someone signed in with a plan that
 * includes it, but signing in is not unlocking: notes are encrypted with keys only the person's
 * devices hold, so until this browser has them it explains that and asks for them. On an account's
 * first device it sets encryption up and shows the recovery key until the person confirms they
 * saved it; otherwise it unlocks by approval from another device or the recovery key. Then the
 * notes open.
 */
import { Globe, KeyRound, Laptop, Lock, LogOut, RotateCw, Server, ShieldCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  EncryptionProblem,
  EnterRecoveryKey,
  SaveRecoveryKey,
} from "@/features/account/EncryptionFlow";
import { encryptionSummary } from "@/features/account/encryption";
import { useAccountStatus, useSignOut } from "@/features/account/hooks";
import { UnlockChoices } from "@/features/account/UnlockChoices";
import {
  type EncryptionFlow,
  useEncryptionFlow,
  useEncryptionStatus,
} from "@/features/account/useEncryption";
import { errorMessage, toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { RECOVERY_KEY_LENGTH } from "@/lib/recoveryKey";
import {
  Button,
  Chip,
  SetupHowTo,
  SetupHowToStep,
  SetupKeyPath,
  SetupLabel,
  SetupNote,
  SetupScene,
  SetupStep,
  Spinner,
} from "@/ui";
import { gateStage } from "./gateStage";

export function WebGate({ children }: { children: ReactNode }) {
  const { data: status, error } = useEncryptionStatus();
  if (error) return <Problem message={errorMessage(error)} />;
  if (!status || status.type === "checking" || status.type === "off") return <Opening />;
  // A recovery key made here is saved before the notes open
  if (status.type === "ready" && status.recovery_key_saved) return children;
  return <Gate status={status} />;
}

// ───────── Frame ─────────

/** One screen of the gate: a heading, what it means, and what to do. */
function Screen({
  id,
  title,
  description,
  actions,
  children,
}: {
  id: string;
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <SetupStep
      id={id}
      status="active"
      title={title}
      summary=""
      description={description}
      actions={actions}
    >
      {children}
    </SetupStep>
  );
}

/** While the editor starts and checks this browser's keys. */
function Opening() {
  return (
    <SetupScene band="Cilica">
      <Screen id="opening" title="Opening your notes" description="">
        <p className="nt-signin-wait">
          <Spinner />
          Checking this browser's keys…
        </p>
      </Screen>
    </SetupScene>
  );
}

/** The editor couldn't start: what went wrong, and trying again. */
function Problem({ message }: { message: string }) {
  return (
    <SetupScene band="Cilica">
      <Screen
        id="problem"
        title="Cilica couldn't open"
        description={message}
        actions={<TryAgain />}
      />
    </SetupScene>
  );
}

function TryAgain() {
  return (
    <Button variant="primary" icon={RotateCw} onClick={() => location.reload()}>
      Try again
    </Button>
  );
}

// ───────── The gate ─────────

/** Set up, unlock or save the recovery key: everything before the notes open. */
function Gate({ status }: { status: EncryptionStatus }) {
  const flow = useEncryptionFlow();
  const account = useAccountStatus().data;
  const connection = account?.type === "signed_in" ? account.connection : null;
  const server = connection?.server_name ?? "the server";
  const [usingKey, setUsingKey] = useState(false);
  const stage = gateStage(status, { keyOnScreen: Boolean(flow.recoveryKey), usingKey });

  return (
    <SetupScene
      band={stage === "set_up" || stage === "save_key" ? "Set up Cilica" : "Unlock Cilica"}
    >
      {stage === "set_up" && <SetUp flow={flow} server={server} />}
      {stage === "save_key" && <SaveKey flow={flow} />}
      {stage === "choose" && status.type === "needs_unlock" && (
        <Choose
          status={status}
          flow={flow}
          server={server}
          email={connection?.account_email ?? null}
          onRecoveryKey={() => setUsingKey(true)}
        />
      )}
      {stage === "approving" && status.type === "awaiting_approval" && (
        <Approving code={status.pairing_code} flow={flow} onRecoveryKey={() => setUsingKey(true)} />
      )}
      {stage === "recovery_key" && <RecoveryKey flow={flow} onBack={() => setUsingKey(false)} />}
      {stage === "keys_changed" && (
        <Screen
          id="keys-changed"
          title="Cilica stopped to keep your notes safe"
          description={encryptionSummary(status, "this browser").description}
        />
      )}
      {stage === "unavailable" && status.type === "unavailable" && (
        <Screen
          id="unavailable"
          title={`Cilica can't reach ${server}`}
          description={status.problem}
          actions={<TryAgain />}
        />
      )}
      {/* Once set up here, this browser may hold the only copy of the keys: the recovery key is
          saved before signing out is offered */}
      {stage !== "save_key" && <Leaving />}
    </SetupScene>
  );
}

/** What this browser keeps, and signing out. */
function Leaving() {
  const signOut = useSignOut();
  return (
    <div className="nt-setup-actions">
      <SetupNote>
        Once unlocked, this browser keeps your keys and an encrypted copy of your notes. Signing out
        deletes both from it.
      </SetupNote>
      <Button
        variant="ghost"
        size="sm"
        icon={LogOut}
        loading={signOut.isPending}
        onClick={() => signOut.mutate()}
      >
        Sign out
      </Button>
    </div>
  );
}

// ───────── Locked ─────────

/** A locked account: why signing in wasn't enough, and the two ways to unlock. */
function Choose({
  status,
  flow,
  server,
  email,
  onRecoveryKey,
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" }>;
  flow: EncryptionFlow;
  server: string;
  email: string | null;
  onRecoveryKey: () => void;
}) {
  return (
    <Screen
      id="choose"
      title="Unlock your notes"
      description={
        <>
          You're signed in{email ? ` as ${email}` : ""}, but your notes are still locked. They're
          encrypted with keys that only your devices hold, so this browser needs a copy of them.
        </>
      }
    >
      <SetupKeyPath
        label="Where your keys are"
        link={Lock}
        stops={[
          {
            icon: Laptop,
            title: "Your devices",
            state: <Chip tone="success">Have the keys</Chip>,
          },
          {
            icon: Server,
            title: server,
            state: <Chip>Can't read your notes</Chip>,
          },
          {
            icon: Globe,
            title: "This browser",
            state: <Chip tone="warning">Needs the keys</Chip>,
            here: true,
          },
        ]}
      />
      <SetupLabel>How do you want to unlock?</SetupLabel>
      <UnlockChoices status={status} flow={flow} onRecoveryKey={onRecoveryKey} />
    </Screen>
  );
}

/** Waiting for another device: what to do there, step by step, with the code to compare. */
function Approving({
  code,
  flow,
  onRecoveryKey,
}: {
  code: string;
  flow: EncryptionFlow;
  onRecoveryKey: () => void;
}) {
  return (
    <Screen
      id="approving"
      title="Approve this browser"
      description="Your other device sends the keys straight to this browser, sealed so only it can open them. The server passes them on without being able to read them."
      actions={
        <>
          <Button variant="secondary" icon={KeyRound} onClick={onRecoveryKey}>
            Use your recovery key instead
          </Button>
          <Button
            variant="ghost"
            loading={flow.cancelApproval.isPending}
            onClick={() => flow.cancelApproval.mutate()}
          >
            Cancel
          </Button>
        </>
      }
    >
      <SetupHowTo>
        <SetupHowToStep
          title="Open Cilica on another of your devices"
          text="Any computer where your notes already open. A request to allow this browser appears there."
        />
        <SetupHowToStep title="Check it shows this code" text="If the code is different, deny it.">
          <output className="nt-signin-code" aria-label={`Code ${code.split("").join(" ")}`}>
            {code}
          </output>
        </SetupHowToStep>
        <SetupHowToStep title="Choose Allow" text="Your notes open here on their own." />
      </SetupHowTo>
      <p className="nt-signin-wait" aria-live="polite">
        <Spinner />
        Waiting for approval…
      </p>
    </Screen>
  );
}

/** Unlocking with the recovery key. */
function RecoveryKey({ flow, onBack }: { flow: EncryptionFlow; onBack: () => void }) {
  return (
    <Screen
      id="recovery-key"
      title="Enter your recovery key"
      description={`It's the ${RECOVERY_KEY_LENGTH}-character key Cilica showed when you turned on encryption. You may have saved it as “Cilica recovery key.txt”, in a password manager or on paper.`}
    >
      <EnterRecoveryKey
        flow={flow}
        size="md"
        onBack={onBack}
        label="Recovery key. Hyphens and capitals don't matter."
        backLabel="Use another way"
      />
    </Screen>
  );
}

// ───────── First device ─────────

/** An account without encryption yet: what turning it on does, then doing it. */
function SetUp({ flow, server }: { flow: EncryptionFlow; server: string }) {
  const failed = flow.setUp.isError ? toAppError(flow.setUp.error).message : null;
  return (
    <Screen
      id="set-up"
      title="Turn on end-to-end encryption"
      description={`This is the first device on your account, so Cilica makes your keys here. Your notes are encrypted with them before they reach ${server}, and only your devices can read them.`}
      actions={
        <Button
          variant="primary"
          icon={ShieldCheck}
          loading={flow.setUp.isPending}
          onClick={() => flow.setUp.mutate()}
        >
          Turn on encryption
        </Button>
      }
    >
      <SetupHowTo>
        <SetupHowToStep
          title="Cilica makes your keys in this browser"
          text={`${server} never sees them.`}
        />
        <SetupHowToStep
          title="You save a recovery key"
          text="It's how you get back in if you lose all your devices. Nobody can reset it for you."
        />
        <SetupHowToStep
          title="Your notes open"
          text="Add your other devices later by approving them from here."
        />
      </SetupHowTo>
      {failed && <EncryptionProblem>{failed}</EncryptionProblem>}
    </Screen>
  );
}

/** The recovery key, kept before the notes open; or making one when none is on screen. */
function SaveKey({ flow }: { flow: EncryptionFlow }) {
  return (
    <Screen
      id="save-key"
      title="Save your recovery key"
      description="Encryption is on. Keep this key in a password manager, or print it and put it somewhere safe. It's the one thing nobody can reset for you."
    >
      {flow.recoveryKey ? (
        <SaveRecoveryKey code={flow.recoveryKey} flow={flow} size="md" />
      ) : (
        <div className="nt-setup-actions">
          <Button
            variant="primary"
            icon={KeyRound}
            loading={flow.newRecoveryKey.isPending}
            onClick={() => flow.newRecoveryKey.mutate()}
          >
            Make a recovery key
          </Button>
          {flow.newRecoveryKey.isError && (
            <EncryptionProblem>{toAppError(flow.newRecoveryKey.error).message}</EncryptionProblem>
          )}
        </div>
      )}
    </Screen>
  );
}
