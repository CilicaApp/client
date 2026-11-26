/**
 * The passkey page, `<server>/unlock#…`: what the desktop app opens in the browser to unlock a new
 * computer with a passkey, or to add one (docs/sync/crypto.md §11, §18). One big icon, one line and
 * one button for each moment, so it reads at a glance: touch your passkey, then go back to Cilica.
 * The same build as the web editor with its own root; nothing is kept once the page closes.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { setNonce } from "get-nonce";
import {
  CircleAlert,
  CircleCheck,
  Fingerprint,
  KeyRound,
  Link2Off,
  LogIn,
  type LucideIcon,
  RotateCw,
} from "lucide-react";
import { MotionConfig } from "motion/react";
import { type ReactNode, useEffect } from "react";
import { os, styleNonce } from "@/app/platform";
import { createQueryClient } from "@/app/queryClient";
import { Button, SetupHero, SetupScene, SetupStep, Spinner, TooltipProvider } from "@/ui";
import { type PasskeyPageState, usePasskeyPage } from "./usePasskeyPage";

// Dialogs lock scrolling with a <style> element, which needs the page's style nonce
if (styleNonce) setNonce(styleNonce);

const queryClient = createQueryClient();

export function PasskeyPageApp() {
  // The page's look, as the editor's theme controller sets it, without any settings to read
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.os = os;
    root.dataset.material = "opaque";
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user" nonce={styleNonce}>
        <TooltipProvider>
          <PasskeyPage />
        </TooltipProvider>
      </MotionConfig>
    </QueryClientProvider>
  );
}

/** The one screen the page is on. */
function PasskeyPage() {
  const { state, go, signInAgain } = usePasskeyPage();
  const copy = copyFor(state);
  return (
    <SetupScene band="Cilica">
      <SetupHero icon={copy.icon} tone={copy.tone} label={copy.title} />
      <SetupStep
        key={`${state.type}`}
        id="passkey"
        status="active"
        title={copy.title}
        summary=""
        description={copy.line}
        actions={actionsFor(state, go, () => void signInAgain())}
      >
        {state.type === "working" && (
          <p className="nt-signin-wait" aria-live="polite">
            <Spinner />
            {state.mode === "unlock" ? "Waiting for your passkey…" : "Adding your passkey…"}
          </p>
        )}
      </SetupStep>
    </SetupScene>
  );
}

/** What each moment says. */
function copyFor(state: PasskeyPageState): {
  icon: LucideIcon;
  tone: "neutral" | "accent" | "success" | "danger";
  title: string;
  line: ReactNode;
} {
  switch (state.type) {
    case "loading":
      return { icon: Fingerprint, tone: "neutral", title: "Getting ready", line: "" };
    case "incomplete":
      return {
        icon: Link2Off,
        tone: "danger",
        title: "This link is incomplete",
        line: "Go back to Cilica and choose Use a passkey again.",
      };
    case "ready":
    case "working":
      return state.mode === "unlock"
        ? {
            icon: Fingerprint,
            tone: "accent",
            title: "Unlock Cilica on your computer",
            line: "Touch your passkey. Your keys go straight to Cilica, sealed so only it can open them.",
          }
        : {
            icon: Fingerprint,
            tone: "accent",
            title: "Add a passkey",
            line: "Then a new computer or browser unlocks your notes with one touch.",
          };
    case "done":
      if (state.already)
        return {
          icon: CircleCheck,
          tone: "success",
          title: "You already have a passkey here",
          line: "It signs you in and unlocks your notes. To add another, use a security key or another device.",
        };
      return state.mode === "unlock"
        ? {
            icon: CircleCheck,
            tone: "success",
            title: "Cilica is unlocked",
            line: "Go back to Cilica. You can close this tab.",
          }
        : {
            icon: CircleCheck,
            tone: "success",
            title: "Passkey added",
            line: "Go back to Cilica. You can close this tab.",
          };
    case "problem":
      return { icon: CircleAlert, tone: "danger", title: "That didn't work", line: state.message };
  }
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
  if (state.type === "loading") return <Spinner />;
  return undefined;
}
