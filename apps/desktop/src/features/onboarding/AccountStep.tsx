/**
 * Step 1: how Cilica is used. Just this computer is the default and changes nothing. Sign in to
 * Cilica uses Cilica Cloud; Use my own server looks up an address and shows the server's name and
 * what it offers first. Both sign in here with an email and password (or a passkey, in the
 * browser). On a new device, signing in with the password also unlocks the notes. Once signed
 * in, the same step goes straight on to encryption: set it up on the account's first device, or
 * unlock this one, and save the recovery key. Then the plan's services (Cilica Cloud
 * transcription, Cilica's own models) are offered as choices. Nothing is switched on unasked.
 */
import { Check, CircleAlert, ExternalLink, Globe } from "lucide-react";
import { useId, useState } from "react";
import { EncryptionFlow } from "@/features/account/EncryptionFlow";
import { encryptionSummary } from "@/features/account/encryption";
import {
  CILICA_CLOUD_URL,
  openInBrowser,
  useAccountStatus,
  useServerSignIn,
} from "@/features/account/hooks";
import { PasswordSignIn } from "@/features/account/PasswordSignIn";
import { featureList, signUpLine } from "@/features/account/plan";
import { isBusy, shownServer } from "@/features/account/signIn";
import { useEncryptionFlow, useEncryptionStatus } from "@/features/account/useEncryption";
import { SetupServiceOffers } from "@/features/services/ServiceOffers";
import type { ServerConnection, ServerInfo } from "@/ipc/types";
import {
  BrowserSignInPanel,
  Button,
  Chip,
  Field,
  Icon,
  SetupCard,
  SetupChoice,
  SetupChoices,
  SetupField,
  SetupFieldRow,
  SetupFields,
  SetupNote,
  SetupStep,
} from "@/ui";
import { type StepProps, THIS_DEVICE } from "./shared";

type Mode = "local" | "cloud" | "own";

export function AccountStep({ status, skipped, onNext, onReopen }: StepProps) {
  const { data: account } = useAccountStatus();
  const flow = useServerSignIn();
  const [mode, setMode] = useState<Mode>("local");
  const [address, setAddress] = useState("");
  const addressId = useId();
  const signedIn = account?.type === "signed_in" ? account.connection : null;
  const { state } = flow;
  const server = shownServer(state);
  const target = mode === "cloud" ? CILICA_CLOUD_URL : (server?.url ?? address);

  const choose = (next: Mode) => {
    if (next === mode) return;
    if (state.phase === "waiting") flow.cancel();
    flow.reset();
    setMode(next);
  };

  const summary = signedIn
    ? `Signed in to ${signedIn.server_name} as ${signedIn.account_email}`
    : `Just ${THIS_DEVICE}`;

  // Signed in (here or earlier): go on to encryption, change nothing else
  if (signedIn) {
    return (
      <SignedIn
        connection={signedIn}
        status={status}
        summary={summary}
        onNext={onNext}
        onReopen={onReopen}
      />
    );
  }

  const waiting = state.phase === "waiting" ? state.signIn : null;
  const typing = state.phase === "password" || state.phase === "code";
  const signInButton = (
    <Button variant="primary" onClick={() => flow.begin(target)}>
      Sign in
    </Button>
  );

  return (
    <SetupStep
      id="account"
      status={status}
      title="How do you want to use Cilica?"
      summary={summary}
      skipped={skipped}
      onReopen={onReopen}
      skipLabel="Not now"
      onSkip={
        mode === "local"
          ? undefined
          : () => {
              if (waiting) flow.cancel();
              setMode("local");
              onNext(true);
            }
      }
      description={`Cilica works fully on ${THIS_DEVICE}. A server is optional, and your notes stay here either way.`}
      actions={
        waiting || typing ? null : mode === "local" ? (
          <Button variant="primary" onClick={() => onNext(false)}>
            Continue
          </Button>
        ) : (
          (mode === "cloud" || server) && signInButton
        )
      }
    >
      <SetupChoices label="How you use Cilica" columns={3}>
        <SetupChoice
          title={`Just ${THIS_DEVICE}`}
          description="Nothing is sent anywhere."
          checked={mode === "local"}
          onSelect={() => choose("local")}
        />
        <SetupChoice
          title="Sign in to Cilica"
          description="With your Cilica account."
          checked={mode === "cloud"}
          onSelect={() => choose("cloud")}
        />
        <SetupChoice
          title="Use my own server"
          description="One you or your team runs."
          checked={mode === "own"}
          onSelect={() => choose("own")}
        />
      </SetupChoices>

      {mode === "own" && !waiting && !typing && (
        <SetupFields>
          <SetupField label="Server address" htmlFor={addressId}>
            <SetupFieldRow>
              <Field
                id={addressId}
                icon={Globe}
                value={address}
                placeholder="notes.example.com"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                onChange={(e) => {
                  setAddress(e.target.value);
                  if (state.phase !== "idle") flow.reset();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && address.trim()) {
                    e.preventDefault();
                    void flow.check(address);
                  }
                }}
              />
              <Button
                variant={server ? "secondary" : "primary"}
                disabled={!address.trim()}
                loading={state.phase === "checking"}
                onClick={() => void flow.check(address)}
              >
                Look up
              </Button>
            </SetupFieldRow>
          </SetupField>
          {server && <ServerCard server={server} />}
        </SetupFields>
      )}

      {mode === "cloud" && !waiting && !typing && (
        <SetupNote>
          Sign in with your Cilica account, or create one. Nothing else changes until you choose it.
        </SetupNote>
      )}

      <PasswordSignIn flow={flow} />

      {waiting && (
        <BrowserSignInPanel
          hint={`Finish signing in to ${waiting.server.name} in your browser. Cilica comes back when you're done.`}
          waiting="Waiting for your browser…"
          actions={
            <>
              <Button
                variant="secondary"
                icon={ExternalLink}
                onClick={() => openInBrowser(waiting.url)}
              >
                Open the page again
              </Button>
              <Button variant="ghost" onClick={flow.cancel}>
                Cancel
              </Button>
            </>
          }
        />
      )}

      {state.phase === "failed" && !isBusy(state) && (
        <p className="nt-key-bad" role="alert">
          <Icon icon={CircleAlert} size="sm" />
          {state.message}
        </p>
      )}
    </SetupStep>
  );
}

