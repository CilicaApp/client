import { setNonce } from "get-nonce";
import { DeviceApprovalPrompt } from "@/features/account/DeviceApprovalPrompt";
import { Shell } from "@/features/shell/Shell";
import { WebGate } from "@/features/web/WebGate";
import { ErrorBoundary } from "./ErrorBoundary";
import { styleNonce } from "./platform";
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
        </WebGate>
      </Providers>
    </ErrorBoundary>
  );
}
