/**
 * Settings › Account and sync. Signed in: the server, the account, end-to-end encryption with the
 * account's devices and recovery key, the plan with what it includes and what its state means, the
 * operator's links, Sign out and Change server. Not signed in: just this computer, with the same
 * two ways to sign in as setup.
 */
import { Check, CircleAlert, ExternalLink, Globe, TriangleAlert, WifiOff } from "lucide-react";
import { useId, useState } from "react";
import { can, isWeb } from "@/app/platform";
import { THIS_DEVICE } from "@/features/onboarding/shared";
import { SettingsServiceOffers } from "@/features/services/ServiceOffers";
import { onlyThisDevice, webSignOutCopy } from "@/features/web/signOut";
import type { AccountStatus, Entitlements, ServerInfo } from "@/ipc/types";
import { toast } from "@/lib/toast";
import {
  Button,
  Chip,
  ConfirmDialog,
  Field,
  Icon,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SignInCodePanel,
  SkeletonText,
} from "@/ui";
import { EncryptionSettings } from "./EncryptionSettings";
import {
  CILICA_CLOUD_URL,
  openInBrowser,
  useAccountStatus,
  useRefreshAccount,
  useServerSignIn,
  useSignOut,
} from "./hooks";
import { featureList, operatorLinks, planLines, planState, seatsLine, signUpLine } from "./plan";
import { SyncSettings } from "./SyncSettings";
import { shownServer } from "./signIn";
import { useDevices, useEncryptionStatus } from "./useEncryption";

const TITLE = "Account and sync";

export function AccountPage() {
  const { data: status } = useAccountStatus();
  if (!status) {
    return (
      <SettingsPage title={TITLE}>
        <SkeletonText lines={4} />
      </SettingsPage>
    );
  }
  return status.type === "signed_in" ? <SignedIn status={status} /> : <NotSignedIn />;
}

// ───────── Signed in ─────────

type SignedInStatus = Extract<AccountStatus, { type: "signed_in" }>;

function SignedIn({ status }: { status: SignedInStatus }) {
  const refresh = useRefreshAccount(true);
  const signOut = useSignOut();
  const [confirm, setConfirm] = useState<"sign_out" | "change" | null>(null);
  const { connection, details, problem } = status;
  const name = connection.server_name;
  const links = details ? operatorLinks(details.server.links) : [];
  const unlocked = useEncryptionStatus().data?.type === "ready";
  const { data: devices } = useDevices(isWeb && unlocked);
  const web = isWeb ? webSignOutCopy(name, onlyThisDevice(devices)) : null;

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

      <SettingsGroup title="Server">
        <SettingsRow
          label={name}
          description={connection.url}
          control={
            // The web editor belongs to the server that serves it
            isWeb ? undefined : (
              <Button size="sm" onClick={() => setConfirm("change")}>
                Change server
              </Button>
            )
          }
        />
      </SettingsGroup>

      <SettingsGroup title="Account">
        <SettingsRow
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
              {web?.button ?? "Sign out"}
            </Button>
          }
        />
      </SettingsGroup>

      <EncryptionSettings />
      {unlocked && <SyncSettings />}
      {unlocked && can.assistant && <SettingsServiceOffers />}

      {details ? (
        <PlanGroup entitlements={details.entitlements} />
      ) : (
        !problem && (
          <SettingsGroup title="Plan">
            <SettingsRow label="Checking your plan…" description={<SkeletonText lines={1} />} />
          </SettingsGroup>
        )
      )}

      {details && links.length > 0 && (
        <SettingsGroup title={`From ${details.server.name}`} footer="Opens in your browser.">
          {links.map((link) => (
            <SettingsRow
              key={link.label}
              label={link.label}
              control={
                <Button
                  size="sm"
                  variant="ghost"
                  icon={ExternalLink}
                  aria-label={`${link.label} (opens in your browser)`}
                  onClick={() => openInBrowser(link.url)}
                >
                  Open
                </Button>
              }
            />
          ))}
        </SettingsGroup>
      )}

      <ConfirmDialog
        open={confirm === "sign_out"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={web?.title ?? `Sign out of ${name}?`}
        body={
          web?.body ??
          `Your notes stay on ${THIS_DEVICE}, and so do its encryption keys, so signing in again to the same account unlocks it without your recovery key. To take ${THIS_DEVICE} off the account, remove it from one of your other devices.`
        }
        confirmLabel={web?.confirm ?? "Sign out"}
        destructive={isWeb}
        onConfirm={leave}
      />
      <ConfirmDialog
        open={confirm === "change"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Change server?"
        body={`Cilica signs you out of ${name} first. Your notes stay on ${THIS_DEVICE}. Moving notes from one server to another is an export and an import, which comes in a later version.`}
        confirmLabel="Sign out and change"
        onConfirm={leave}
      />
    </SettingsPage>
  );
}

