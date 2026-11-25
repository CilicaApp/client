/**
 * Step 1: how Cilica is used. Just this computer is the default and changes nothing. Sign in to
 * Cilica uses Cilica Cloud; Use my own server looks up an address and shows the server's name and
 * what it offers first. Both sign in through the browser while the code waits here. Signing in
 * only signs in: nothing else is switched on.
 */
import { Check, CircleAlert, ExternalLink, Globe } from "lucide-react";
import { useId, useState } from "react";
import {
  CILICA_CLOUD_URL,
  openInBrowser,
  useAccountStatus,
  useServerSignIn,
} from "@/features/account/hooks";
import { featureList, signUpLine } from "@/features/account/plan";
import { isBusy, shownServer } from "@/features/account/signIn";
import type { ServerInfo } from "@/ipc/types";
import {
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
  SignInCodePanel,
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

  // Signed in (here or earlier): confirm it, change nothing else
  if (signedIn) {
    return (
      <SetupStep
        id="account"
        status={status}
        title="How do you want to use Cilica?"
        summary={summary}
        onReopen={onReopen}
        description="Nothing else changes until you choose it."
        actions={
          <Button variant="primary" onClick={() => onNext(false)}>
            Continue
          </Button>
        }
      >
        <SetupCard
          title={signedIn.server_name}
          badge={
            <Chip tone="success" icon={Check}>
              Signed in
            </Chip>
          }
          description={`${signedIn.account_email} · ${signedIn.url}`}
        />
        <SetupNote>Manage your account in Settings › Account and sync.</SetupNote>
      </SetupStep>
    );
  }

  const waiting = state.phase === "waiting" ? state.code : null;
  const signInButton = (
    <Button
      variant="primary"
      loading={state.phase === "starting"}
      onClick={() => void flow.start(target)}
    >
      Sign in with your browser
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
        waiting ? null : mode === "local" ? (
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

      {mode === "own" && !waiting && (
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

      {mode === "cloud" && !waiting && (
        <SetupNote>
          You sign in, or create an account, in your browser. Nothing else changes until you choose
          it.
        </SetupNote>
      )}

      {waiting && (
        <SignInCodePanel
          code={waiting.user_code}
          hint={`Check that your browser shows this code, then approve signing in to ${waiting.server.name}.`}
          waiting="Waiting for you to approve it in your browser…"
          actions={
            <>
              <Button
                variant="secondary"
                icon={ExternalLink}
                onClick={() => openInBrowser(waiting.verification_uri_complete)}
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
