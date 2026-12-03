/**
 * The ways into a locked account, as large choices: a passkey (when the account has one), another
 * device's approval, or the recovery key. Shared by the web editor's gate and the app's setup step.
 * In the app a passkey is touched in the browser it opens; `WaitingForPasskey` is that moment. In
 * the browser the choices carry pixel illustrations, like the rest of the browser pages. Under the
 * choices, `StartOverLink` is the way out for someone who has none of them.
 */
import { Fingerprint, KeyRound, Laptop, SquareArrowOutUpRight } from "lucide-react";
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
}: {
  status: Extract<EncryptionStatus, { type: "needs_unlock" }>;
  flow: EncryptionFlow;
  onRecoveryKey: () => void;
}) {
  const failed = [flow.unlockWithPasskey, flow.requestApproval]
    .map((mutation) => (mutation.isError ? toAppError(mutation.error) : null))
    .find((error) => error && error.code !== "cancelled");
  return (
    <>
      <div className="nt-setup-perms">
        {status.has_passkey && (
          <SetupOption
            primary
            icon={Fingerprint}
            art={isWeb ? "touch" : undefined}
            title="Use your passkey"
            tag="Quickest"
            description={
              isWeb
                ? "Touch ID, Windows Hello, your phone or a security key."
                : "Your browser opens. Touch your passkey there and you're in."
            }
            busy={flow.unlockWithPasskey.isPending}
            onClick={() => flow.unlockWithPasskey.mutate()}
          />
        )}
        <SetupOption
          primary={!status.has_passkey}
          icon={Laptop}
          art={isWeb ? "laptopCheck" : undefined}
          title="Approve from another device"
          tag={status.has_passkey ? undefined : "Quickest"}
          description="Open Cilica on a computer where your notes already open, check a code and choose Allow."
          busy={flow.requestApproval.isPending}
          onClick={() => flow.requestApproval.mutate()}
        />
        {status.has_recovery_key && (
          <SetupOption
            icon={KeyRound}
            art={isWeb ? "key" : undefined}
            title="Use your recovery key"
            description="The key you saved when you turned on encryption."
            onClick={onRecoveryKey}
          />
        )}
      </div>
      {status.problem && <EncryptionProblem>{status.problem}</EncryptionProblem>}
      {failed && <EncryptionProblem>{failed.message}</EncryptionProblem>}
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
          loading={flow.cancelApproval.isPending}
          onClick={() => flow.cancelApproval.mutate()}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
