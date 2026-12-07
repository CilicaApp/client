/**
 * Signing in to a server in the app: email and password, then a two-factor code when the account
 * uses one. Signing in on a new device is all it takes: when the account allows it, the password
 * also unlocks its notes here. A passkey, forgetting the password and making an account go to the
 * server's own pages in the browser. Shared by the setup walkthrough and the first-run step.
 * One unframed form of 40px controls: the fields, Sign in across the width, a passkey under an
 * "or" rule, and how to get an account.
 */
import { Fingerprint, LockKeyhole, Mail, ShieldCheck } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { ServerInfo } from "@/ipc/types";
import {
  Button,
  ConnectProblem,
  Field,
  SetupField,
  SetupFields,
  SignInForm,
  SignInLink,
} from "@/ui";
import { openInBrowser, type useServerSignIn } from "./hooks";
import { signUpLine } from "./plan";
import { type SignInState, serverPage } from "./signIn";

type Flow = ReturnType<typeof useServerSignIn>;
type PasswordState = Extract<SignInState, { phase: "password" }>;
type CodeState = Extract<SignInState, { phase: "code" }>;

/** The form for the sign-in on screen, or nothing when it is past (or before) the form. */
export function PasswordSignIn({ flow }: { flow: Flow }) {
  const { state } = flow;
  if (state.phase === "password") return <PasswordForm state={state} flow={flow} />;
  if (state.phase === "code") return <CodeForm state={state} flow={flow} />;
  return null;
}

/** Email and password, with the ways around them. */
function PasswordForm({ state, flow }: { state: PasswordState; flow: Flow }) {
  const emailId = useId();
  const passwordId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { url, server, busy, problem } = state;
  const ready = email.trim() !== "" && password !== "";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !busy) void flow.signInWithPassword(url, email, password);
  };

  return (
    <SignInForm
      label="Sign in"
      onSubmit={submit}
      problem={problem && <ConnectProblem title="Sign-in didn't work.">{problem}</ConnectProblem>}
      submit={
        <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!ready}>
          Sign in
        </Button>
      }
      alternative={
        (server?.sign_in.passkey ?? true) && (
          <Button
            type="button"
            variant="secondary"
            size="lg"
            icon={Fingerprint}
            disabled={busy}
            onClick={() => void flow.start(url)}
          >
            Use a passkey
          </Button>
        )
      }
      footer={
        canSignUp(server) ? (
          <>
            No account?
            <SignInLink onClick={() => openInBrowser(serverPage.signUp(url))}>
              Create one
            </SignInLink>
          </>
        ) : (
          server && signUpLine(server.sign_up)
        )
      }
    >
      <SetupFields>
        <SetupField label="Email" htmlFor={emailId}>
          <Field
            id={emailId}
            size="lg"
            icon={Mail}
            type="email"
            autoComplete="username"
            value={email}
            disabled={busy}
            autoFocus
            onChange={(e) => setEmail(e.target.value)}
          />
        </SetupField>
        <SetupField
          label="Password"
          htmlFor={passwordId}
          aside={
            <SignInLink onClick={() => openInBrowser(serverPage.forgotPassword(url))}>
              Forgot password?
            </SignInLink>
          }
        >
          <Field
            id={passwordId}
            size="lg"
            icon={LockKeyhole}
            type="password"
            autoComplete="current-password"
            value={password}
            disabled={busy}
            onChange={(e) => setPassword(e.target.value)}
          />
        </SetupField>
      </SetupFields>
    </SignInForm>
  );
}

/** The two-factor step: six digits from the authenticator app, or one of the backup codes. */
function CodeForm({ state, flow }: { state: CodeState; flow: Flow }) {
  const codeId = useId();
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const { busy, problem } = state;
  const ready = code.trim() !== "";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !busy) void flow.verifyCode(code, backup);
  };

  return (
    <SignInForm
      label="Two-step verification"
      onSubmit={submit}
      problem={problem && <ConnectProblem title="That didn't work.">{problem}</ConnectProblem>}
      submit={
        <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!ready}>
          Continue
        </Button>
      }
      footer={
        <>
          <SignInLink
            disabled={busy}
            onClick={() => {
              setBackup(!backup);
              setCode("");
            }}
          >
            {backup ? "Use your authenticator app" : "Use a backup code"}
          </SignInLink>
          <span aria-hidden="true">·</span>
          <SignInLink disabled={busy} onClick={flow.cancel}>
            Cancel
          </SignInLink>
        </>
      }
    >
      <SetupFields>
        <SetupField
          label={backup ? "Backup code" : "Code from your authenticator app"}
          htmlFor={codeId}
        >
          <Field
            id={codeId}
            size="lg"
            icon={ShieldCheck}
            inputMode={backup ? "text" : "numeric"}
            autoComplete="one-time-code"
            value={code}
            disabled={busy}
            autoFocus
            onChange={(e) => setCode(e.target.value)}
          />
        </SetupField>
      </SetupFields>
    </SignInForm>
  );
}

/**
 * Whether the server lets people make accounts themselves (when it isn't known, offer it). Not on
 * an invite-only server: an invite arrives by email with its own link.
 */
function canSignUp(server: ServerInfo | null): boolean {
  return server === null || server.sign_up === "open" || server.sign_up === "domains";
}
