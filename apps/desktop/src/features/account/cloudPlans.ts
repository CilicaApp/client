/**
 * The copy of Settings › Account and sync around connecting a server: what a server adds, shown
 * before setup, and Cilica Cloud's plans, shown once a new account exists. Plans live on Cilica
 * Cloud's server as data (server-plan §10); this is how the app describes them, so keep it in step
 * with cilica.si/pricing. Allowances that aren't decided yet are described without numbers.
 */
import { Globe, LifeBuoy, type LucideIcon, RefreshCw, Users } from "lucide-react";

/** What signing in to any Cilica server adds to using Cilica on `device` alone. */
export function serverFeatures(
  device: string,
): { icon: LucideIcon; title: string; text: string }[] {
  return [
    {
      icon: RefreshCw,
      title: "Every device",
      text: "Notes, people and meetings on every computer you use.",
    },
    {
      icon: LifeBuoy,
      title: "Encrypted backup",
      text: `Lose ${device} and your notes come back on the next one.`,
    },
    { icon: Globe, title: "Notes in a browser", text: "Read and write from any computer." },
    {
      icon: Users,
      title: "Share and edit together",
      text: "Invite people to a note and see them type.",
    },
  ];
}

/** The Cilica plan on Cilica Cloud. */
export const CILICA_PLAN = {
  price: "$4.65",
  per: "a month",
  includes: [
    "Sync and encrypted backup",
    "Notes in your browser",
    "Share notes and edit together",
    "Cloud transcription every month",
    "Scheduled tasks on the server",
  ],
} as const;

/** Cilica Cloud for organisations, which need it past 10 people (the server's licence). */
export const TEAM_INCLUDES = [
  "Seats managed by your admin",
  "Transcription without a monthly cap",
  "Cilica's AI as an add-on",
] as const;
