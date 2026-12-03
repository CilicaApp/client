/** The settings pages, in sidebar order. */

import type { LucideIcon } from "lucide-react";
import {
  AudioLines,
  Bot,
  CircleUserRound,
  Coins,
  FolderInput,
  Keyboard,
  Medal,
  Mic,
  Palette,
  PanelBottom,
  Settings2,
  Volume2,
} from "lucide-react";
import type { ComponentType } from "react";
import { isWeb } from "@/app/platform";
import type { SettingsPageId } from "@/app/router";
import { AccountPage } from "@/features/account/AccountPage";
import { AchievementsPage } from "@/features/achievements/AchievementsPage";
import { ImportPage } from "@/features/import/ImportPage";
import { AppearancePage } from "./pages/AppearancePage";
import { CilicaPage } from "./pages/CilicaPage";
import { GeneralPage } from "./pages/GeneralPage";
import { KeybindsPage } from "./pages/KeybindsPage";
import { RecordingPage } from "./pages/RecordingPage";
import { SoundsPage } from "./pages/SoundsPage";
import { SwearJarPage } from "./pages/SwearJarPage";
import { TabsPage } from "./pages/TabsPage";
import { TranscriptionPage } from "./pages/TranscriptionPage";

export interface SettingsPageDef {
  id: SettingsPageId;
  label: string;
  icon: LucideIcon;
  /** Extra words the command palette matches. */
  keywords: string[];
  component: ComponentType;
}

/** Every settings page there is; the web editor offers the ones that don't need a computer. */
const ALL_PAGES: readonly SettingsPageDef[] = [
  {
    id: "general",
    label: "General",
    icon: Settings2,
    keywords: ["launch", "login", "startup", "version"],
    component: GeneralPage,
  },
  {
    id: "account",
    label: "Account and sync",
    icon: CircleUserRound,
    keywords: ["server", "sign in", "sign out", "cloud", "plan", "self-hosted"],
    component: AccountPage,
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: Palette,
    keywords: ["theme", "dark", "light", "font", "transparency"],
    component: AppearancePage,
  },
  {
    id: "tabs",
    label: "Tabs",
    icon: PanelBottom,
    keywords: ["tab", "tabs", "earlier", "desks", "preview", "split", "beside"],
    component: TabsPage,
  },
  {
    id: "keybinds",
    label: "Keybinds",
    icon: Keyboard,
    keywords: ["shortcuts", "keyboard", "hotkey"],
    component: KeybindsPage,
  },
  {
    id: "recording",
    label: "Recording",
    icon: Mic,
    keywords: ["meeting", "detect", "listening", "audio", "microphone"],
    component: RecordingPage,
  },
  {
    id: "transcription",
    label: "Transcription",
    icon: AudioLines,
    keywords: ["whisper", "speech", "language", "model"],
    component: TranscriptionPage,
  },
  {
    id: "cilica",
    label: "AI",
    icon: Bot,
    keywords: ["assistant", "provider", "anthropic", "api key", "model"],
    component: CilicaPage,
  },
  {
    id: "sounds",
    label: "Sounds",
    icon: Volume2,
    keywords: ["chime", "audio", "notification"],
    component: SoundsPage,
  },
];

/** The pages the web editor offers: the account and how Cilica looks and reacts to keys. */
const WEB_PAGES: ReadonlySet<SettingsPageId> = new Set(["account", "appearance", "keybinds"]);

/** The settings pages, in sidebar order. */
export const SETTINGS_PAGES: readonly SettingsPageDef[] = isWeb
  ? ALL_PAGES.filter((page) => WEB_PAGES.has(page.id))
  : ALL_PAGES;

/** Pages about what Cilica has kept, listed under "Your data" (none in the web editor). */
const ALL_DATA_PAGES: readonly SettingsPageDef[] = [
  {
    id: "import",
    label: "Import",
    icon: FolderInput,
    keywords: [
      "import",
      "migrate",
      "switch",
      "obsidian",
      "notion",
      "evernote",
      "apple notes",
      "granola",
      "otter",
      "fireflies",
      "fathom",
      "transcripts",
    ],
    component: ImportPage,
  },
  {
    id: "swear_jar",
    label: "Swear jar",
    icon: Coins,
    keywords: ["swearing", "swears", "profanity", "coins", "jar"],
    component: SwearJarPage,
  },
  {
    id: "achievements",
    label: "Achievements",
    icon: Medal,
    keywords: ["achievements", "milestones", "badges", "earned", "progress"],
    component: AchievementsPage,
  },
];

/** Pages about what Cilica has kept, listed under "Your data". */
export const DATA_PAGES: readonly SettingsPageDef[] = isWeb ? [] : ALL_DATA_PAGES;

/** The pages to list, without the ones Safe for work puts away. */
export function shownPages(
  pages: readonly SettingsPageDef[],
  sfw: boolean,
): readonly SettingsPageDef[] {
  return sfw ? pages.filter((p) => p.id !== "swear_jar") : pages;
}

/** Every settings page, for the command palette and lookups. */
export const ALL_SETTINGS_PAGES: readonly SettingsPageDef[] = [...SETTINGS_PAGES, ...DATA_PAGES];

export function settingsPage(id: SettingsPageId): SettingsPageDef {
  return ALL_SETTINGS_PAGES.find((p) => p.id === id) ?? (SETTINGS_PAGES[0] as SettingsPageDef);
}
