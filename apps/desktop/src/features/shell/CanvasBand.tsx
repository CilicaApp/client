import { ArrowLeft, PanelLeft, PanelRight } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";
import { runAction, useShortcut } from "@/app/keybinds";
import { can, isMac } from "@/app/platform";
import { isTauri } from "@/ipc/client";
import { CanvasBandLayout, IconButton, TrafficLightsSpace, WindowControls } from "@/ui";
import { usePanels } from "./panels";
import { useWindowControls } from "./useWindowControls";

/**
 * Which window edges this view's band touches. Two notes side by side each get half the canvas:
 * the left one keeps the sidebar's controls, the right one Cilica's and the window's.
 */
export const CanvasPane = createContext<{ left: boolean; right: boolean }>({
  left: true,
  right: true,
});

/**
 * The band at the top of every canvas view. It brings back the sidebar toggle (and leaves room
 * for the traffic lights) when the sidebar is closed, and, while Cilica's side panel is hidden, ends with the button that
 * shows it (the panel carries its own hide button).
 *
 * Any view with a breadcrumb gets a back button before it that returns to the view you came from
 * (home when there is none), or, in a tab, along that tab's own trail (`nav.back`). A view that has its own way back (a task report) passes `back={false}`.
 */
export function CanvasBand({
  start,
  center,
  trail,
  end,
  back = Boolean(start),
}: {
  /** Show the back button that closes this view. Defaults to on whenever there is a breadcrumb. */
  back?: boolean;
  start?: ReactNode;
  center?: ReactNode;
  /** Right after the centred control, without moving it (CanvasBandLayout). */
  trail?: ReactNode;
  end?: ReactNode;
}) {
  const sidebarOpen = usePanels((s) => s.sidebarOpen);
  const assistantOpen = usePanels((s) => s.assistantOpen);
  const toggleSidebar = usePanels((s) => s.toggleSidebar);
  const toggleAssistant = usePanels((s) => s.toggleAssistant);
  const sidebarKeys = useShortcut("sidebar.toggle");
  const assistantKeys = useShortcut("assistant.toggle");
  const controls = useWindowControls();
  const backKeys = useShortcut("nav.back");
  const edges = useContext(CanvasPane);
  return (
    <CanvasBandLayout
      start={
        <>
          {edges.left && !sidebarOpen && (
            <>
              {isMac && can.windowChrome && <TrafficLightsSpace preview={!isTauri} />}
              <IconButton
                icon={PanelLeft}
                iconMotion="sidebar"
                label="Show sidebar"
                shortcut={sidebarKeys}
                onClick={toggleSidebar}
              />
            </>
          )}
          {back && (
            <IconButton
              icon={ArrowLeft}
              iconMotion="arrow"
              label="Back"
              shortcut={backKeys}
              onClick={() => runAction("nav.back")}
            />
          )}
          {start}
        </>
      }
      center={center}
      trail={trail}
      end={
        <>
          {end}
          {can.assistant && edges.right && !assistantOpen && (
            <IconButton
              icon={PanelRight}
              label="Ask Cilica"
              shortcut={assistantKeys}
              onClick={toggleAssistant}
            />
          )}
          {edges.right && !isMac && can.windowChrome && !assistantOpen && (
            <WindowControls {...controls} />
          )}
        </>
      }
    />
  );
}
