/**
 * The web editor's way in. The server only serves it to someone signed in with a plan that
 * includes it, but signing in is not unlocking: until this browser holds the account's keys, it
 * shows the same flow as a new computer. On an account's first device it sets encryption up and
 * shows the recovery key until the person confirms they saved it; otherwise it unlocks by approval
 * from another device or the recovery key. Then the notes open.
 */
import { CircleAlert, LockKeyhole, LogOut, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { EncryptionFlow } from "@/features/account/EncryptionFlow";
import { encryptionSummary } from "@/features/account/encryption";
import { useAccountStatus, useSignOut } from "@/features/account/hooks";
import { useEncryptionFlow, useEncryptionStatus } from "@/features/account/useEncryption";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { errorMessage } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import {
  Button,
  Chip,
  SceneArt,
  SetupBand,
  SetupCard,
  SetupFrame,
  SetupNote,
  SetupStep,
  SetupSteps,
  Spinner,
} from "@/ui";

export function WebGate({ children }: { children: ReactNode }) {
  const { data: status, error } = useEncryptionStatus();
  if (error) return <Problem message={errorMessage(error)} />;
  if (!status || status.type === "checking" || status.type === "off") return <Opening />;
  // A recovery key made here is saved before the notes open
  if (status.type === "ready" && status.recovery_key_saved) return children;
  return <Unlock status={status} />;
}

/** The scene every screen before the notes sits on, with Cilica's name in the band. */
function GateFrame({ title, children }: { title: string; children: ReactNode }) {
  const [ready, setReady] = useState(false);
  // Rise the art in once the first frame is on screen
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 30);
    return () => clearTimeout(timer);
  }, []);
  return (
    <SetupFrame
      phase="steps"
      ready={ready}
      art={<SceneArt />}
      band={<SetupBand start={<span />} title={title} />}
    >
      <SetupSteps>{children}</SetupSteps>
    </SetupFrame>
  );
}

/** While the editor starts and checks this browser's keys. */
function Opening() {
  return (
    <GateFrame title="Cilica">
      <SetupStep id="opening" status="active" title="Opening your notes" summary="">
        <p className="nt-signin-wait">
          <Spinner />
          Checking this browser's keys…
        </p>
      </SetupStep>
    </GateFrame>
  );
}

/** The editor couldn't start: what went wrong, and trying again. */
function Problem({ message }: { message: string }) {
  return (
    <GateFrame title="Cilica">
      <SetupStep
        id="problem"
        status="active"
        title="Cilica couldn't open"
        summary=""
        description={message}
        actions={
          <Button variant="primary" icon={RotateCw} onClick={() => location.reload()}>
            Try again
          </Button>
        }
      />
    </GateFrame>
  );
}

/** What the gate asks for, by where encryption stands. */
function heading(status: EncryptionStatus): { band: string; title: string; description: string } {
  if (status.type === "needs_set_up") {
    return {
      band: "Set up Cilica",
      title: "Set up end-to-end encryption",
      description: `This is the first device on your account. Cilica makes your encryption keys in ${THIS_DEVICE}, and a recovery key for you to keep. The server never sees either.`,
    };
  }
  if (status.type === "ready") {
    return {
      band: "Set up Cilica",
      title: "Save your recovery key",
      description:
        "Encryption is on. Keep your recovery key somewhere safe before you start: it's how you get back in when none of your devices is at hand.",
    };
  }
  return {
    band: "Unlock Cilica",
    title: "Unlock your notes in this browser",
    description:
      "Your notes are encrypted on your devices before they reach the server. Signing in doesn't open them: one of your devices or your recovery key does.",
  };
}

/** Set up, unlock or save the recovery key: everything before the notes open. */
function Unlock({ status }: { status: EncryptionStatus }) {
  const flow = useEncryptionFlow();
  const account = useAccountStatus().data;
  const signOut = useSignOut();
  const connection = account?.type === "signed_in" ? account.connection : null;
  const summary = encryptionSummary(status, THIS_DEVICE);
  const { band, title, description } = heading(status);

  return (
    <GateFrame title={band}>
      <SetupStep
        id="unlock"
        status="active"
        title={title}
        summary=""
        description={description}
        actions={
          // Once set up here, this browser may hold the only copy of the keys: the recovery key
          // is saved before signing out is offered
          status.type === "ready" ? undefined : (
            <Button
              variant="ghost"
              icon={LogOut}
              loading={signOut.isPending}
              onClick={() => signOut.mutate()}
            >
              Sign out
            </Button>
          )
        }
      >
        {connection && (
          <SetupCard
            title={connection.server_name}
            badge={<Chip tone="success">Signed in</Chip>}
            description={connection.account_email}
          />
        )}
        <SetupCard
          title="End-to-end encryption"
          badge={
            <Chip
              tone={summary.tone}
              icon={status.type === "keys_changed" ? CircleAlert : LockKeyhole}
            >
              {summary.label}
            </Chip>
          }
          description={
            flow.recoveryKey
              ? "Encryption is on. Save your recovery key to finish."
              : summary.description
          }
        />
        <EncryptionFlow status={status} flow={flow} />
        <SetupNote>
          This browser keeps your keys and a copy of your notes, both encrypted. Signing out deletes
          them here.
        </SetupNote>
      </SetupStep>
    </GateFrame>
  );
}
