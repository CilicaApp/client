/**
 * Settings › Account and sync. Not signed in: where the notes are now, what a server adds, and
 * where to sync (Cilica Cloud, or a server someone runs), each drawn, with Sign in. Signing in
 * starts a walkthrough (SetupWalkthrough) down to the first sync, and a signed-in device that
 * still has setup to do (locked, keys to make, a recovery key to save) opens on it. Once set up,
 * the page says so in a banner the first time. Signed in and set up: a few groups of plain rows
 * like General: the account and its server, Sync, the ways to unlock, the account's devices and
 * the plan with what it includes.
 */
import {
  Check,
  CircleAlert,
  CloudOff,
  ExternalLink,
  Server,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { can, isWeb } from "@/app/platform";
import { colorIndexFor } from "@/features/collab/colors";
import { useNotes } from "@/features/notes/hooks";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { OFFERS_FOOTER, ServiceOfferRows } from "@/features/services/ServiceOffers";
import { SignOutDialog } from "@/features/web/SignOutDialog";
import type { AccountStatus, EncryptionStatus, Entitlements, OperatorLinks } from "@/ipc/types";
import { plural } from "@/lib/format";
import { toast } from "@/lib/toast";
import {
  AddressPill,
  ArtCard,
  Avatar,
  Banner,
  Button,
  Chip,
  Collapse,
  ConfirmDialog,
  GainGrid,
  type LookupCheckState,
  LookupChecks,
  PixelArt,
  PlaceChoice,
  PlaceChoices,
  PlacePanel,
  ServerAddressField,
  ServerMark,
  SettingsActions,
  SettingsFacts,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SkeletonText,
  WalkSteps,
} from "@/ui";
import { CILICA_PLAN, serverFeatures } from "./cloudPlans";
import {
  Devices,
  EncryptionRow,
  KeyBackupNotice,
  UNLOCK_FOOTER,
  UnlockGroup,
} from "./EncryptionSettings";
import {
  CILICA_CLOUD_URL,
  CILICA_SELF_HOST_URL,
  openInBrowser,
  useAccountStatus,
  useRefreshAccount,
  useServerSignIn,
  useSignOut,
} from "./hooks";
import { operatorLinks, planLines, planState, seatsLine } from "./plan";
import { SetupWalkthrough } from "./SetupWalkthrough";
import { SYNC_FOOTER, SyncRows } from "./SyncSettings";
import { keysPath, needsSetup, newWalk, type Walk } from "./setup";
import { shownServer } from "./signIn";
import { connectedLine } from "./sync";
import { type EncryptionFlow, useEncryptionFlow, useEncryptionStatus } from "./useEncryption";
import { useSyncStatus } from "./useSync";

const TITLE = "Account and sync";

export function AccountPage() {
  const { data: status } = useAccountStatus();
  const signedIn = status?.type === "signed_in" ? status : null;
  // Owned here so they carry over as the page moves between the sign-in, the walkthrough and
  // the signed-in groups: a sign-in in progress, and a recovery key on screen
  const signIn = useServerSignIn();
  const flow = useEncryptionFlow();
  const { data: encryption } = useEncryptionStatus(Boolean(signedIn));
  const [walk, setWalk] = useState<Walk | null>(null);
  // The own server last looked up, so coming back from its sign-in keeps the address typed
  const [lastOwn, setLastOwn] = useState<string | null>(null);
  // Setup just finished here: the signed-in page says so once, until dismissed
  const [banner, setBanner] = useState<"shown" | "dismissed" | null>(null);

  // A signed-in device with setup still to do opens on the walkthrough by itself
  const shown: Walk | null =
    walk ??
    (signedIn && needsSetup(encryption, Boolean(flow.recoveryKey))
      ? newWalk(
          signedIn.connection.url === CILICA_CLOUD_URL ? "cloud" : "own",
          signedIn.connection.url,
        )
      : null);
  // What the status says about the account's keys, once it says
  const keys = shown ? (shown.keys ?? keysPath(encryption, Boolean(flow.recoveryKey))) : null;
  const active = shown && keys !== shown.keys ? { ...shown, keys } : shown;
  // Keep what was learned, so a step that folded away stays folded once the account is unlocked
  useEffect(() => {
    if (active && (walk === null || active.keys !== walk.keys)) setWalk(active);
  }, [active, walk]);

  if (!status) {
    return (
      <SettingsPage title={TITLE}>
        <SkeletonText lines={4} />
      </SettingsPage>
    );
  }
  // The page slides between where to sync, the walkthrough and the signed-in groups
  const view = active ? "walk" : signedIn ? "signed-in" : "start";
  return (
    <WalkSteps step={view} direction={view === "start" ? -1 : 1}>
      {active ? (
        <SetupWalkthrough
          account={status}
          walk={active}
          onWalk={setWalk}
          signIn={signIn}
          encryption={encryption}
          flow={flow}
          onLeave={() => {
            setWalk(null);
            // Back to choosing a server: start from its address, not the server it found
            if (!signedIn) signIn.reset();
          }}
          onFinish={() => {
            setWalk(null);
            setBanner("shown");
          }}
        />
      ) : signedIn ? (
        <SignedIn
          status={signedIn}
          encryption={encryption}
          flow={flow}
          banner={banner}
          onDismissBanner={() => setBanner("dismissed")}
        />
      ) : (
        <NotSignedIn
          signIn={signIn}
          lastOwn={lastOwn}
          onStart={(where, url) => {
            if (where === "own") setLastOwn(url);
            setWalk(newWalk(where, url));
            signIn.begin(url);
          }}
        />
      )}
    </WalkSteps>
  );
}

// ───────── Signed in ─────────

type SignedInStatus = Extract<AccountStatus, { type: "signed_in" }>;

function SignedIn({
  status,
  encryption,
  flow,
  banner,
  onDismissBanner,
}: {
  status: SignedInStatus;
  encryption: EncryptionStatus | undefined;
  flow: EncryptionFlow;
  /** Setup just finished: say so at the top, folding away once dismissed. */
  banner: "shown" | "dismissed" | null;
  onDismissBanner: () => void;
}) {
  const refresh = useRefreshAccount(true);
  const signOut = useSignOut();
  const [confirm, setConfirm] = useState<"sign_out" | "change" | null>(null);
  const { connection, details, problem } = status;
  const name = connection.server_name;
  const unlocked = encryption?.type === "ready" ? encryption : null;

  const leave = () =>
    signOut.mutate(undefined, { onSuccess: () => toast.success(`Signed out of ${name}`) });

  return (
    <SettingsPage
      title={TITLE}
      description={
        isWeb
          ? `Signed in to ${name}. Your notes are encrypted before they leave ${THIS_DEVICE}.`
          : `Signed in to ${name}. Your notes stay on ${THIS_DEVICE}.`
      }
    >
      {banner && (
        <Collapse open={banner === "shown"} className="nt-banner-fold">
          <ConnectedBanner name={name} url={connection.url} onDismiss={onDismissBanner} />
        </Collapse>
      )}

      {problem && (
        <SettingsGroup>
          <SettingsRow
            label={
              <Chip tone="warning" icon={WifiOff}>
                Not reachable
              </Chip>
            }
            description={`${problem} Showing what Cilica knew last.`}
            control={
              <Button size="sm" loading={refresh.isPending} onClick={() => refresh.mutate()}>
                Try again
              </Button>
            }
          />
        </SettingsGroup>
      )}

      <SettingsGroup>
        <SettingsRow
          lead={
            <Avatar
              name={details?.account.name || connection.account_email}
              color={colorIndexFor(connection.account_id)}
              size="lg"
            />
          }
          label={details?.account.name || connection.account_email}
          description={
            details && !details.account.email_verified
              ? `${connection.account_email}. Confirm this address from the email ${name} sent you.`
              : details?.account.name
                ? connection.account_email
                : undefined
          }
          control={
            <Button size="sm" loading={signOut.isPending} onClick={() => setConfirm("sign_out")}>
              {isWeb ? "Sign out and remove this browser" : "Sign out"}
            </Button>
          }
        />
        <SettingsRow
          lead={<ServerMark icon={Server} size="sm" />}
          label={name}
          description={
            <>
              <span className="t-mono">{host(connection.url)}</span>
              {details && <> · version {details.server.version}</>}
            </>
          }
          control={
            // The web editor belongs to the server that serves it
            isWeb ? undefined : (
              <Button size="sm" variant="ghost" onClick={() => setConfirm("change")}>
                Change server
              </Button>
            )
          }
        />
      </SettingsGroup>

      {encryption && (
        <SettingsGroup title="Sync" footer={unlocked ? SYNC_FOOTER : UNLOCK_FOOTER}>
          {unlocked && <SyncRows />}
          <EncryptionRow status={encryption} flow={flow} />
        </SettingsGroup>
      )}
      {unlocked && !flow.recoveryKey && <KeyBackupNotice flow={flow} />}

      {unlocked && <UnlockGroup flow={flow} status={unlocked} />}
      {unlocked && <Devices />}

      {details ? (
        <PlanGroup
          entitlements={details.entitlements}
          server={details.server.name}
          links={details.server.links}
          offers={Boolean(unlocked) && can.assistant}
        />
      ) : (
        !problem && (
          <SettingsGroup title="Plan">
            <SettingsRow label="Checking your plan…" description={<SkeletonText lines={1} />} />
          </SettingsGroup>
        )
      )}

      {isWeb && unlocked ? (
        // In a browser, signing out deletes its keys, so it warns when they're the only copy
        <SignOutDialog
          open={confirm === "sign_out"}
          onOpenChange={(open) => !open && setConfirm(null)}
          onSignOut={leave}
        />
      ) : (
        <ConfirmDialog
          open={confirm === "sign_out"}
          onOpenChange={(open) => !open && setConfirm(null)}
          title={`Sign out of ${name}?`}
          body={
            isWeb
              ? "This browser is removed from your account. To use Cilica here again, sign in and unlock it."
              : `Your notes stay on ${THIS_DEVICE}, and so do its encryption keys, so signing in again to the same account unlocks it without your recovery key. To take ${THIS_DEVICE} off the account, remove it from one of your other devices.`
          }
          confirmLabel="Sign out"
          onConfirm={leave}
        />
      )}
      <ConfirmDialog
        open={confirm === "change"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Change server?"
        body={`Cilica signs you out of ${name} first. Your notes stay on ${THIS_DEVICE}, and when you sign in to the new server, every note on ${THIS_DEVICE} syncs to your account there.`}
        confirmLabel="Sign out and change"
        onConfirm={leave}
      />
    </SettingsPage>
  );
}

/** "cloud.cilica.si" from "https://cloud.cilica.si". */
const host = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/** How many notes there are on this device, once the list has loaded. */
function useNoteCount(): number | null {
  const { data: notes } = useNotes();
  return notes ? notes.filter((note) => !note.deleted_at).length : null;
}

/** Setup just finished: connected to the server, and where the notes are now. */
function ConnectedBanner({
  name,
  url,
  onDismiss,
}: {
  name: string;
  url: string;
  onDismiss: () => void;
}) {
  const { data: sync } = useSyncStatus();
  const notes = useNoteCount();
  return (
    <Banner tone="success" art="laptopCheck" title={`Connected to ${name}`} onDismiss={onDismiss}>
      {connectedLine(sync, notes, host(url), THIS_DEVICE)}
    </Banner>
  );
}

/**
 * The plan in one group: its name and state in plain words with what it includes and the limits
 * underneath, the services it offers as choices, and the operator's links (billing, support).
 */
function PlanGroup({
  entitlements,
  server,
  links,
  offers,
}: {
  entitlements: Entitlements;
  server: string;
  links: OperatorLinks;
  /** Show the plan's services as choices (needs this computer unlocked and the assistant). */
  offers: boolean;
}) {
  const state = planState(entitlements);
  const lines = planLines(entitlements);
  const shownLinks = operatorLinks(links);
  const addons = entitlements.addons.map((a) => a.name).join(", ");
  const footer = [seatsLine(entitlements), offers ? OFFERS_FOOTER : null].filter(Boolean).join(" ");
  return (
    <SettingsGroup title="Plan" footer={footer || undefined}>
      <SettingsRow
        label={entitlements.plan.name}
        description={
          [addons && `With ${addons}.`, state.explanation].filter(Boolean).join(" ") ||
          (lines.length === 0
            ? "This plan doesn't include anything from the server yet."
            : undefined)
        }
        control={
          <Chip
            tone={state.tone}
            icon={
              state.tone === "success"
                ? Check
                : state.tone === "warning"
                  ? TriangleAlert
                  : CircleAlert
            }
          >
            {state.label}
          </Chip>
        }
      >
        {lines.length > 0 && (
          <SettingsFacts items={lines.map((line) => ({ label: line.label, value: line.limit }))} />
        )}
      </SettingsRow>
      {offers && <ServiceOfferRows />}
      {shownLinks.length > 0 && (
        <SettingsRow label={`From ${server}`} description="Each opens in your browser.">
          <SettingsActions>
            {shownLinks.map((link) => (
              <Button
                key={link.label}
                size="sm"
                icon={ExternalLink}
                aria-label={`${link.label} (opens in your browser)`}
                onClick={() => openInBrowser(link.url)}
              >
                {link.label}
              </Button>
            ))}
          </SettingsActions>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

// ───────── Not signed in ─────────

type Where = "cloud" | "own";

/**
 * Before setup: where the notes are now, what a server adds, and where to sync, each place drawn.
 * Cilica Cloud signs in straight away (plans come once the account exists); your own server is
 * looked up by its address first.
 */
function NotSignedIn({
  signIn,
  lastOwn,
  onStart,
}: {
  signIn: ReturnType<typeof useServerSignIn>;
  /** The own server last signed in to from here, to start from again. */
  lastOwn: string | null;
  onStart: (where: Where, url: string) => void;
}) {
  const [where, setWhere] = useState<Where>(() =>
    shownServer(signIn.state) || lastOwn ? "own" : "cloud",
  );
  const notes = useNoteCount();
  return (
    <SettingsPage
      title={TITLE}
      description={`You're using Cilica free on ${THIS_DEVICE}, with nothing sent anywhere. Connect a server to keep an encrypted copy and pick up where you left off on any device.`}
    >
      <SettingsGroup bare>
        <ArtCard
          art={<PixelArt name="laptop" size="card" />}
          title={`Your notes are on ${THIS_DEVICE} only`}
          description={`${notes !== null ? `${plural(notes, "note")}. ` : ""}No account, and nothing leaves ${THIS_DEVICE}.`}
          trailing={<Chip icon={CloudOff}>Not syncing</Chip>}
        />
      </SettingsGroup>
      <SettingsGroup bare title="What a server adds">
        <GainGrid items={serverFeatures(THIS_DEVICE)} />
      </SettingsGroup>
      <SettingsGroup bare title="Where should your notes sync?">
        <PlaceChoices label="Where to sync">
          <PlaceChoice
            title="Cilica Cloud"
            description="Hosted for you. Nothing to set up."
            meta={`From ${CILICA_PLAN.price} ${CILICA_PLAN.per}`}
            art="cloud"
            checked={where === "cloud"}
            onSelect={() => setWhere("cloud")}
          />
          <PlaceChoice
            title="Your own server"
            description="Run Cilica Server on a machine you or your team control."
            meta="Free for up to 10 people"
            art="server"
            checked={where === "own"}
            onSelect={() => setWhere("own")}
          />
        </PlaceChoices>
        <WalkSteps step={where} direction={where === "own" ? 1 : -1}>
          {where === "cloud" ? (
            <PlacePanel footer={`Nothing changes on ${THIS_DEVICE} until you're signed in.`}>
              <SettingsRow
                label={
                  <span className="nt-settings-label-chips">
                    Sign in or create an account
                    <AddressPill>{host(CILICA_CLOUD_URL)}</AddressPill>
                  </span>
                }
                description="New here? You choose a plan once your account is made."
                control={
                  <Button variant="primary" onClick={() => onStart("cloud", CILICA_CLOUD_URL)}>
                    Sign in
                  </Button>
                }
              />
            </PlacePanel>
          ) : (
            <OwnServer
              signIn={signIn}
              initialUrl={lastOwn}
              onSignIn={(url) => onStart("own", url)}
            />
          )}
        </WalkSteps>
      </SettingsGroup>
    </SettingsPage>
  );
}

/** How long each check takes to tick once the server has answered, and the pause before the summary. */
const TICK_MS = 140;

/**
 * A server you or your team runs. Its address, then while it's looked up the checks that makes
 * (reaching it, that it's a Cilica server, what it offers) on one line, ticking by once it
 * answers; then straight on to signing in, where the server found (who it is, what it offers, who
 * can join) is shown above the form.
 */
function OwnServer({
  signIn,
  initialUrl,
  onSignIn,
}: {
  signIn: ReturnType<typeof useServerSignIn>;
  /** An address to start from, coming back from its sign-in. */
  initialUrl: string | null;
  onSignIn: (url: string) => void;
}) {
  const { state } = signIn;
  const addressId = useId();
  const [address, setAddress] = useState(() => (initialUrl ? host(initialUrl) : ""));
  const server = shownServer(state);
  const checking = state.phase === "checking";
  const failed = state.phase === "failed" ? state.message : null;
  const reduced = useReducedMotion() ?? false;

  // Once the server answers, its checks tick in turn, then fold into the summary
  const [ticked, setTicked] = useState(0);
  const url = server?.url ?? null;
  useEffect(() => {
    if (!url) {
      setTicked(0);
      return;
    }
    if (reduced) {
      setTicked(4);
      return;
    }
    const timers = [1, 2, 3, 4].map((n) => setTimeout(() => setTicked(n), n * TICK_MS));
    return () => timers.forEach(clearTimeout);
  }, [url, reduced]);
  const shown = server && ticked >= 4 ? server : null;
  // Once every check has ticked, go straight on to signing in (once per server found)
  const found = state.phase === "found" && shown ? shown.url : null;
  const advance = useRef(onSignIn);
  advance.current = onSignIn;
  useEffect(() => {
    if (found) advance.current(found);
  }, [found]);
  const shownHost = host(server?.url ?? address);
  // Done once ticked; the next one runs, while waiting for the server or as the ticks go by
  const checkState = (n: number): LookupCheckState =>
    ticked >= n
      ? "ok"
      : (checking ? n === 1 : server !== null && n === ticked + 1)
        ? "run"
        : "wait";

  return (
    <PlacePanel
      footer={
        <>
          Free for personal use and organisations of up to 10 people.{" "}
          <button
            type="button"
            className="nt-text-link"
            onClick={() => openInBrowser(CILICA_SELF_HOST_URL)}
          >
            Set up a server
          </button>
        </>
      }
    >
      <SettingsRow
        label={<label htmlFor={addressId}>Server address</label>}
        description="Ask whoever runs it. Its accounts and plans come from that server."
      >
        <ServerAddressField
          id={addressId}
          value={address}
          onChange={(next) => {
            setAddress(next);
            if (state.phase === "failed" || server) signIn.reset();
          }}
          onSubmit={() => void signIn.check(address)}
          busy={checking}
          error={
            failed && !server ? (
              <>
                <strong>That server didn't work.</strong> {failed}
              </>
            ) : null
          }
        />
        <LookupChecks
          open={checking || server !== null}
          checks={[
            {
              label: (
                <>
                  Reaching <span className="t-mono">{shownHost}</span>
                </>
              ),
              state: checkState(1),
            },
            { label: "Checking it's a Cilica server", state: checkState(2) },
            { label: "Reading what it offers", state: checkState(3) },
          ]}
        />
      </SettingsRow>
    </PlacePanel>
  );
}
