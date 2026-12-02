/** Settings › Tabs: notes open as tabs along the bottom, Earlier, and desks (experimental). */
import { Clock, Keyboard } from "lucide-react";
import { useShortcut } from "@/app/keybinds";
import { openSettings } from "@/app/router";
import { tidyNow } from "@/features/tabs/store";
import { Button, Chip, SettingsGroup, SettingsPage, SettingsRow, Switch, Tooltip } from "@/ui";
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
      description="Keep several notes open at once and switch between them from a bar at the bottom of the window."
    >
      <SettingsGroup>
        <SettingsRow
          id="tabs-on-label"
          label="Use tabs"
          description={`Show open notes as tabs. Each tab remembers its own Back and Forward.${newTab ? ` ${newTab} opens a new tab.` : ""}`}
          control={
            <Switch
              aria-labelledby="tabs-on-label"
              checked={t.enabled}
              onCheckedChange={(enabled) => patch("tabs", { enabled })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Tab bar">
        <SettingsRow
          id="tabs-preview-label"
          label="Preview tab"
          description="Notes you only look at share one tab, shown in italics. Type in the note or double-click its tab to keep it open. Off, every note opens in a new tab."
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
          label="Preview on hover"
          description="Show the start of a note when you hold the pointer over its tab."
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
          label="Share open tabs with Cilica"
          description="Cilica knows which notes are open, so you can ask about “my tabs”."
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
        footer="Pinned tabs, tabs you’ve typed in, the note being recorded and notes Cilica is editing never move."
      >
        <SettingsRow
          id="tabs-earlier-label"
          label="Move idle tabs to Earlier"
          description="Tabs you haven’t opened for a while leave the bar and wait in Earlier, at its end."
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
          label="Move to Earlier after"
          description="How long a tab sits unopened before it moves."
          minutes={t.earlier_after_minutes}
          disabled={off || !t.earlier}
          onChange={(earlier_after_minutes) => patch("tabs", { earlier_after_minutes })}
        />
        <DurationSetting
          label="Close from Earlier after"
          description="How long a tab stays in Earlier before it closes. You can reopen it from Recently closed."
          minutes={t.forget_after_minutes}
          allowNever
          disabled={off || !t.earlier}
          onChange={(forget_after_minutes) => patch("tabs", { forget_after_minutes })}
        />
        <SettingsRow
          label="Tidy up now"
          description="Move idle tabs to Earlier right away."
          control={
            <Button size="sm" variant="secondary" icon={Clock} disabled={off} onClick={tidyNow}>
              Tidy up
            </Button>
          }
        />
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow
          id="tabs-desks-label"
          label={
            <span className="nt-label-with-chip">
              Desks
              <Tooltip label="Experimental features may change, or be removed in a later version.">
                <Chip tone="warning" tabIndex={0}>
                  Experimental
                </Chip>
              </Tooltip>
            </span>
          }
          description="Keep a separate set of tabs for each project. Turning desks off puts all tabs back in one bar."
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
          label="Keyboard shortcuts"
          description="Change the keys for new tab, close, the switcher and more."
          control={
            <Button
              size="sm"
              variant="secondary"
              icon={Keyboard}
              onClick={() => openSettings("keybinds")}
            >
              Edit shortcuts
            </Button>
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
