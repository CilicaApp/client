/**
 * Settings › AI: your models (each with its provider and its own key, or one it shares, kept in
 * the keychain and never shown again), which of them is the standard model and which the small
 * one, whether edits apply without asking, and what Cilica does while you're not asking
 * (spec › AI providers and auth). When the signed-in server offers its own models, they are one
 * click away (no key), can be added like any other, and this month's usage shows.
 */
import { CircleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { THIS_DEVICE } from "@/app/platform";
import { useRefreshAccount } from "@/features/account/hooks";
import { useGistActions, useGistStatus } from "@/features/notes/gists";
import { useServerServices } from "@/features/services/hooks";
import { isOffered } from "@/features/services/offers";
import { plural } from "@/lib/format";
import {
  Button,
  Icon,
  Progress,
  SelectMenu,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Switch,
} from "@/ui";
import { useSettings, useUpdateSettings } from "../hooks";
import { AddModelDialog } from "./ai/AddModelDialog";
import { CilicaModelsGroup } from "./ai/CilicaModels";
import { DefaultModelsGroup } from "./ai/DefaultModels";
import { ModelsGroup } from "./ai/ModelList";
import { LocalModelsGroup } from "./LocalModels";

/** Settings › AI › Delete conversations after. 0 keeps them. */
const CONVERSATION_RETENTION = [
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "0", label: "Never" },
] as const;
type RetentionValue = (typeof CONVERSATION_RETENTION)[number]["value"];

export function CilicaPage() {
  const { data: settings } = useSettings();
  const { patch } = useUpdateSettings();
  // The local model list shows once you have a local model, or ask for one from Add a model.
  const [localAsked, setLocalAsked] = useState(false);
  const [adding, setAdding] = useState(false);
  const services = useServerServices();
  // This month's usage stays current while the page is open
  useRefreshAccount(services.server !== null);
  if (!settings) return null;
  const ai = settings.ai;
  const showLocal = localAsked || ai.models.some((m) => m.provider === "ollama");
  const showCilica = isOffered(services.ai) || ai.models.some((m) => m.provider === "cilica");

  return (
    <SettingsPage
      title="AI"
      description="The models Cilica uses to answer you, write meeting notes and keep your notes tidy."
    >
      {showCilica && <CilicaModelsGroup ai={ai} services={services} />}
      <ModelsGroup ai={ai} onAdd={() => setAdding(true)} />
      <DefaultModelsGroup ai={ai} />
      {showLocal && (
        <div id="local-models">
          <LocalModelsGroup />
        </div>
      )}
      <AddModelDialog
        open={adding}
        onOpenChange={setAdding}
        ai={ai}
        services={services}
        onShowLocal={() => {
          setAdding(false);
          setLocalAsked(true);
          // Once the group is on the page, bring it into view.
          requestAnimationFrame(() =>
            document
              .getElementById("local-models")
              ?.scrollIntoView({ behavior: "smooth", block: "start" }),
          );
        }}
      />
      <SettingsGroup
        title="Changes"
        footer="Every change is versioned and can be undone. Deleting, merging and moving many notes always ask first, whatever this says."
      >
        <SettingsRow
          id="auto-apply"
          label="Apply edits without asking"
          description="Cilica's edits to a note apply at once instead of waiting for your review on a diff card."
          control={
            <Switch
              aria-labelledby="auto-apply"
              checked={ai.auto_apply_edits}
              onCheckedChange={(auto_apply_edits) => patch("ai", { auto_apply_edits })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup
        title="When you're not asking"
        footer="Turn these off and Cilica only uses your models when you ask it something."
      >
        <SettingsRow
          id="suggestions"
          label="Suggest things to do"
          description="Up to 3 ideas for the open note, shown when no conversation is open."
          control={
            <Switch
              aria-labelledby="suggestions"
              checked={ai.suggestions}
              onCheckedChange={(suggestions) => patch("ai", { suggestions })}
            />
          }
        />
        <SettingsRow
          id="note-summaries"
          label="Summarise notes you change"
          description="When you leave a note you changed, Cilica writes one line about it for the note's preview."
          control={
            <Switch
              aria-labelledby="note-summaries"
              checked={ai.note_summaries}
              onCheckedChange={(note_summaries) => patch("ai", { note_summaries })}
            />
          }
        />
        <SummariseExistingRow />
      </SettingsGroup>
      <SettingsGroup title="Conversations">
        <SettingsRow
          label="Delete conversations after"
          description="Counted from the last message. Changes Cilica made to your notes stay, and stay in Cilica activity."
          control={
            <SelectMenu<RetentionValue>
              label="Delete conversations after"
              value={retentionValue(ai.conversation_retention_days)}
              options={CONVERSATION_RETENTION}
              onChange={(v) => patch("ai", { conversation_retention_days: Number(v) })}
            />
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

/** Settings › AI › Summarise existing notes: send every note without a summary, on request. */
function SummariseExistingRow() {
  const { data: settings } = useSettings();
  const services = useServerServices();
  const { data: status } = useGistStatus();
  const { start, stop } = useGistActions();
  if (!settings || !status) return null;
  const ai = settings.ai;
  // Mirrors `AiSettings::small`: the small model, or the standard one when that choice is gone.
  const small =
    ai.models.find((m) => m.id === ai.small_model_id) ??
    ai.models.find((m) => m.id === ai.model_id);
  const sentTo =
    small?.provider === "anthropic"
      ? "Anthropic"
      : small?.provider === "cilica"
        ? (services.server ?? "your Cilica server")
        : "your provider";
  const where =
    small?.provider === "ollama"
      ? `They stay on ${THIS_DEVICE}.`
      : `Each is sent to ${sentTo} once.`;
  const fraction = status.total ? status.done / status.total : null;

  let description: ReactNode;
  let control: ReactNode;
  if (status.running) {
    description = `Summarised ${status.done} of ${plural(status.total, "note", "notes")}.`;
    control = (
      <span className="nt-model-progress">
        <Progress value={fraction} label="Summarising notes" />
        <Button
          size="sm"
          variant="secondary"
          loading={stop.isPending}
          onClick={() => stop.mutate()}
        >
          Stop
        </Button>
      </span>
    );
  } else {
    description = status.error ? (
      <span className="nt-key-bad" role="status">
        <Icon icon={CircleAlert} size="sm" />
        {status.error}
      </span>
    ) : status.waiting > 0 ? (
      `${plural(status.waiting, "note has", "notes have")} no summary yet. ${where}`
    ) : (
      "Every note long enough for a summary has one."
    );
    control =
      status.waiting > 0 ? (
        <Button
          size="sm"
          variant="secondary"
          loading={start.isPending}
          onClick={() => start.mutate()}
        >
          {status.error ? "Try again" : "Summarise"}
        </Button>
      ) : null;
  }
  return (
    <SettingsRow label="Summarise existing notes" description={description} control={control} />
  );
}

/** The option for a stored day count; a count the menu does not offer shows as the default. */
function retentionValue(days: number): RetentionValue {
  return CONVERSATION_RETENTION.find((o) => o.value === String(days))?.value ?? "7";
}
