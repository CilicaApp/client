/**
 * The web editor's way in. The server only serves it to someone signed in with a plan that
 * includes it, but signing in is not unlocking: notes are encrypted with keys only the person's
 * devices hold, so until this browser has them it explains that and asks for them. On an account's
 * first device it makes the keys by itself (encryption isn't optional) and shows the recovery key
 * until the person confirms they saved it; otherwise it unlocks with the password, a passkey or the
 * recovery key (signing in with the password or a passkey usually unlocks before this shows).
 * After the account started over somewhere else, it says so
 * before making new keys. Then the notes open, and stay open: when the keys need the person after
 * that, a dialog over them asks (`KeysDialog`), so the page never has to load again.
 *
 * Each screen is a browser page of one kind (ScenePage): a wait while the keys are checked, asks
 * for every step, and faults when the server can't be reached or its keys don't match.
 */
import { KeyRound, LogOut, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  EncryptionProblem,
  EnterPassword,
  EnterRecoveryKey,
  SaveRecoveryKey,
} from "@/features/account/EncryptionFlow";
import { encryptionSummary, startedOverLine } from "@/features/account/encryption";
import { useAccountStatus, useSignOut } from "@/features/account/hooks";
import { unlockReason } from "@/features/account/setup";
import { UnlockChoices } from "@/features/account/UnlockChoices";
import {
  type EncryptionFlow,
  useAutoSetUp,
  useEncryptionFlow,
  useEncryptionStatus,
} from "@/features/account/useEncryption";
import { toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { RECOVERY_KEY_LENGTH } from "@/lib/recoveryKey";
import {
  AssembleLoader,
  Button,
  faultDetails,
  SceneDetails,
  SceneMessage,
  ScenePage,
  SceneTrack,
  SceneWait,
  SetupStep,
} from "@/ui";
import { gatePage, gateStage, type Typing } from "./gateStage";
import { KeysDialog } from "./KeysDialog";

export function WebGate({ children }: { children: ReactNode }) {
  const { data: status, error } = useEncryptionStatus();
  // A recovery key made here is saved before the notes open
  const ready = status?.type === "ready" && status.recovery_key_saved;
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (ready) setOpened(true);
  }, [ready]);

  // Once open, the notes stay; anything the keys need from the person is asked over them
  if (opened || ready)
    return (
      <>
        {children}
        {status && <KeysDialog status={status} />}
      </>
    );
  if (error) return <Problem error={error} />;
  if (!status || status.type === "checking" || status.type === "off") return <Opening />;
  return <Gate status={status} />;
}

// ───────── Frame ─────────

/** One ask screen of the gate: a heading, what it means, and what to do. */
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

/** What the loader builds while the keys are checked: find them, check them, open the notes. */
const OPENING_SHAPES = ["key", "lock", "note"] as const;

/**
 * How long the editor may take to start before it says so. Signing in usually hands the keys over,
 * so the check is done well inside this and a loader would only blink.
 */
const OPENING_GRACE_MS = 400;

/** While the editor starts and checks this browser's keys, once that takes a noticeable moment. */
function Opening() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), OPENING_GRACE_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!slow) return null;
  return (
    <ScenePage kind="wait" title="Opening…">
      <SceneWait
        loader={<AssembleLoader shapes={OPENING_SHAPES} />}
        title="Opening your notes"
        line="Checking this browser's keys"
      />
    </ScenePage>
  );
}

/** The editor couldn't start: what went wrong, trying again, and the details. */
function Problem({ error }: { error: unknown }) {
  const problem = toAppError(error);
  return (
    <ScenePage kind="fault" title="Couldn't open">
      <SceneMessage
        art="browserOff"
        title="This browser couldn't start Cilica"
        actions={<TryAgain />}
        details={<SceneDetails rows={faultDetails(problem.code)} />}
      >
        {problem.message}
      </SceneMessage>
    </ScenePage>
  );
}

/** Loads the page again, which checks everything afresh. */
function TryAgain({ label = "Try again" }: { label?: string }) {
  return (
    <Button variant="primary" icon={RotateCw} onClick={() => location.reload()}>
      {label}
    </Button>
  );
}

/** Signing out, in the foot: it deletes this browser's keys and its copy of the notes. */
function SignOut() {
  const signOut = useSignOut();
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={LogOut}
      loading={signOut.isPending}
      onClick={() => signOut.mutate()}
    >
      Sign out
    </Button>
  );
}

// ───────── The gate ─────────

