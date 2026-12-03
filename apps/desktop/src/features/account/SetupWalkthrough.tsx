/**
 * Setting up sync, as a walkthrough with a line per step: sign in in the browser, choose a plan (a
 * new Cilica Cloud account), make this device's keys or unlock it, save the recovery key (a new
 * account), then the first sync. Which step is on screen comes from the account and encryption
 * status (setup.ts), so leaving and coming back lands on the right one. The page owns the sign-in
 * and encryption flows and passes them in, so nothing is lost as the account signs in.
 */
import { ArrowLeft, Check, ExternalLink, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { can } from "@/app/platform";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { toAppError } from "@/ipc/client";
import type { AccountStatus, EncryptionStatus } from "@/ipc/types";
import {
  AddressPill,
  Button,
  ChoiceRow,
  ChoiceRows,
  ConnectProblem,
  ConnectWaiting,
  Icon,
  PlanOption,
  PlanOptions,
  Progress,
  RollingNumber,
  SettingsGroup,
  SettingsRow,
  Spinner,
  Switch,
  WalkActions,
  WalkCount,
  WalkHead,
  WalkLines,
  WalkSteps,
} from "@/ui";
import { CILICA_PLAN, TEAM_INCLUDES } from "./cloudPlans";
import { EncryptionFlow, EncryptionProblem, EnterRecoveryKey } from "./EncryptionFlow";
import { UNLOCK_FOOTER } from "./EncryptionSettings";
import {
  CILICA_PLANS_URL,
  openInBrowser,
  useRefreshAccount,
  type useServerSignIn,
  useSignOut,
} from "./hooks";
import {
  currentStep,
  keysStepCopy,
  lineStates,
  type SetupFacts,
  type SetupStepKey,
  setupLines,
  type Walk,
} from "./setup";
import { shownServer } from "./signIn";
import { StartOverLink } from "./UnlockChoices";
import { type EncryptionFlow as Flow, useAutoSetUp } from "./useEncryption";
import { useBackUpRecordings, useSyncOverview, useSyncStatus } from "./useSync";

const ORDER: readonly SetupStepKey[] = ["signin", "plan", "keys", "recovery", "sync"];

/** "cloud.cilica.si" from "https://cloud.cilica.si". */
const host = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

export function SetupWalkthrough({
  account,
  walk,
  onWalk,
  signIn,
  encryption,
  flow,
  onLeave,
}: {
  account: AccountStatus;
  walk: Walk;
  onWalk: (walk: Walk) => void;
  signIn: ReturnType<typeof useServerSignIn>;
  encryption: EncryptionStatus | undefined;
  flow: Flow;
  /** Back to the page before setup (not signed in), or out of it once finished. */
  onLeave: () => void;
}) {
  const signedIn = account.type === "signed_in" ? account : null;
  const details = signedIn?.details ?? null;
  const facts: SetupFacts = {
    signedIn: Boolean(signedIn),
    entitlements: details?.entitlements ?? null,
    encryption,
    recoveryKeyShown: Boolean(flow.recoveryKey),
  };
  const step = currentStep(walk, facts);
  const sync = useSyncStatus();
  const finished = step === "sync" && sync.data?.type === "synced";
  const lines = setupLines(walk, facts);
  const { states, index, count } = lineStates(lines, step, finished);
  const signOut = useSignOut();

  // Encryption isn't optional: a new account's keys are made as soon as it needs them
  useAutoSetUp(encryption, flow);

  // The plan's line stays once its step has been on screen
  useEffect(() => {
    if (step === "plan" && !walk.planShown) onWalk({ ...walk, planShown: true });
  }, [step, walk, onWalk]);

  // Steps slide in from the side they're heading
  const previous = useRef(step);
  const direction = ORDER.indexOf(step) >= ORDER.indexOf(previous.current) ? 1 : -1;
  useEffect(() => {
    previous.current = step;
  }, [step]);

  const serverName =
    signedIn?.connection.server_name ??
    shownServer(signIn.state)?.name ??
    (walk.where === "cloud" ? "Cilica Cloud" : host(walk.url));
  const stepCount = `Step ${index + 1} of ${count}`;

  return (
    <div className="nt-settings-page">
      <WalkLines
        label="Setting up sync"
        lines={lines}
        states={states}
        leading={
          signedIn ? (
            <Button
              size="sm"
              variant="ghost"
              loading={signOut.isPending}
              onClick={() => signOut.mutate(undefined, { onSuccess: onLeave })}
            >
              Sign out
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={ArrowLeft}
              onClick={() => {
                signIn.cancel();
                onLeave();
              }}
            >
              Account and sync
            </Button>
          )
        }
        caption={`Setting up ${serverName}`}
      />
      <WalkSteps step={step} direction={direction}>
        {step === "signin" ? (
          <SignInStep count={stepCount} walk={walk} signIn={signIn} onBack={onLeave} />
        ) : step === "plan" ? (
          <PlanStep
            count={stepCount}
            upgrade={details?.server.links.upgrade ?? null}
            onLater={() => onWalk({ ...walk, planLater: true })}
          />
        ) : step === "keys" ? (
          <KeysStep count={stepCount} status={encryption} flow={flow} server={serverName} />
        ) : step === "recovery" ? (
          <RecoveryStep count={stepCount} status={encryption} flow={flow} />
        ) : (
          <SyncStep count={stepCount} server={serverName} onDone={onLeave} />
        )}
      </WalkSteps>
    </div>
  );
}

// ───────── Sign in ─────────

function SignInStep({
  count,
  walk,
  signIn,
  onBack,
}: {
  count: string;
  walk: Walk;
  signIn: ReturnType<typeof useServerSignIn>;
  onBack: () => void;
}) {
  const { state } = signIn;
  const url = state.phase === "waiting" ? state.signIn.server.url : walk.url;
  const restart = () => void signIn.start(url);
  return (
    <>
      <WalkHead
        count={count}
        title="Sign in with your browser"
        description={`${host(url)} opens in your browser. Sign in or create an account there, and this page moves on by itself.`}
      />
      <SettingsGroup footer="Nothing from your notes is sent yet. That happens once encryption is set up.">
        <div className="nt-settings-row nt-walk-signin">
          <AddressPill>{host(url)}</AddressPill>
          {state.phase === "failed" ? (
            <ConnectProblem title="Sign-in didn't work.">{state.message}</ConnectProblem>
          ) : state.phase === "starting" ? (
            <ConnectWaiting>Opening your browser…</ConnectWaiting>
          ) : state.phase === "waiting" ? (
            <ConnectWaiting working={false}>Waiting for you in your browser.</ConnectWaiting>
          ) : state.phase === "signed_in" ? (
            <span className="nt-walk-done t-callout">
              <Icon icon={Check} size="sm" />
              Signed in
            </span>
          ) : (
            <span className="t-callout">Sign-in stopped before it finished.</span>
          )}
        </div>
      </SettingsGroup>
      <WalkActions
        note={
          <Button
            variant="ghost"
            icon={ArrowLeft}
            onClick={() => {
              signIn.cancel();
              onBack();
            }}
          >
            Back
          </Button>
        }
      >
        {state.phase === "waiting" ? (
          <Button
            icon={ExternalLink}
            aria-label="Open the page again (in your browser)"
            onClick={() => openInBrowser(state.signIn.url)}
          >
            Open the page again
          </Button>
        ) : (
          state.phase !== "signed_in" && (
            <Button
              variant="primary"
              icon={RotateCw}
              loading={state.phase === "starting"}
              onClick={restart}
            >
              Sign in again
            </Button>
          )
        )}
      </WalkActions>
    </>
  );
}

// ───────── Plan ─────────

/** How often to ask the server whether the plan changed while the person pays in the browser. */
const PLAN_CHECK_MS = 5000;

function PlanStep({
  count,
  upgrade,
  onLater,
}: {
  count: string;
  /** The server's own page for upgrading, when it gives one. */
  upgrade: string | null;
  onLater: () => void;
}) {
  const [plan, setPlan] = useState<"cilica" | "team">("cilica");
  const [paying, setPaying] = useState(false);
  const refresh = useRefreshAccount(false);
  const { mutate } = refresh;

  // While paying in the browser, look again now and then and whenever the window comes back
  useEffect(() => {
    if (!paying) return;
    const check = () => mutate();
    const timer = setInterval(check, PLAN_CHECK_MS);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [paying, mutate]);

  const go = () => {
    openInBrowser(plan === "cilica" ? (upgrade ?? CILICA_PLANS_URL) : CILICA_PLANS_URL);
    setPaying(true);
  };

  return (
    <>
      <WalkHead
        count={count}
        title="Choose a plan"
        description="Your account is ready. Pick a plan to turn on sync. You can change it any time."
      />
      <SettingsGroup
        bare
        footer="You pay on cilica.si. Cancel any time; your notes stay on this device."
      >
        <PlanOptions label="Plan">
          <PlanOption
            name="Cilica"
            tag="For one person"
            price={CILICA_PLAN.price}
            per={CILICA_PLAN.per}
            description="Everything you write and record, on every device."
            items={CILICA_PLAN.includes}
            checked={plan === "cilica"}
            onSelect={() => setPlan("cilica")}
          />
          <PlanOption
            name="Team"
            tag="For organisations"
            price="Per person"
            description="One bill, and an admin who adds and removes people."
            lead="Everything in Cilica, plus"
            items={TEAM_INCLUDES}
            checked={plan === "team"}
            onSelect={() => setPlan("team")}
          />
        </PlanOptions>
      </SettingsGroup>
      <WalkActions
        note={
          paying ? (
            <ConnectWaiting working={false}>
              Finish in your browser. This page moves on once it's done.
            </ConnectWaiting>
          ) : undefined
        }
      >
        <Button variant="ghost" onClick={onLater}>
          Choose later
        </Button>
        {paying ? (
          <Button icon={RotateCw} loading={refresh.isPending} onClick={() => mutate()}>
            Check again
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={ExternalLink}
            aria-label={`${plan === "cilica" ? "Continue to payment" : "Talk to us"} (opens in your browser)`}
            onClick={go}
          >
            {plan === "cilica" ? "Continue to payment" : "Talk to us"}
          </Button>
        )}
      </WalkActions>
    </>
  );
}

// ───────── Keys ─────────

function KeysStep({
  count,
  status,
  flow,
  server,
}: {
  count: string;
  status: EncryptionStatus | undefined;
  flow: Flow;
  server: string;
}) {
  const copy = keysStepCopy(status, THIS_DEVICE, server);
  const locked =
    status?.type === "needs_unlock" ||
    status?.type === "awaiting_approval" ||
    status?.type === "awaiting_passkey";
  return (
    <>
      <WalkHead count={count} title={copy.title} description={copy.description} />
      {locked ? (
        <SettingsGroup footer={UNLOCK_FOOTER}>
          <UnlockRows status={status} flow={flow} />
        </SettingsGroup>
      ) : status?.type === "needs_set_up" ? (
        <SettingsGroup>
          <SettingsRow
            label="Making your keys"
            description={`Cilica keeps them on ${THIS_DEVICE}. The server gets only a locked copy it can't open.`}
            control={
              flow.setUp.isError ? (
                <Button size="sm" icon={RotateCw} onClick={() => flow.setUp.mutate()}>
                  Try again
                </Button>
              ) : (
                <Spinner />
              )
            }
          >
            {flow.setUp.isError && (
              <EncryptionProblem>{toAppError(flow.setUp.error).message}</EncryptionProblem>
            )}
          </SettingsRow>
        </SettingsGroup>
      ) : status?.type === "started_over" ? (
        <WalkActions
          note={
            flow.startFresh.isError ? (
              <EncryptionProblem>{toAppError(flow.startFresh.error).message}</EncryptionProblem>
            ) : undefined
          }
        >
          <Button
            variant="primary"
            loading={flow.startFresh.isPending}
            onClick={() => flow.startFresh.mutate()}
          >
            Continue
          </Button>
        </WalkActions>
      ) : status?.type === "keys_changed" || status?.type === "unavailable" ? null : (
        <ConnectWaiting>Checking your account…</ConnectWaiting>
      )}
    </>
  );
}

type LockedStatus = Extract<
  EncryptionStatus,
  { type: "needs_unlock" | "awaiting_approval" | "awaiting_passkey" }
>;
type Way = "passkey" | "device" | "key";

/** The ways into a locked account as rows; picking one opens what it needs under it. */
function UnlockRows({ status, flow }: { status: LockedStatus; flow: Flow }) {
  const hasPasskey = status.type !== "needs_unlock" || status.has_passkey;
  const hasKey = status.type !== "needs_unlock" || status.has_recovery_key;
  const [picked, setPicked] = useState<Way>(hasPasskey ? "passkey" : "device");
  // A wait that's under way shows under its own row
  const way: Way =
    status.type === "awaiting_approval"
      ? "device"
      : status.type === "awaiting_passkey"
        ? "passkey"
        : picked;
  const pick = (next: Way) => {
    if (status.type !== "needs_unlock" && next !== way) flow.cancelApproval.mutate();
    setPicked(next);
  };
  const failed = [flow.unlockWithPasskey, flow.requestApproval]
    .map((mutation) => (mutation.isError ? toAppError(mutation.error) : null))
    .find((error) => error && error.code !== "cancelled");

  return (
    <>
      <ChoiceRows label="Ways to unlock">
        {hasPasskey && (
          <ChoiceRow
            label="Use your passkey"
            tag="Quickest"
            description="Your browser opens. Touch your passkey there and you're in."
            checked={way === "passkey"}
            onSelect={() => pick("passkey")}
          >
            {status.type === "awaiting_passkey" ? (
              <>
                <ConnectWaiting working={false}>
                  Waiting for you to touch your passkey.
                </ConnectWaiting>
                <span className="nt-signin-actions">
                  <Button
                    size="sm"
                    icon={ExternalLink}
                    loading={flow.openPasskeyPage.isPending}
                    onClick={() => flow.openPasskeyPage.mutate()}
                  >
                    Open the page again
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => flow.cancelApproval.mutate()}>
                    Cancel
                  </Button>
                </span>
              </>
            ) : (
              <Button
                size="sm"
                variant="primary"
                loading={flow.unlockWithPasskey.isPending}
                onClick={() => flow.unlockWithPasskey.mutate()}
              >
                Use passkey
              </Button>
            )}
          </ChoiceRow>
        )}
        <ChoiceRow
          label="Approve from another device"
          tag={hasPasskey ? undefined : "Quickest"}
          description="Open Cilica on a computer where your notes already open, check a code and choose Allow."
          checked={way === "device"}
          onSelect={() => pick("device")}
        >
          {status.type === "awaiting_approval" ? (
            <>
              <p>
                On your other device, check that Cilica shows this code, then allow {THIS_DEVICE}.
              </p>
              <output
                className="nt-signin-code"
                aria-label={`Code ${status.pairing_code.split("").join(" ")}`}
              >
                {status.pairing_code}
              </output>
              <span className="nt-signin-actions">
                <ConnectWaiting working={false}>Waiting for your other device.</ConnectWaiting>
                <Button size="sm" variant="ghost" onClick={() => flow.cancelApproval.mutate()}>
                  Cancel
                </Button>
              </span>
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              loading={flow.requestApproval.isPending}
              onClick={() => flow.requestApproval.mutate()}
            >
              Ask another device
            </Button>
          )}
        </ChoiceRow>
        {hasKey && (
          <ChoiceRow
            label="Use your recovery key"
            description="The key you saved when you turned on encryption."
            checked={way === "key"}
            onSelect={() => pick("key")}
          >
            <EnterRecoveryKey
              flow={flow}
              size="sm"
              label="Hyphens and capitals don't matter."
              backLabel="Cancel"
              onBack={() => setPicked(hasPasskey ? "passkey" : "device")}
            />
          </ChoiceRow>
        )}
      </ChoiceRows>
      {(status.type === "needs_unlock" && status.problem) || failed ? (
        <div className="nt-settings-row">
          {status.type === "needs_unlock" && status.problem && (
            <EncryptionProblem>{status.problem}</EncryptionProblem>
          )}
          {failed && <EncryptionProblem>{failed.message}</EncryptionProblem>}
          <StartOverLink />
        </div>
      ) : null}
    </>
  );
}

// ───────── Recovery key ─────────

function RecoveryStep({
  count,
  status,
  flow,
}: {
  count: string;
  status: EncryptionStatus | undefined;
  flow: Flow;
}) {
  return (
    <>
      <WalkHead
        count={count}
        title="Save your recovery key"
        description="If you lose every device, this key is the only way back into your notes. Nobody can reset it for you, so keep it in a password manager or on paper."
      />
      {status && <EncryptionFlow status={status} flow={flow} />}
    </>
  );
}

// ───────── First sync ─────────

function SyncStep({
  count,
  server,
  onDone,
}: {
  count: string;
  server: string;
  onDone: () => void;
}) {
  const { data: status } = useSyncStatus();
  const { data: overview } = useSyncOverview();
  const backUp = useBackUpRecordings();
  const done = status?.type === "synced";
  const items = status?.type === "syncing" ? (status.done ?? null) : null;

  return (
    <>
      <WalkHead
        count={count}
        title={
          done ? (
            <span className="nt-walk-done">
              <Icon icon={Check} />
              You're set up
            </span>
          ) : (
            "Sending your notes"
          )
        }
        description={
          done
            ? `Your notes are on ${server} and ${THIS_DEVICE}. Sign in on another device to find them there.`
            : `Each note is locked before it leaves ${THIS_DEVICE}. You can leave this page; sync carries on in the background.`
        }
      />
      <SettingsGroup>
        <div className="nt-settings-row">
          {status?.type === "problem" || status?.type === "offline" ? (
            <EncryptionProblem>
              {status.type === "problem"
                ? status.message
                : "The server can't be reached. Changes are kept here and sync when it can."}
            </EncryptionProblem>
          ) : (
            <>
              <WalkCount
                value={items !== null ? <RollingNumber value={items} /> : done ? "All" : "…"}
                unit={done ? "your notes are synced" : items !== null ? "items so far" : "starting"}
              />
              <Progress
                value={done ? 1 : null}
                label={done ? "Synced" : "Syncing"}
                className="nt-walk-progress"
              />
            </>
          )}
        </div>
        {can.record && overview && (
          <SettingsRow
            id="setup-back-up-recordings"
            label="Back up recordings"
            description="Meeting audio is large and counts toward your storage. Turn off to keep it on this device only."
            control={
              <Switch
                aria-labelledby="setup-back-up-recordings"
                checked={overview.back_up_recordings}
                disabled={backUp.isPending}
                onCheckedChange={(on) => backUp.mutate(on)}
              />
            }
          />
        )}
      </SettingsGroup>
      <WalkActions note={done ? undefined : "It carries on if you leave."}>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </WalkActions>
    </>
  );
}
