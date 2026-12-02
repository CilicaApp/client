/** Settings › Tabs: notes open as tabs along the bottom, Earlier, and desks (experimental). */
import { Clock, Keyboard } from "lucide-react";
import { useShortcut } from "@/app/keybinds";
import { openSettings } from "@/app/router";
import { tidyNow } from "@/features/tabs/store";
import { Button, Chip, SettingsGroup, SettingsPage, SettingsRow, Switch } from "@/ui";
import { DurationSetting } from "../fields";
import { useSettings, useUpdateSettings } from "../hooks";

export function TabsPage() {
  const { data: settings } = useSettings();
  const { patch } = useUpdateSettings();
  const newTab = useShortcut("tab.new").join("");
  if (!settings) return null;
  const t = settings.tabs;
  const off = !t.enabled;
  return (
    <SettingsPage
      title="Tabs"
      description="Keep several notes open in a bar along the bottom of the window and move between them without losing your place."
    >
      <SettingsGroup>
        <SettingsRow
          id="tabs-on-label"
          label="Open notes in tabs"
          description={`Each tab keeps its own Back and Forward, and the panel you had open. ${newTab || "New tab"} opens a New tab where you can find a note or make one.`}
          control={
            <Switch
              aria-labelledby="tabs-on-label"
              checked={t.enabled}
              onCheckedChange={(enabled) => patch("tabs", { enabled })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Opening notes">
        <SettingsRow
          id="tabs-preview-label"
          label="Share one tab for notes you only look at"
          description="A note you open to read borrows the preview tab, shown in italics, and the next one takes its place. Typing in it or double-clicking its tab keeps it. Off, every note gets a tab of its own."
          control={
            <Switch
              aria-labelledby="tabs-preview-label"
              checked={t.preview}
              disabled={off}
              onCheckedChange={(preview) => patch("tabs", { preview })}
            />
          }
        />
        <SettingsRow
          id="tabs-peek-label"
          label="Show a preview when you rest on a tab"
          description="The note’s first lines, and whether Cilica changed it since you looked."
          control={
            <Switch
              aria-labelledby="tabs-peek-label"
              checked={t.peek}
              disabled={off}
              onCheckedChange={(peek) => patch("tabs", { peek })}
            />
          }
        />
        <SettingsRow
          id="tabs-cilica-label"
          label="Let Cilica see your open tabs"
          description="Cilica is told which notes you have open, so you can ask about “my tabs”. It reads one only when it needs to."
          control={
            <Switch
              aria-labelledby="tabs-cilica-label"
              checked={t.share_with_cilica}
              disabled={off}
              onCheckedChange={(share_with_cilica) => patch("tabs", { share_with_cilica })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup
        title="Earlier"
        footer="Pinned tabs, tabs you wrote in, the recording and notes Cilica is working in always stay in the bar."
      >
        <SettingsRow
          id="tabs-earlier-label"
          label="Move tabs you only looked at to Earlier"
          description="They leave the bar after a while without being opened and wait in Earlier, at the end of the bar."
          control={
            <Switch
              aria-labelledby="tabs-earlier-label"
              checked={t.earlier}
              disabled={off}
              onCheckedChange={(earlier) => patch("tabs", { earlier })}
            />
          }
        />
        <DurationSetting
          label="Move them after"
          description="How long a tab can go unopened before it moves."
          minutes={t.earlier_after_minutes}
          disabled={off || !t.earlier}
          onChange={(earlier_after_minutes) => patch("tabs", { earlier_after_minutes })}
        />
        <DurationSetting
          label="Let them go after"
          description="How long a tab waits in Earlier before it is closed. You can still reopen it from Recently closed."
          minutes={t.forget_after_minutes}
          allowNever
          disabled={off || !t.earlier}
          onChange={(forget_after_minutes) => patch("tabs", { forget_after_minutes })}
        />
        <SettingsRow
          label="Tidy the bar now"
          description="Move every tab you only looked at to Earlier."
          control={
            <Button size="sm" variant="secondary" icon={Clock} disabled={off} onClick={tidyNow}>
              Move now
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup
        title="Experimental"
        footer="Experimental features may change, or be removed in a later version."
      >
        <SettingsRow
          id="tabs-desks-label"
          label={
            <span className="nt-label-with-chip">
              Desks <Chip tone="warning">Experimental</Chip>
            </span>
          }
          description="Keep separate sets of tabs, one per project, and switch between them from the bar. Turning desks off moves every desk’s tabs onto the one you are on."
          control={
            <Switch
              aria-labelledby="tabs-desks-label"
              checked={t.desks}
              disabled={off}
              onCheckedChange={(desks) => patch("tabs", { desks })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          label="Tab shortcuts"
          description="New tab, close, reopen, the switcher, Back and Forward and the rest."
          control={
            <Button
              size="sm"
              variant="secondary"
              icon={Keyboard}
              onClick={() => openSettings("keybinds")}
            >
              Change shortcuts
            </Button>
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
