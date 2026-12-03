import { FolderPlus, PanelLeft, SquarePen } from "lucide-react";
import { LayoutGroup } from "motion/react";
import { runAction, useShortcut } from "@/app/keybinds";
import { can, isMac } from "@/app/platform";
import { usePanels } from "@/features/shell/panels";
import { isTauri } from "@/ipc/client";
import { IconButton, SearchButton, TitleBand, TrafficLightsSpace } from "@/ui";
import { BottomSection } from "./BottomSection";
import { NoteTree } from "./NoteTree";
import { SharedWithMe } from "./SharedWithMe";
import { useSidebarUi } from "./store";

/** The left sidebar: new note, search (opens the palette), notes and categories, Shared with me, bottom items. */
export function Sidebar() {
  const toggleSidebar = usePanels((s) => s.toggleSidebar);
  const startNewCategory = useSidebarUi((s) => s.startNewCategory);
  // The buttons sit right only beside the Mac's traffic lights; in a browser they start at the left
  const trailing = isMac && can.windowChrome;
  const keys = {
    sidebar: useShortcut("sidebar.toggle"),
    newNote: useShortcut("note.new"),
    newCategory: useShortcut("category.new"),
    search: useShortcut("palette.open"),
  };

  return (
    <LayoutGroup id="sidebar">
      <div className="nt-sidebar-inner" data-sidebar>
        <TitleBand className="nt-sidebar-band">
          {trailing && <TrafficLightsSpace preview={!isTauri} />}
          {trailing && <span className="nt-band-spacer" data-tauri-drag-region />}
          {/* A web editor opened for shared notes only can't make notes of its own */}
          {can.ownNotes && (
            <>
              <IconButton
                icon={FolderPlus}
                iconMotion="folder"
                label="New category"
                shortcut={keys.newCategory}
                onClick={startNewCategory}
              />
              <IconButton
                icon={SquarePen}
                label="New note"
                shortcut={keys.newNote}
                onClick={() => runAction("note.new")}
              />
            </>
          )}
          <IconButton
            icon={PanelLeft}
            iconMotion="sidebar"
            label="Hide sidebar"
            shortcut={keys.sidebar}
            onClick={toggleSidebar}
          />
          {/* On Windows the window controls sit top right, so the buttons start at the left. */}
          {!trailing && <span className="nt-band-spacer" data-tauri-drag-region />}
        </TitleBand>
        <SearchButton keys={keys.search} onClick={() => runAction("palette.open")} />
        <nav className="nt-sidebar-scroll" aria-label="Notes">
          <NoteTree />
          <SharedWithMe />
        </nav>
        <BottomSection />
      </div>
    </LayoutGroup>
  );
}
