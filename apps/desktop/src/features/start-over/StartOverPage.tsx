/**
 * The start-over page, `<server>/start-over`: for someone who lost every device, passkey and
 * recovery key. The web editor's unlock page links here, and the desktop app opens it in the
 * browser (`?from=app`). Every moment is a browser page of its kind (ScenePage, `startOverScreen`).
 *
 * The confirm screen reads top to bottom in one line of thought: what this is, what goes and what
 * stays, type the phrase, one button. Before it, the page points to a device or passkey that still
 * works, and asks for a fresh sign-in. The same build as the web editor, with its own root.
 */
import { LogIn, RotateCw } from "lucide-react";
import { useId, useState } from "react";
import { BrowserPageRoot } from "@/app/BrowserPageRoot";
import {
  AssembleLoader,
  Button,
  Field,
  faultDetails,
  SceneDetails,
  SceneMessage,
  ScenePage,
  SceneWait,
} from "@/ui";
import {
  lastSeen,
  matchesPhrase,
  START_OVER_PHRASE,
  type StartOverState,
  startOverScreen,
} from "./startOver";
import { useStartOver } from "./useStartOver";

export function StartOverApp() {
  return (
    <BrowserPageRoot>
      <StartOverPage />
    </BrowserPageRoot>
  );
}

/** What the loader builds while the page checks the account. */
const CHECKING_SHAPES = ["key", "noteFresh"] as const;

/** The one screen the page is on. */
function StartOverPage() {
  const { state, visit, goOn, signInAgain, startOver, back } = useStartOver();
  const screen = startOverScreen(state, visit);

  if (state.type === "loading")
    return (
      <ScenePage kind={screen.kind} title={screen.tab}>
        <SceneWait
          loader={<AssembleLoader shapes={CHECKING_SHAPES} />}
          title={screen.title}
        />
      </ScenePage>
    );

  return (
    <ScenePage kind={screen.kind} title={screen.tab}>
      <SceneMessage
        key={state.type}
        art={screen.art}
        title={screen.title}
        body={bodyFor(state, startOver)}
        actions={actionsFor(state, { goOn, signInAgain, back })}
        details={
          state.type === "problem" ? (
            <SceneDetails rows={faultDetails()} />
          ) : undefined
        }
      >
        {screen.line}
      </SceneMessage>
    </ScenePage>
  );
}

/** What a moment shows between its line and its buttons. */
function bodyFor(
  state: StartOverState,
  startOver: (phrase: string) => Promise<void>,
) {
  if (state.type === "still_unlocks" && state.devices.length > 0)
    return (
      <ul className="nt-start-over-devices">
        {state.devices.map((device) => (
          <li key={`${device.name}-${device.lastSeenAt}`}>
            <span>{device.name}</span>
            <span>{lastSeen(device.lastSeenAt)}</span>
          </li>
        ))}
      </ul>
    );
  if (state.type === "confirm" || state.type === "working")
    return (
      <Confirm
        email={state.email}
        working={state.type === "working"}
        onConfirm={startOver}
      />
    );
  return undefined;
}

/** The way forward from each moment. */
function actionsFor(
  state: StartOverState,
  {
    goOn,
    signInAgain,
    back,
  }: {
    goOn: () => void;
    signInAgain: () => Promise<void>;
    back: (() => void) | null;
  },
) {
  switch (state.type) {
    case "still_unlocks":
      return (
        <div className="nt-start-over-choice">
          {back && (
            <Button variant="primary" size="lg" onClick={back}>
              {state.devices.length > 0
                ? "Approve from that device"
                : "Use your passkey"}
            </Button>
          )}
          <Button variant="ghost" onClick={goOn}>
            {state.devices.length > 0
              ? "I don't have it any more"
              : "My passkey doesn't work"}
          </Button>
        </div>
      );
    case "sign_in_again":
      return (
        <Button
          variant="primary"
          size="lg"
          icon={LogIn}
          onClick={() => void signInAgain()}
        >
          Sign in again
        </Button>
      );
    case "no_keys":
    case "done":
      return back ? (
        <Button variant="primary" size="lg" onClick={back}>
          Open Cilica
        </Button>
      ) : undefined;
    case "problem":
      return (
        <Button
          variant="primary"
          icon={RotateCw}
          onClick={() => location.reload()}
        >
          Try again
        </Button>
      );
    default:
      return undefined;
  }
}

/**
 * The confirm screen's body: one card of what's deleted and what stays, the phrase to type, and
 * one button. Nothing else competes with the decision.
 */
function Confirm({
  email,
  working,
  onConfirm,
}: {
  email: string;
  working: boolean;
  onConfirm: (phrase: string) => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const ready = matchesPhrase(typed);
  const confirm = () => {
    if (ready && !working) void onConfirm(typed);
  };

  return (
    <div className="nt-start-over">
      <div className="nt-start-over-card">
        <section data-tone="danger">
          <h2>Deleted for good</h2>
          <ul>
            <li>Every note, file and space you own</li>
            <li>Your keys, recovery key and devices</li>
            <li>Links you shared, and notes others shared with you</li>
          </ul>
        </section>
        <section data-tone="success">
          <h2>Stays yours</h2>
          <ul>
            <li>Your account, {email}</li>
            <li>Your password, passkeys for signing in, and plan</li>
          </ul>
        </section>
      </div>
      <form
        className="nt-start-over-confirm"
        onSubmit={(event) => {
          event.preventDefault();
          confirm();
        }}
      >
        <label htmlFor={fieldId}>
          Type <b>{START_OVER_PHRASE}</b> to confirm
        </label>
        <Field
          id={fieldId}
          value={typed}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          disabled={working}
          onChange={(event) => setTyped(event.target.value)}
        />
        <Button
          type="submit"
          variant="danger"
          size="lg"
          className="nt-btn-danger-solid"
          disabled={!ready}
          loading={working}
        >
          Delete my notes and start over
        </Button>
      </form>
    </div>
  );
}
