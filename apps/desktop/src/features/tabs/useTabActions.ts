/**
 * Tab shortcuts (Settings › Keybinds › Tabs). They only run while tabs are on, so with tabs off
 * ⌘W, ⌘T and the rest fall through to the app menu and the editor as before.
 */
import { useAction } from "@/app/keybinds";
import { useRouter } from "@/app/router";
import { useOverlays } from "@/features/shell/overlays";
import { closeWindow } from "@/features/shell/useWindowControls";
import { focusTabBar } from "@/ui";
import * as M from "./model";
import { stepSwitcher } from "./Switcher";
import {
  closeSelectedTab,
  closeTabs,
  cycleDesk,
  cycleTab,
  goToTab,
  keepTab,
  newDesk,
  onTab,
  openNewTab,
  reopenTab,
  stepTab,
  tidyNow,
  toggleBeside,
  togglePin,
  useTabs,
  useTabsOn,
} from "./store";

const selectedTab = () => M.selectedTab(useTabs.getState());

export function useTabActions() {
  const on = useTabsOn();
  const desks = useTabs((s) => Boolean(s.settings?.desks));

  useAction("tab.new", openNewTab, on);
  // With no tab on screen (Home), ⌘W closes the window, as in a browser.
  useAction(
    "tab.close",
    () => {
      if (!closeSelectedTab() && !selectedTab() && onTab()) closeWindow();
    },
    on,
  );
  useAction("tab.reopen", () => reopenTab(), on);
  useAction("tab.switcher", (event) => stepSwitcher(1, event), on);
  useAction("tab.switcherBack", (event) => stepSwitcher(-1, event), on);
  useAction("tab.next", () => cycleTab(1), on);
  useAction("tab.previous", () => cycleTab(-1), on);
  useAction("tab.go1", () => goToTab(1), on);
  useAction("tab.go2", () => goToTab(2), on);
  useAction("tab.go3", () => goToTab(3), on);
  useAction("tab.go4", () => goToTab(4), on);
  useAction("tab.go5", () => goToTab(5), on);
  useAction("tab.go6", () => goToTab(6), on);
  useAction("tab.go7", () => goToTab(7), on);
  useAction("tab.go8", () => goToTab(8), on);
  useAction("tab.goLast", () => goToTab(9), on);
  useAction(
    "tab.pin",
    () => {
      const tab = selectedTab();
      if (tab) togglePin(tab.id);
    },
    on,
  );
  useAction(
    "tab.keep",
    () => {
      const tab = selectedTab();
      if (tab) keepTab(tab.id);
    },
    on,
  );
  useAction("tab.beside", toggleBeside, on);
  useAction(
    "tab.closeOthers",
    () => {
      const desk = M.deskOf(useTabs.getState());
      if (desk.selected) closeTabs(M.othersThan(desk, desk.selected));
    },
    on,
  );
  useAction("tab.list", () => useOverlays.getState().toggle("tablist"), on);
  useAction("tab.tidy", tidyNow, on);
  useAction("tab.focusBar", () => void focusTabBar(), on);
  useAction("desk.new", () => void newDesk(), on && desks);
  useAction("desk.next", () => cycleDesk(1), on && desks);
  useAction("desk.previous", () => cycleDesk(-1), on && desks);

  // Back and Forward work without tabs too: Back returns to the view you came from. In a tab,
  // Back only walks that tab's own trail.
  useAction("nav.back", () => {
    if (!stepTab(-1) && !(on && onTab() && selectedTab())) useRouter.getState().back();
  });
  useAction("nav.forward", () => void stepTab(1), on);
}