/** The plan, its state in plain words, and what it includes with its limits. */
function PlanGroup({ entitlements }: { entitlements: Entitlements }) {
  const state = planState(entitlements);
  const lines = planLines(entitlements);
  const addons = entitlements.addons.map((a) => a.name).join(", ");
  return (
    <SettingsGroup title="Plan" footer={seatsLine(entitlements) ?? undefined}>
      <SettingsRow
        label={entitlements.plan.name}
        description={
          [addons && `With ${addons}.`, state.explanation].filter(Boolean).join(" ") || undefined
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
      />
      {lines.length === 0 ? (
        <SettingsRow
          label="Includes"
          description="This plan doesn't include anything from the server yet."
        />
      ) : (
        lines.map((line) => (
          <SettingsRow key={line.feature} label={line.label} control={<Chip>{line.limit}</Chip>} />
        ))
      )}
    </SettingsGroup>
  );
}

// ───────── Not signed in ─────────

function NotSignedIn() {
  const flow = useServerSignIn();
  const { state } = flow;
  const addressId = useId();
  const [address, setAddress] = useState("");
  const [target, setTarget] = useState<"cloud" | "own" | null>(null);
  const server = shownServer(state);
  const waiting = state.phase === "waiting" ? state.code : null;

  const start = (which: "cloud" | "own", url: string) => {
    setTarget(which);
    void flow.start(url);
  };

  return (
    <SettingsPage
      title={TITLE}
      description={`Cilica works fully on ${THIS_DEVICE}. Sign in to a server to use what it offers. Your notes stay here either way.`}
    >
      <SettingsGroup title="How you use Cilica">
        <SettingsRow
          label={`Just ${THIS_DEVICE}`}
          description="Nothing is sent anywhere."
          control={
            <Chip tone="success" icon={Check}>
              In use
            </Chip>
          }
        />
      </SettingsGroup>

      {waiting ? (
        <SignInCodePanel
          code={waiting.user_code}
          hint={`Check that your browser shows this code, then approve signing in to ${waiting.server.name}.`}
          waiting="Waiting for you to approve it in your browser…"
          actions={
            <>
              <Button
                size="sm"
                icon={ExternalLink}
                onClick={() => openInBrowser(waiting.verification_uri_complete)}
              >
                Open the page again
              </Button>
              <Button size="sm" variant="ghost" onClick={flow.cancel}>
                Cancel
              </Button>
            </>
          }
        />
      ) : (
        <SettingsGroup
          title="Sign in"
          footer="You sign in, or create an account, in your browser. Nothing else changes until you choose it."
        >
          <SettingsRow
            label="Sign in to Cilica"
            description="With your Cilica account."
            control={
              <Button
                size="sm"
                variant={server && target === "own" ? "secondary" : "primary"}
                loading={state.phase === "starting" && target === "cloud"}
                onClick={() => start("cloud", CILICA_CLOUD_URL)}
              >
                Sign in
              </Button>
            }
          />
          <SettingsRow
            label="Use my own server"
            htmlFor={addressId}
            description="One you or your team runs. Enter its address."
            control={
              <span className="nt-key-control">
                <Field
                  id={addressId}
                  size="sm"
                  icon={Globe}
                  className="nt-setting-field"
                  value={address}
                  placeholder="notes.example.com"
                  onChange={(e) => {
                    setAddress(e.target.value);
                    if (state.phase !== "idle") flow.reset();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && address.trim()) {
                      e.preventDefault();
                      setTarget("own");
                      void flow.check(address);
                    }
                  }}
                />
                <Button
                  size="sm"
                  disabled={!address.trim()}
                  loading={state.phase === "checking"}
                  onClick={() => {
                    setTarget("own");
                    void flow.check(address);
                  }}
                >
                  Look up
                </Button>
              </span>
            }
          />
          {server && target === "own" && (
            <FoundServer
              server={server}
              starting={state.phase === "starting"}
              onSignIn={() => start("own", server.url)}
            />
          )}
          {state.phase === "failed" && (
            <SettingsRow
              label={
                <span className="nt-key-bad" role="alert">
                  <Icon icon={CircleAlert} size="sm" />
                  {target === "own" && !server ? "That server didn't work" : "Sign-in didn't work"}
                </span>
              }
              description={state.message}
            />
          )}
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}

/** The server found at the address: its name, what it offers and who can join, and Sign in. */
function FoundServer({
  server,
  starting,
  onSignIn,
}: {
  server: ServerInfo;
  starting: boolean;
  onSignIn: () => void;
}) {
  const offers = featureList(server.features);
  return (
    <SettingsRow
      label={server.name}
      description={`${server.url}. ${offers ? `Offers ${offers}.` : "Offers accounts only for now."} ${signUpLine(server.sign_up)}`}
      control={
        <Button size="sm" variant="primary" loading={starting} onClick={onSignIn}>
          Sign in
        </Button>
      }
    />
  );
}