/** The server found at the address: its name, address, what it offers and who can join. */
function ServerCard({ server }: { server: ServerInfo }) {
  const offers = featureList(server.features);
  return (
    <SetupCard
      title={server.name}
      description={
        <>
          {server.url}
          <br />
          {offers ? `Offers ${offers}.` : "Offers accounts only for now."}{" "}
          {signUpLine(server.sign_up)}
        </>
      }
    />
  );
}

/** Signed in: the account, then encryption on this computer, then Continue. */
function SignedIn({
  connection,
  status,
  summary,
  onNext,
  onReopen,
}: Pick<StepProps, "status" | "onNext" | "onReopen"> & {
  connection: ServerConnection;
  summary: string;
}) {
  const { data: encryption } = useEncryptionStatus();
  const flow = useEncryptionFlow();
  const keys = encryption ? encryptionSummary(encryption, THIS_DEVICE) : null;
  // Keys being made aren't skippable: the recovery key comes right after
  const making = encryption?.type === "needs_set_up";
  const pending = encryption?.type === "needs_unlock" || encryption?.type === "started_over";

  return (
    <SetupStep
      id="account"
      status={status}
      title="How do you want to use Cilica?"
      summary={summary}
      onReopen={onReopen}
      description="Your notes are encrypted on your devices before they reach the server. Nothing else changes until you choose it."
      actions={
        // A recovery key on screen has to be saved first
        flow.recoveryKey || making ? null : (
          <Button variant={pending ? "secondary" : "primary"} onClick={() => onNext(false)}>
            {pending ? "Not now" : "Continue"}
          </Button>
        )
      }
    >
      <SetupCard
        title={connection.server_name}
        badge={
          <Chip tone="success" icon={Check}>
            Signed in
          </Chip>
        }
        description={`${connection.account_email} · ${connection.url}`}
      />
      {encryption && keys && (
        <SetupCard
          title="End-to-end encryption"
          badge={<Chip tone={keys.tone}>{keys.label}</Chip>}
          description={keys.description}
        />
      )}
      {encryption && <EncryptionFlow status={encryption} flow={flow} />}
      {encryption?.type === "ready" && !flow.recoveryKey && (
        <SetupServiceOffers device={THIS_DEVICE} />
      )}
      <SetupNote>
        {pending
          ? "You can do this later in Settings › Account and sync."
          : "Manage your account, devices and recovery key in Settings › Account and sync."}
      </SetupNote>
    </SetupStep>
  );
}
