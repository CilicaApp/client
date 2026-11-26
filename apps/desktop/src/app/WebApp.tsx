import { setNonce } from "get-nonce";
import { useEffect } from "react";
import { DeviceApprovalPrompt } from "@/features/account/DeviceApprovalPrompt";
import { Shell } from "@/features/shell/Shell";
import { WebGate } from "@/features/web/WebGate";
import { toast } from "@/lib/toast";
import { ErrorBoundary } from "./ErrorBoundary";
import { styleNonce, webScope } from "./platform";
import { Providers } from "./providers";

// Dialogs lock scrolling with a <style> element, which needs the page's style nonce
if (styleNonce) setNonce(styleNonce);

/** The web editor: the main window's shell, once this browser is unlocked (see `WebGate`). */
export function WebApp() {
  return (
    <ErrorBoundary>
      <Providers>
        <WebGate>
          <Shell />
          <DeviceApprovalPrompt />
          {webScope.onlyShared && <SharedOnlyNotice />}
        </WebGate>
      </Providers>
    </ErrorBoundary>
  );
}

/**
 * Says once, when the notes open, why only shared notes are here: the person's plan opens the web
 * editor for notes shared with them, and their own notes stay in Cilica on their computer.
 */
function SharedOnlyNotice() {
  useEffect(() => {
    const upgrade = webScope.upgradeUrl;
    const id = toast.action("Only notes shared with you open here", {
      description:
        "Your plan includes the web editor for notes others share with you. Your own notes stay in Cilica on your computer.",
      duration: null,
      action: upgrade
        ? { label: "See plans", onClick: () => window.open(upgrade, "_blank", "noopener") }
        : { label: "Got it", onClick: () => {} },
    });
    return () => toast.dismiss(id);
  }, []);
  return null;
}