/** Set up, unlock or save the recovery key: everything before the notes open. */
function Gate({ status }: { status: EncryptionStatus }) {
  const flow = useEncryptionFlow();
  useAutoSetUp(status, flow);
  const account = useAccountStatus().data;
  const connection = account?.type === "signed_in" ? account.connection : null;
  const server = connection?.server_name ?? "the server";
  const [typing, setTyping] = useState<Typing>(null);
  const stage = gateStage(status, {
    keyOnScreen: Boolean(flow.recoveryKey),
    typing,
  });
  const page = gatePage(stage);

  return (
    <ScenePage kind={page.kind} title={page.title} footEnd={page.signOut ? <SignOut /> : undefined}>
      {page.track && <SceneTrack {...page.track} />}
      {stage === "set_up" && <SetUp flow={flow} server={server} />}
      {stage === "started_over" && status.type === "started_over" && (
        <SceneMessage
          art="noteFresh"
          title="Your notes were started over"
          actions={
            <Button
              variant="primary"
              size="lg"
              loading={flow.startFresh.isPending}
              onClick={() => flow.startFresh.mutate()}
            >
              Continue
            </Button>
          }
        >
          {startedOverLine(status, "this browser")}
        </SceneMessage>
      )}
      {stage === "save_key" && <SaveKey flow={flow} />}
      {stage === "choose" && status.type === "needs_unlock" && (
        <Choose
          status={status}
          flow={flow}
          onPassword={() => setTyping("password")}
          onRecoveryKey={() => setTyping("recovery_key")}
        />
      )}
      {stage === "password" && <Password flow={flow} onBack={() => setTyping(null)} />}
      {stage === "recovery_key" && <RecoveryKey flow={flow} onBack={() => setTyping(null)} />}
      {stage === "keys_changed" && (
        <SceneMessage
          art="keyCross"
          title="Your account's keys don't match"
          actions={<TryAgain label="Check again" />}
          details={<SceneDetails rows={faultDetails("keys_changed")} />}
        >
          {encryptionSummary(status, "this browser").description}
        </SceneMessage>
      )}
      {stage === "unavailable" && status.type === "unavailable" && (
        <SceneMessage
          art="unplugged"
          title={`Cilica can't reach ${server}`}
          actions={<TryAgain />}
          details={<SceneDetails rows={faultDetails("unavailable")} />}
        >
          {status.problem}
        </SceneMessage>
      )}
    </ScenePage>
  );
}

// ───────── Locked ─────────

/** A locked account: why signing in wasn't enough, in a line, and the ways to unlock. */
function Choose({
  status,
  flow,
  onPassword,
  onRecoveryKey,
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" }>;
  flow: EncryptionFlow;
  onPassword: () => void;
  onRecoveryKey: () => void;
}) {
  return (
    <Screen id="choose" title="Unlock your notes" description={unlockReason(status)}>
      <UnlockChoices
        status={status}
        flow={flow}
        onPassword={onPassword}
        onRecoveryKey={onRecoveryKey}
      />
    </Screen>
  );
}

/** Unlocking with the account's password. */
function Password({ flow, onBack }: { flow: EncryptionFlow; onBack: () => void }) {
  return (
    <Screen
      id="password"
      title="Enter your password"
      description="Your password opens the copy of your keys sealed to it. It never leaves this browser: the server only learns that it was right."
    >
      <EnterPassword flow={flow} size="md" onBack={onBack} />
    </Screen>
  );
}

/** Unlocking with the recovery key. */
function RecoveryKey({ flow, onBack }: { flow: EncryptionFlow; onBack: () => void }) {
  return (
    <Screen
      id="recovery-key"
      title="Enter your recovery key"
      description={`It's the ${RECOVERY_KEY_LENGTH}-character key Cilica showed when it made your keys. You may have saved it as “Cilica recovery key.txt”, in a password manager or on paper.`}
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

/**
 * The account's first device makes its keys by itself (encryption isn't optional, so there's
 * nothing to ask), then shows the recovery key. Says why when it couldn't, with Try again.
 */
function SetUp({ flow, server }: { flow: EncryptionFlow; server: string }) {
  if (!flow.setUp.isError)
    return (
      <SceneWait
        loader={<AssembleLoader shapes={MAKING_SHAPES} />}
        title="Making your keys"
        line={`Your notes are encrypted with them before they reach ${server}`}
      />
    );
  return (
    <SceneMessage
      art="keyCross"
      title="Cilica couldn't make your keys"
      actions={
        <Button variant="primary" icon={RotateCw} onClick={() => flow.setUp.mutate()}>
          Try again
        </Button>
      }
      details={<SceneDetails rows={faultDetails(toAppError(flow.setUp.error).code)} />}
    >
      {toAppError(flow.setUp.error).message}
    </SceneMessage>
  );
}

/** What the loader builds while the keys are made: the key, then the lock it closes. */
const MAKING_SHAPES = ["key", "lock"] as const;

/** The recovery key, kept before the notes open; or making one when none is on screen. */
function SaveKey({ flow }: { flow: EncryptionFlow }) {
  return (
    <Screen
      id="save-key"
      title="Save your recovery key"
      description="Your keys are made, and your notes are encrypted with them. Keep this key in a password manager, or print it and put it somewhere safe. It's the one thing nobody can reset for you."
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
