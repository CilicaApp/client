/**
 * Setting up sync, as steps down a rail: sign in, choose a plan (a new Cilica Cloud account), make
 * this device's keys or unlock it, save the recovery key (a new account), then the first sync. The
 * open step shows its heading and what it needs; finished ones fold to a line with a tick. Which
 * step is open comes from the account and encryption status (setup.ts), so leaving and coming back
 * lands on the right one. The page owns the sign-in and encryption flows and passes them in, so
 * nothing is lost as the account signs in. Once the first sync is done it hands back to the page.
 */
import {
  ArrowLeft,
  AudioLines,
  CircleUserRound,
  Clock,
  CreditCard,
  ExternalLink,
  Fingerprint,
  Globe,
  LifeBuoy,
  Link,
  LockKeyhole,
  type LucideIcon,
  RefreshCw,
  RotateCw,
  Server,
  Share2,
  ShieldCheck,
  Sparkles,
  Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { can } from "@/app/platform";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { toAppError } from "@/ipc/client";
import type { AccountStatus, EncryptionStatus, ServerFeature, ServerInfo } from "@/ipc/types";
import {
  AddressPill,
  ArtCard,
  AssembleLoader,
  Banner,
  Button,
  ChoiceRow,
  ChoiceRows,
  ConnectProblem,
  ConnectWaiting,
  DecryptLoader,
  DrawnCheck,
  OfferChips,
  PlanOption,
  PlanOptions,
  Progress,
  RollingNumber,
  ServerHeader,
  SettingsGroup,
  SettingsRow,
  Shimmer,
  Switch,
  WalkActions,
  WalkBar,
  WalkCount,
  WalkHead,
  WalkRail,
  WalkRailStep,
} from "@/ui";
import { CILICA_PLAN, TEAM_INCLUDES } from "./cloudPlans";
import {
  EncryptionFlow,
  EncryptionProblem,
  EnterPassword,
  EnterRecoveryKey,
  SaveRecoveryKey,
} from "./EncryptionFlow";
import {
  CILICA_PLANS_URL,
  openInBrowser,
  useRefreshAccount,
  type useServerSignIn,
  useSignOut,
} from "./hooks";
import { PasswordSignIn } from "./PasswordSignIn";
import { FEATURE_LABELS, SERVER_FEATURES, signUpShort } from "./plan";
import {
  currentStep,
  keysStepCopy,
  lineStates,
  type SetupFacts,
  type SetupStepKey,
  setupLines,
  stepLine,
  type Walk,
} from "./setup";
import { shownServer } from "./signIn";
import { StartOverLink } from "./UnlockChoices";
import { type EncryptionFlow as Flow, useAutoSetUp } from "./useEncryption";
import { useBackUpRecordings, useSyncOverview, useSyncStatus } from "./useSync";

/** Each step's node on the rail, until it's done. */
const STEP_ICONS: Record<SetupStepKey, LucideIcon> = {
  signin: CircleUserRound,
  plan: CreditCard,
  keys: LockKeyhole,
  recovery: LifeBuoy,
  sync: RefreshCw,
};

/** How long the finished rail stays, every step ticked, before the page says it's connected. */
const FINISH_MS = 900;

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
  onFinish,
}: {
  account: AccountStatus;
  walk: Walk;
  onWalk: (walk: Walk) => void;
  signIn: ReturnType<typeof useServerSignIn>;
  encryption: EncryptionStatus | undefined;
  flow: Flow;
  /** Back to the page before setup (not signed in), or out of it signed out. */
  onLeave: () => void;
  /** Set up: on to the signed-in page, which says it's connected. */
  onFinish: () => void;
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
  const lines = setupLines(walk, facts).filter((line) => !line.skip);
  const { states, index, count } = lineStates(lines, step, finished);
  const signOut = useSignOut();

  // Encryption isn't optional: a new account's keys are made as soon as it needs them
  useAutoSetUp(encryption, flow);

  // The plan's line stays once its step has been on screen
  useEffect(() => {
    if (step === "plan" && !walk.planShown) onWalk({ ...walk, planShown: true });
  }, [step, walk, onWalk]);

  // Once the first sync is done, every step ticks, then the page moves on by itself
  const finish = useRef(onFinish);
  finish.current = onFinish;
  useEffect(() => {
    if (!finished) return;
    const timer = setTimeout(() => finish.current(), FINISH_MS);
    return () => clearTimeout(timer);
  }, [finished]);

  const serverName =
    signedIn?.connection.server_name ??
    shownServer(signIn.state)?.name ??
    (walk.where === "cloud" ? "Cilica Cloud" : host(walk.url));
  const words = {
    here: THIS_DEVICE,
    email: signedIn?.connection.account_email ?? null,
    plan: details?.entitlements.plan.name ?? null,
    unlockedWith: flow.recover.isSuccess
      ? "your recovery key"
      : flow.unlockWithPassword.isSuccess
        ? "your password"
        : flow.unlockWithPasskey.isSuccess
          ? "your passkey"
          : null,
  };
  const stepCount = `Step ${index + 1} of ${count}`;

  const body = (key: SetupStepKey) => {
    switch (key) {
      case "signin":
        return <SignInStep count={stepCount} walk={walk} signIn={signIn} onBack={onLeave} />;
      case "plan":
        return (
          <PlanStep
            count={stepCount}
            upgrade={details?.server.links.upgrade ?? null}
            onLater={() => onWalk({ ...walk, planLater: true })}
          />
        );
      case "keys":
        return <KeysStep count={stepCount} status={encryption} flow={flow} server={serverName} />;
      case "recovery":
        return <RecoveryStep count={stepCount} status={encryption} flow={flow} />;
      case "sync":
        return (
          <SyncStep
            count={stepCount}
            url={signedIn?.connection.url ?? walk.url}
            onDone={onFinish}
          />
        );
    }
  };

  return (
    <div className="nt-settings-page">
      <WalkBar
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
        caption={
          <>
            Setting up <span className="t-mono">{host(signedIn?.connection.url ?? walk.url)}</span>
          </>
        }
      />
      <WalkRail label="Setting up sync">
        {lines.map(({ key }) => {
          const state = states[key];
          const line = stepLine(key, state === "done" ? "done" : "later", walk, words);
          return (
            <WalkRailStep
              key={key}
              icon={STEP_ICONS[key]}
              state={state}
              title={line.title}
              hint={line.hint}
            >
              {state === "now" && body(key)}
            </WalkRailStep>
          );
        })}
      </WalkRail>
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
  const restart = () => signIn.begin(url);
  const back = (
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
  );

  // Email and password (and a code) in the app, in one card under the server being signed in to
  if (state.phase === "password" || state.phase === "code") {
    const leave = () => {
      signIn.cancel();
      onBack();
    };
    const server = state.phase === "password" ? state.server : null;
    return (
      <>
        <WalkHead
          count={count}
          title={state.phase === "code" ? "Enter your code" : "Sign in to Cilica"}
          description={
            state.phase === "code"
              ? "Your account uses two-step verification. Enter the code from your authenticator app."
              : "On a new device, your email and password are all it takes to open your notes."
          }
        />
        <div className="nt-walk-body">
          {server && (
            <Banner icon={ShieldCheck}>
              Only connect to a server you trust. It can't read your notes, but it does see who you
              share with.
            </Banner>
          )}
          <SettingsGroup footer="Your password never leaves this device. Nothing from your notes is sent until encryption is set up.">
            {state.phase === "password" && (
              <SignInServer
                url={url}
                name={server?.name ?? (walk.where === "cloud" ? "Cilica Cloud" : host(url))}
                server={server}
                onChange={leave}
              />
            )}
            <div className="nt-settings-row">
              <PasswordSignIn flow={signIn} />
            </div>
          </SettingsGroup>
        </div>
      </>
    );
  }

  // A passkey, in the browser
  return (
    <>
      <WalkHead
        count={count}
        title="Sign in with your browser"
        description={`${host(url)} opens in your browser. Sign in with your passkey there, and this page moves on by itself.`}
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
            <span className="nt-walk-signed-in t-callout">
              <DrawnCheck size="sm" />
              Signed in
            </span>
          ) : (
            <span className="t-callout">Sign-in stopped before it finished.</span>
          )}
        </div>
      </SettingsGroup>
      <WalkActions note={back}>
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

/** Each feature's icon, and a shorter name where its chip needs one. */
const FEATURE_CHIPS: Record<ServerFeature, { icon: LucideIcon; short?: string }> = {
  sync: { icon: RefreshCw, short: "Sync" },
  backup: { icon: LifeBuoy },
  web_editor: { icon: Globe },
  sharing: { icon: Share2 },
  link_sharing: { icon: Link },
  collaboration: { icon: Users },
  transcription: { icon: AudioLines },
  ai: { icon: Sparkles },
  remote_tasks: { icon: Clock },
  passkey_unlock: { icon: Fingerprint },
};

/**
 * The server being signed in to, as the first row of the sign-in card: its name beside a server
 * mark, its address, version and who can join, and Change to pick another. Then, when it was
 * looked up, what it offers as chips, and a chip that opens everything Cilica can do there.
 */
function SignInServer({
  url,
  name,
  server,
  onChange,
}: {
  url: string;
  name: string;
  /** What the lookup found; null for Cilica Cloud, which isn't looked up. */
  server: ServerInfo | null;
  onChange: () => void;
}) {
  return (
    <div className="nt-settings-row">
      <ServerHeader
        icon={Server}
        name={name}
        meta={
          <>
            <span className="t-mono">{host(url)}</span>
            {server && (
              <>
                {" "}
                · version {server.version} · {signUpShort(server.sign_up)}
              </>
            )}
          </>
        }
        action={
          <Button size="sm" variant="ghost" onClick={onChange}>
            Change
          </Button>
        }
      />
      {server && (
        <OfferChips
          items={SERVER_FEATURES.map((feature) => ({
            label: FEATURE_LABELS[feature],
            ...FEATURE_CHIPS[feature],
            on: server.features.includes(feature),
          }))}
        />
      )}
    </div>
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
  const kept = `The keys stay on ${THIS_DEVICE}. The server holds only a locked copy it can't open.`;
  return (
    <>
      <WalkHead count={count} title={copy.title} description={copy.description} />
      {status?.type === "needs_unlock" || status?.type === "awaiting_passkey" ? (
        <SettingsGroup>
          <UnlockRows status={status} flow={flow} />
        </SettingsGroup>
      ) : status?.type === "needs_set_up" ? (
        <ArtCard
          art={<AssembleLoader shapes={["key"]} inline />}
          title={
            flow.setUp.isError ? "Your keys weren't made" : <Shimmer>Making your keys…</Shimmer>
          }
          description={kept}
          live
        >
          {flow.setUp.isError && (
            <>
              <EncryptionProblem>{toAppError(flow.setUp.error).message}</EncryptionProblem>
              <span>
                <Button size="sm" icon={RotateCw} onClick={() => flow.setUp.mutate()}>
                  Try again
                </Button>
              </span>
            </>
          )}
        </ArtCard>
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
        <ArtCard
          art={<DecryptLoader art="note" inline />}
          title={<Shimmer>Checking your account…</Shimmer>}
          description={kept}
          live
        />
      )}
    </>
  );
}

type LockedStatus = Extract<EncryptionStatus, { type: "needs_unlock" | "awaiting_passkey" }>;
type Way = "password" | "passkey" | "key";

/** The ways into a locked account as rows; picking one opens what it needs under it. */
function UnlockRows({ status, flow }: { status: LockedStatus; flow: Flow }) {
  const hasPassword = status.type === "needs_unlock" && status.has_password;
  const hasPasskey = status.type !== "needs_unlock" || status.has_passkey;
  const hasKey = status.type !== "needs_unlock" || status.has_recovery_key;
  const first: Way = hasPassword ? "password" : hasPasskey ? "passkey" : "key";
  const [picked, setPicked] = useState<Way>(first);
  // A wait that's under way shows under its own row
  const way: Way = status.type === "awaiting_passkey" ? "passkey" : picked;
  const pick = (next: Way) => {
    if (status.type === "awaiting_passkey" && next !== way) flow.cancelPasskey.mutate();
    setPicked(next);
  };
  const failed = flow.unlockWithPasskey.isError ? toAppError(flow.unlockWithPasskey.error) : null;

  return (
    <>
      <ChoiceRows label="Ways to unlock">
        {hasPassword && (
          <ChoiceRow
            label="Use your password"
            tag="Quickest"
            description="The password you sign in to your account with."
            checked={way === "password"}
            onSelect={() => pick("password")}
          >
            <EnterPassword flow={flow} size="sm" onBack={() => setPicked(first)} />
          </ChoiceRow>
        )}
        {hasPasskey && (
          <ChoiceRow
            label="Use your passkey"
            tag={hasPassword ? undefined : "Quickest"}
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
                  <Button size="sm" variant="ghost" onClick={() => flow.cancelPasskey.mutate()}>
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
              onBack={() => setPicked(first)}
            />
          </ChoiceRow>
        )}
      </ChoiceRows>
      {(status.type === "needs_unlock" && status.problem) ||
      (failed && failed.code !== "cancelled") ? (
        <div className="nt-settings-row">
          {status.type === "needs_unlock" && status.problem && (
            <EncryptionProblem>{status.problem}</EncryptionProblem>
          )}
          {failed && failed.code !== "cancelled" && (
            <EncryptionProblem>{failed.message}</EncryptionProblem>
          )}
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
      {flow.recoveryKey ? (
        <SaveRecoveryKey code={flow.recoveryKey} flow={flow} size="md" art="keyCheck" />
      ) : (
        status && <EncryptionFlow status={status} flow={flow} />
      )}
    </>
  );
}

// ───────── First sync ─────────

function SyncStep({ count, url, onDone }: { count: string; url: string; onDone: () => void }) {
  const { data: status } = useSyncStatus();
  const { data: overview } = useSyncOverview();
  const backUp = useBackUpRecordings();
  const done = status?.type === "synced";
  const items = status?.type === "syncing" ? (status.done ?? null) : null;

  return (
    <>
      <WalkHead
        count={count}
        title="Syncing your notes"
        description={`Each note is locked on ${THIS_DEVICE} before it's sent. You can leave this page and it carries on.`}
      />
      <div className="nt-walk-body">
        {status?.type === "problem" || status?.type === "offline" ? (
          <SettingsGroup>
            <div className="nt-settings-row">
              <EncryptionProblem>
                {status.type === "problem"
                  ? status.message
                  : "The server can't be reached. Changes are kept here and sync when it can."}
              </EncryptionProblem>
            </div>
          </SettingsGroup>
        ) : (
          <ArtCard
            art={<AssembleLoader shapes={["laptop"]} inline />}
            title={
              <WalkCount
                value={items !== null ? <RollingNumber value={items} /> : done ? "All" : "…"}
                unit={done ? "your notes are synced" : items !== null ? "items so far" : "starting"}
              />
            }
            description={
              <>
                Sending to <span className="t-mono">{host(url)}</span>
              </>
            }
            live
          >
            <Progress value={done ? 1 : null} label={done ? "Synced" : "Syncing"} />
          </ArtCard>
        )}
        {can.record && overview && (
          <SettingsGroup>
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
          </SettingsGroup>
        )}
      </div>
      <WalkActions note={done ? undefined : "It carries on if you leave."}>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </WalkActions>
    </>
  );
}
