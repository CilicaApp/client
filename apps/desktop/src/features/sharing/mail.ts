/**
 * Opens a `mailto:` in the person's own mail app: through the opener plugin in the desktop app,
 * by navigating to it in a browser (the web editor's CSP and Trusted Types allow a `mailto:`
 * navigation; nothing is written into the page). The mail never passes through Cilica's server.
 */
import { errorMessage, isTauri } from "@/ipc/client";
import { toast } from "@/lib/toast";

export async function openMail(href: string): Promise<void> {
  if (!href.startsWith("mailto:")) return;
  if (!isTauri) {
    window.location.assign(href);
    return;
  }
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(href);
  } catch (error) {
    toast.error("Your mail app did not open", {
      description: `${errorMessage(error)} Copy the link and send it yourself instead.`,
    });
  }
}
