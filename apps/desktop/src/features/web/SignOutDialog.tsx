/**
 * Signing out of the web editor. When this browser holds the only copy of the keys, the dialog
 * leads with the fixes (a new recovery key, a passkey that unlocks) and signing out anyway takes
 * two clicks. Once a fix lands, or when another device or passkey already unlocks, it's a plain
 * confirm that names the way back in. See `signOut.ts` for the rule.
 */
import { Fingerprint, KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { SaveRecoveryKey } from "@/features/account/EncryptionFlow";
import {
  useAddPasskey,
  useDevices,
  useEncryptionFlow,
  usePasskeys,
} from "@/features/account/useEncryption";
import { errorMessage } from "@/ipc/client";
import { toast } from "@/lib/toast";
import {
  Button,
  DialogActions,
  DialogClose,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  PixelArt,
  SetupOption,
} from "@/ui";
import { signOutLine, signOutRisk } from "./signOut";

/** How long the armed Sign out anyway button waits for its second click. */
const ARMED_MS = 4000;

export function SignOutDialog({
  open,
  onOpenChange,
  onSignOut,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSignOut: () => void;
}) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogSurface className="nt-signout-dialog">
          <SignOutBody
            onSignOut={() => {
              onSignOut();
              onOpenChange(false);
            }}
          />
        </DialogSurface>
      )}
    </DialogRoot>
  );
}

/** What the dialog shows, from the account's devices and passkeys. */
function SignOutBody({ onSignOut }: { onSignOut: () => void }) {
  const { data: devices } = useDevices(true);
  const { data: passkeys } = usePasskeys(true);
  const flow = useEncryptionFlow();
  const [backedUp, setBackedUp] = useState(false);
  const risk = signOutRisk(devices, passkeys);

  // A new recovery key counts once it's confirmed as saved
  const showing = flow.recoveryKey !== null;
  useEffect(() => {
    if (flow.confirmRecoveryKey.isSuccess) setBackedUp(true);
  }, [flow.confirmRecoveryKey.isSuccess]);

  if (showing && flow.recoveryKey)
    return (
      <>
        <DialogTitle>Your new recovery key</DialogTitle>
        <DialogDescription>
          Save it somewhere you'll find it again. Your old recovery key stops working now.
        </DialogDescription>
        <SaveRecoveryKey code={flow.recoveryKey} flow={flow} size="sm" />
      </>
    );

  if (risk.type === "elsewhere" || backedUp)
    return (
      <>
        <DialogTitle>
          {backedUp ? "Your new recovery key is saved" : "Sign out of this browser?"}
        </DialogTitle>
        <DialogDescription>
          {risk.type === "elsewhere"
            ? signOutLine(risk)
            : "Your keys and notes are deleted from this browser. To come back, sign in and use the recovery key you just saved."}
        </DialogDescription>
        <DialogActions>
          <DialogClose asChild>
            <Button variant="secondary">Cancel</Button>
          </DialogClose>
          <Button variant="primary" onClick={onSignOut}>
            Sign out
          </Button>
        </DialogActions>
      </>
    );

  return <OnlyCopy flow={flow} onSignOut={onSignOut} />;
}

/** The warning: this browser has the only copy, with the two fixes first. */
function OnlyCopy({
  flow,
  onSignOut,
}: {
  flow: ReturnType<typeof useEncryptionFlow>;
  onSignOut: () => void;
}) {
  const add = useAddPasskey();
  const [armed, setArmed] = useState(false);

  // The armed button goes back to its first state if the second click doesn't come
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ARMED_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  const addPasskey = () =>
    add.mutate(undefined, {
      onError: (error) => {
        // Closing the browser's prompt is a choice, not a failure
        if ((error as { code?: string }).code === "cancelled") return;
        toast.error("Cilica did not add the passkey", { description: errorMessage(error) });
      },
    });

  return (
    <>
      <div className="nt-signout-head">
        <PixelArt name="browserKey" size="md" />
        <DialogTitle>This browser has the only copy of your keys</DialogTitle>
      </div>
      <DialogDescription>
        Signing out deletes them from this browser. After that, only your recovery key can open your
        notes. If you can't find it, make a new one first.
      </DialogDescription>
      <div className="nt-signout-fixes">
        <SetupOption
          primary
          icon={KeyRound}
          art="key"
          title="Make a new recovery key"
          description="Replaces the old one. Takes a minute."
          busy={flow.newRecoveryKey.isPending}
          onClick={() => flow.newRecoveryKey.mutate()}
        />
        <SetupOption
          icon={Fingerprint}
          art="touch"
          title="Add a passkey that unlocks"
          description="Then one touch opens your notes in any browser."
          busy={add.isPending}
          onClick={addPasskey}
        />
      </div>
      <DialogActions>
        <DialogClose asChild>
          <Button variant="secondary">Cancel</Button>
        </DialogClose>
        <Button
          variant="danger"
          className={armed ? "nt-btn-danger-solid" : undefined}
          onClick={() => (armed ? onSignOut() : setArmed(true))}
        >
          {armed ? "Delete keys and sign out" : "Sign out anyway"}
        </Button>
      </DialogActions>
    </>
  );
}
