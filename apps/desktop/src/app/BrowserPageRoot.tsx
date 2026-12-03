/**
 * The root of a browser page that opens on its own, outside the web editor: the passkey page
 * (`/unlock`) and the start-over page (`/start-over`). It gives the page the editor's look without
 * any settings to read, and what dialogs, tooltips and motion need.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { setNonce } from "get-nonce";
import { MotionConfig } from "motion/react";
import { type ReactNode, useEffect } from "react";
import { os, styleNonce } from "@/app/platform";
import { createQueryClient } from "@/app/queryClient";
import { TooltipProvider } from "@/ui";

// Dialogs lock scrolling with a <style> element, which needs the page's style nonce
if (styleNonce) setNonce(styleNonce);

const queryClient = createQueryClient();

export function BrowserPageRoot({ children }: { children: ReactNode }) {
  // The page's look, as the editor's theme controller sets it
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.os = os;
    root.dataset.material = "opaque";
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user" nonce={styleNonce}>
        <TooltipProvider>{children}</TooltipProvider>
      </MotionConfig>
    </QueryClientProvider>
  );
}
