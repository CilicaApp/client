/**
 * The web editor's way in. The server only serves it to someone signed in with a plan that
 * includes it, but signing in is not unlocking: until this browser holds the account's keys, it
 * shows how to unlock it (approval from another device, or the recovery key), with the same flow
 * as a new computer. Once unlocked, the notes open.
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
  if (status.type === "ready") return children;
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

/** Locked: unlock this browser, or explain why it can't be yet. */
function Unlock({ status }: { status: EncryptionStatus }) {
  const flow = useEncryptionFlow();
  const account = useAccountStatus().data;
  const signOut = useSignOut();
  const connection = account?.type === "signed_in" ? account.connection : null;
  const summary = encryptionSummary(status, THIS_DEVICE);

  return (
    <GateFrame title="Unlock Cilica">
      <SetupStep
        id="unlock"
        status="active"
        title="Unlock your notes in this browser"
        summary=""
        description="Your notes are encrypted on your devices before they reach the server. Signing in doesn't open them: one of your devices or your recovery key does."
        actions={
          <Button
            variant="ghost"
            icon={LogOut}
            loading={signOut.isPending}
            onClick={() => signOut.mutate()}
          >
            Sign out
          </Button>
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
            status.type === "needs_set_up"
              ? "Your account doesn't have encryption keys yet. Set up encryption in Cilica on your computer first, then come back here to unlock this browser."
              : summary.description
          }
        />
        {status.type !== "needs_set_up" && <EncryptionFlow status={status} flow={flow} />}
        <SetupNote>
          This browser keeps your keys and a copy of your notes, both encrypted. Signing out deletes
          them here.
        </SetupNote>
      </SetupStep>
    </GateFrame>
  );
}
