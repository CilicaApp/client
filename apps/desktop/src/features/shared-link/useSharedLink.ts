/**
 * The shared link this page was opened with: read from the address once, opened through
 * `ipc/web/link` (which keeps its secret in memory only), followed until the page closes.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { loadWebCore } from "@/ipc/web/core/core";
import {
  type LinkAddress,
  type LinkState,
  parseLinkAddress,
  SharedLink,
} from "@/ipc/web/link/link";

/** The link from this page's address, read once. */
const address: LinkAddress | null =
  typeof window === "undefined"
    ? null
    : parseLinkAddress(window.location.pathname, window.location.hash);

const INCOMPLETE: LinkState = { type: "incomplete" };
const OPENING: LinkState = { type: "opening" };

/** The link and where opening it stands. */
export function useSharedLink(): {
  link: SharedLink | null;
  state: LinkState;
  address: LinkAddress | null;
} {
  const [link, setLink] = useState<SharedLink | null>(null);
  const [problem, setProblem] = useState<LinkState | null>(null);

  // Load the web core, then open the link
  useEffect(() => {
    if (!address) return;
    let live = true;
    let opened: SharedLink | null = null;
    loadWebCore().then(
      (core) => {
        if (!live) return;
        opened = new SharedLink(core, address);
        setLink(opened);
        void opened.start();
      },
      () =>
        live &&
        setProblem({
          type: "problem",
          message:
            "This browser couldn't load what Cilica needs to open the note. Reload the page to try again.",
        }),
    );
    return () => {
      live = false;
      opened?.stop();
    };
  }, []);

  const state = useSyncExternalStore(
    (listener) => link?.subscribe(listener) ?? (() => {}),
    () => link?.current() ?? problem ?? (address ? OPENING : INCOMPLETE),
  );
  return { link, state, address };
}
