/**
 * The passkey page, `<server>/unlock#…`: what the desktop app opens in the browser to unlock a new
 * computer with a passkey, or to add one (docs/sync/crypto.md §11, §18). One illustration, one line
 * and one button for each moment, so it reads at a glance: touch your passkey, then go back to
 * Cilica. Each moment is a browser page of its kind (ScenePage, `passkeyScreen`).
 * The same build as the web editor with its own root; nothing is kept once the page closes.
 */
import { Fingerprint, KeyRound, LogIn, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { BrowserPageRoot } from "@/app/BrowserPageRoot";
import {
  AssembleLoader,
  Button,
  faultDetails,
  SceneDetails,
  SceneMessage,
  ScenePage,
  SceneWait,
} from "@/ui";
import { passkeyScreen } from "./passkeyScreen";
import { type PasskeyPageState, usePasskeyPage } from "./usePasskeyPage";

export function PasskeyPageApp() {
  return (
    <BrowserPageRoot>
      <PasskeyPage />
    </BrowserPageRoot>
  );
}

/** What the loader builds while the page gets ready: a touch, then a key. */
const READY_SHAPES = ["touch", "key"] as const;

/** The one screen the page is on. */
function PasskeyPage() {
  const { state, go, signInAgain } = usePasskeyPage();
  const screen = passkeyScreen(state);
  return (
    <ScenePage kind={screen.kind} title={screen.tab}>
      {state.type === "loading" ? (
        <SceneWait loader={<AssembleLoader shapes={READY_SHAPES} />} title={screen.title} />
      ) : (
        <SceneMessage
          key={state.type}
          art={screen.art}
          title={screen.title}
          actions={actionsFor(state, go, () => void signInAgain())}
          details={state.type === "problem" ? <SceneDetails rows={faultDetails()} /> : undefined}
        >
          {screen.line}
        </SceneMessage>
      )}
    </ScenePage>
  );
}

/** The one button each moment offers. */
function actionsFor(state: PasskeyPageState, go: () => void, signInAgain: () => void): ReactNode {
  if (state.type === "ready" || state.type === "working") {
    return (
      <Button
        variant="primary"
        size="lg"
        icon={Fingerprint}
        loading={state.type === "working"}
        onClick={go}
      >
        {state.mode === "unlock" ? "Use your passkey" : "Add a passkey"}
      </Button>
    );
  }
  if (state.type === "problem" && state.fix === "retry") {
    return (
      <Button variant="primary" icon={RotateCw} onClick={go}>
        Try again
      </Button>
    );
  }
  if (state.type === "problem" && state.fix === "sign_in") {
    return (
      <Button variant="primary" icon={LogIn} onClick={signInAgain}>
        Sign in again
      </Button>
    );
  }
  if (state.type === "done" && state.already) {
    return (
      <Button variant="secondary" icon={KeyRound} onClick={go}>
        Use a security key
      </Button>
    );
  }
  return undefined;
}
