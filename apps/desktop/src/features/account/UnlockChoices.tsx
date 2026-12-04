/**
 * The ways into a locked account, as large choices: the password (when it unlocks the account), a
 * passkey (when the account has one), or the recovery key. Shared by the web editor's gate and the app's setup step.
 * In the app a passkey is touched in the browser it opens; `WaitingForPasskey` is that moment. In
 * the browser the choices carry pixel illustrations, like the rest of the browser pages. Under the
 * choices, `StartOverLink` is the way out for someone who has none of them.
 */
import { Fingerprint, KeyRound, LockKeyhole, SquareArrowOutUpRight } from "lucide-react";
import { isWeb } from "@/app/platform";
import { toAppError } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { Button, SetupHowTo, SetupHowToStep, SetupOption, Spinner } from "@/ui";
import { EncryptionProblem } from "./EncryptionFlow";
import { openInBrowser, useAccountStatus } from "./hooks";
import type { EncryptionFlow } from "./useEncryption";

/** The choices for a locked account, the quickest first. */
export function UnlockChoices({
  status,
  flow,
  onRecoveryKey,
  onPassword,
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" }>;
  flow: EncryptionFlow;
  onRecoveryKey: () => void;
  onPassword: () => void;
}) {
  const failed = flow.unlockWithPasskey.isError ? toAppError(flow.unlockWithPasskey.error) : null;
  return (
    <>
      <div className="nt-setup-perms">
        {status.has_password && (
          <SetupOption
            primary
            icon={LockKeyhole}
            art={isWeb ? "lock" : undefined}
            title="Use your password"
            tag="Quickest"
            description="The password you sign in to your account with."
            onClick={onPassword}
          />
        )}
        {status.has_passkey && (
          <SetupOption
            primary={!status.has_password}
            icon={Fingerprint}
            art={isWeb ? "touch" : undefined}
            title="Use your passkey"
            tag={status.has_password ? undefined : "Quickest"}
            description={
              isWeb
                ? "Touch ID, Windows Hello, your phone or a security key."
                : "Your browser opens. Touch your passkey there and you're in."
            }
            busy={flow.unlockWithPasskey.isPending}
            onClick={() => flow.unlockWithPasskey.mutate()}
          />
        )}
        {status.has_recovery_key && (
          <SetupOption
            primary={!status.has_password && !status.has_passkey}
            icon={KeyRound}
            art={isWeb ? "key" : undefined}
            title="Use your recovery key"
            description="The key you saved when you turned on encryption."
            onClick={onRecoveryKey}
          />
        )}
      </div>
      {status.problem && <EncryptionProblem>{status.problem}</EncryptionProblem>}
      {failed && failed.code !== "cancelled" && (
        <EncryptionProblem>{failed.message}</EncryptionProblem>
      )}
      <StartOverLink />
    </>
  );
}

/**
 * The way out for someone who has lost every way in: the start-over page, here in the browser or,
 * from the app, in the browser it opens. Quiet on purpose, so it's found when needed and never
 * tempting before.
 */
export function StartOverLink() {
  const { data: account } = useAccountStatus();
  const server = account?.type === "signed_in" ? account.connection.url : null;
  if (!isWeb && !server) return null;
  const open = () => {
    if (isWeb) location.assign("/start-over");
    else if (server) openInBrowser(new URL("/start-over?from=app", server).toString());
  };
  return (
    <p className="nt-unlock-lost">
      Lost all of these?{" "}
      <button type="button" className="nt-text-link" onClick={open}>
        Start over
      </button>
    </p>
  );
}

/** The app waiting while the person touches their passkey in the browser. */
export function WaitingForPasskey({ flow }: { flow: EncryptionFlow }) {
  return (
    <div className="nt-recovery-form">
      <SetupHowTo>
        <SetupHowToStep
          title="Touch your passkey in your browser"
          text="A page opened there for it."
        />
        <SetupHowToStep title="Come back here" text="Cilica unlocks by itself." />
      </SetupHowTo>
      <p className="nt-signin-wait" aria-live="polite">
        <Spinner />
        Waiting for your passkey…
      </p>
      <div className="nt-signin-actions">
        <Button
          variant="secondary"
          icon={SquareArrowOutUpRight}
          loading={flow.openPasskeyPage.isPending}
          onClick={() => flow.openPasskeyPage.mutate()}
        >
          Open the page again
        </Button>
        <Button
          variant="ghost"
          loading={flow.cancelPasskey.isPending}
          onClick={() => flow.cancelPasskey.mutate()}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
