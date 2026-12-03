/**
 * Settings › AI: the models you added (each with its provider, and its key in the keychain, never
 * shown again), which of them is the standard model and which the small one, whether edits apply
 * without asking, and the experimental Claude Code bridge behind an opt-in with the policy
 * warning (spec › AI providers and auth). When the signed-in server offers its own models, they
 * are one click away (no key), can be added like any other, and this month's usage shows.
 */
import { Check, CircleAlert, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { THIS_DEVICE } from "@/app/platform";
import { openInBrowser, useRefreshAccount } from "@/features/account/hooks";
import { useAiModels } from "@/features/assistant/hooks";
import { useGistActions, useGistStatus } from "@/features/notes/gists";
import { useChooseCilicaAssistant, useServerServices } from "@/features/services/hooks";
import {
  aiUsage,
  isOffered,
  type ServerServices,
  serviceProblem,
} from "@/features/services/offers";
import type { AiModel, AiModelStatus, AiSettings, ProviderKind } from "@/ipc/types";
import {
  CLAUDE_CODE,
  canBeSmall,
  type KeyHolder,
  keyHolders,
  type ModelDraft,
  usesCilica,
  withModel,
  withoutModel,
  withStandard,
} from "@/lib/aiModels";
import { plural } from "@/lib/format";
import {
  Button,
  Chip,
  DialogActions,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  Field,
  FormField,
  Icon,
  IconButton,
  Progress,
  SelectMenu,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Spinner,
  Switch,
  Tooltip,
} from "@/ui";
import { KeyRow } from "../fields";
import { useSettings, useUpdateSettings } from "../hooks";
import { useClaudeCode, useProviderKey } from "../system";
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

const PROVIDERS: readonly { value: ProviderKind; label: string; hint: string }[] = [
  { value: "anthropic", label: "Anthropic", hint: "Recommended. Your own API key." },
  {
    value: "openai_compat",
    label: "OpenAI-compatible",
    hint: "OpenAI, OpenRouter, Groq or LM Studio.",
  },
  { value: "ollama", label: "Ollama", hint: `Local models, no key. They run on ${THIS_DEVICE}.` },
  {
    value: "claude_code",
    label: "Claude Code",
    hint: "Experimental. Uses your installed claude CLI.",
  },
];

const MODEL_HINT: Partial<Record<ProviderKind, string>> = {
  anthropic: "claude-sonnet-5-5",
  openai_compat: "The name as your provider lists it",
};

/** A model before its status arrives: the name as stored. */
function storedName(model: AiModel): string {
  return model.provider === "claude_code" ? "Claude Code" : model.model;
}

export function CilicaPage() {
  const { data: settings } = useSettings();
  const { patch } = useUpdateSettings();
  // The local model list shows once you have a local model, or ask for one from Add a model.
  const [localAsked, setLocalAsked] = useState(false);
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
      description="The assistant that writes meeting summaries and edits notes when you ask."
    >
      {showCilica && <CilicaGroup ai={ai} services={services} />}
      <ModelsGroup ai={ai} services={services} onAddLocal={() => setLocalAsked(true)} />
      <KeysGroup ai={ai} />
      {showLocal && <LocalModelsGroup />}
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

/**
 * Settings › AI › Cilica's own models: the signed-in server's models in one click (they become
 * the standard and small models; the earlier ones come back when the server's go), or what
 * stands in the way, and this month's usage while they're in use.
 */
function CilicaGroup({ ai, services }: { ai: AiSettings; services: ServerServices }) {
  const choose = useChooseCilicaAssistant();
  const using = usesCilica(ai);
  const server = services.server ?? "your server";
  const problem = serviceProblem(services.ai, "Cilica's own models");
  const upgrade = services.ai.kind === "not_included" ? services.ai.upgradeUrl : null;
  const usage = using ? aiUsage(services) : null;
  const names = services.models.map((m) => m.display_name).join(", ");

  let control: ReactNode = null;
  if (using) {
    control = (
      <Chip tone="success" icon={Check}>
        In use
      </Chip>
    );
  } else if (upgrade) {
    control = (
      <Button size="sm" variant="secondary" onClick={() => openInBrowser(upgrade)}>
        Upgrade
      </Button>
    );
  } else if (!problem) {
    control = (
      <Button
        size="sm"
        variant="secondary"
        loading={choose.isPending}
        onClick={() => choose.mutate(null)}
      >
        Use them
      </Button>
    );
  }
  return (
    <SettingsGroup
      title="Cilica's own models"
      footer={
        usage
          ? "Replies already started always finish. Cilica tells you when you're close to the limit."
          : undefined
      }
    >
      <SettingsRow
        label={`Models from ${server}`}
        description={
          problem ??
          (using
            ? "Your standard model comes from the server, in your plan. Add its other models from Add a model."
            : `${names}. In your plan, no API key needed. Your own models stay in the list.`)
        }
        control={control}
      />
      {usage && (
        <SettingsRow
          label="Used this month"
          description={usage.renews}
          control={
            <span className="nt-model-progress">
              {usage.fraction !== null && (
                <Progress value={usage.fraction} label="Cilica usage this month" />
              )}
              <span className="nt-faint nt-tnum">{usage.used}</span>
            </span>
          }
        />
      )}
    </SettingsGroup>
  );
}

/**
 * Settings › AI › Models: every model you added and whether it can answer, Add a model, and
 * which one is the standard model (the assistant, meeting notes) and which the small one (titles,
 * suggestions, note summaries).
 */
function ModelsGroup({
  ai,
  services,
  onAddLocal,
}: {
  ai: AiSettings;
  services: ServerServices;
  onAddLocal: () => void;
}) {
  const { patch } = useUpdateSettings();
  const { data: statuses, error } = useAiModels();
  const [adding, setAdding] = useState(false);
  const statusOf = (id: string) => statuses?.find((s) => s.id === id);
  const option = (m: AiModel) => {
    const status = statusOf(m.id);
    return { value: m.id, label: status?.name ?? storedName(m), hint: status?.provider_name };
  };
  const smallChoices = ai.models.filter(canBeSmall);
  const small = ai.models.find((m) => m.id === ai.small_model_id);

  return (
    <SettingsGroup
      id="models"
      title="Models"
      footer="Add as many as you like. You can switch the standard model from Cilica's panel too."
    >
      {ai.models.map((model) => (
        <ModelRow
          key={model.id}
          model={model}
          status={statusOf(model.id)}
          checkFailed={Boolean(error)}
          standard={model.id === ai.model_id}
          small={model.id === ai.small_model_id}
          only={ai.models.length === 1}
        />
      ))}
      <SettingsRow
        label="Add a model"
        description={
          services.ai.kind === "available"
            ? `From ${services.server ?? "your Cilica server"}, Anthropic, an OpenAI-compatible server, Ollama or Claude Code.`
            : "From Anthropic, an OpenAI-compatible server, Ollama or Claude Code."
        }
        control={
          <Button size="sm" variant="secondary" icon={Plus} onClick={() => setAdding(true)}>
            Add a model
          </Button>
        }
      />
      <SettingsRow
        label="Standard model"
        description="Answers in Cilica's panel and writes meeting notes."
        control={
          <SelectMenu
            label="Standard model"
            value={ai.model_id}
            options={ai.models.map(option)}
            onChange={(model_id) => patch("ai", { model_id })}
          />
        }
      />
      <SettingsRow
        label="Small model"
        description={
          small && !canBeSmall(small)
            ? "Claude Code is too slow for small tasks, so these are off. Choose another model to turn them on."
            : "Conversation titles, suggestions and the one-line summaries in note previews. A small, fast model is enough."
        }
        control={
          smallChoices.length > 0 && (
            <SelectMenu
              label="Small model"
              value={ai.small_model_id}
              options={smallChoices.map(option)}
              onChange={(small_model_id) => patch("ai", { small_model_id })}
            />
          )
        }
      />
      <AddModelDialog
        open={adding}
        onOpenChange={setAdding}
        services={services}
        onAddLocal={onAddLocal}
      />
    </SettingsGroup>
  );
}

function ModelRow({
  model,
  status,
  checkFailed,
  standard,
  small,
  only,
}: {
  model: AiModel;
  status: AiModelStatus | undefined;
  checkFailed: boolean;
  standard: boolean;
  small: boolean;
  /** The last model can't be removed. */
  only: boolean;
}) {
  const { update } = useUpdateSettings();
  const name = status?.name ?? storedName(model);
  const where = status
    ? `${status.provider_name}${status.on_device ? `, on ${THIS_DEVICE}` : ""}`
    : undefined;
  let description: ReactNode = where;
  if (status?.problem) {
    description = (
      <span className="nt-key-bad" role="status">
        <Icon icon={CircleAlert} size="sm" />
        {status.problem}
      </span>
    );
  } else if (!status && checkFailed) {
    description = "Cilica could not check this model. Try again in a moment.";
  }
  return (
    <SettingsRow
      label={
        <span className="nt-model-name">
          {name}
          {standard && <Chip tone="accent">Standard</Chip>}
          {small && <Chip>Small</Chip>}
          {model.provider === "claude_code" && (
            <Chip tone="warning" icon={ShieldAlert}>
              Experimental
            </Chip>
          )}
        </span>
      }
      description={description}
      control={
        <span className="nt-model-control">
          {!status ? (
            !checkFailed && <Spinner label="Checking" />
          ) : status.ready ? (
            <Chip tone="success" icon={Check}>
              Ready
            </Chip>
          ) : (
            <Chip tone="warning" icon={CircleAlert}>
              Not ready
            </Chip>
          )}
          <Tooltip
            label={only ? "Add another model before removing this one" : "Remove"}
            side="top"
          >
            <span>
              <IconButton
                icon={Trash2}
                iconMotion="trash"
                label={`Remove ${name}`}
                noTooltip
                disabled={only}
                onClick={() => update((s) => ({ ...s, ai: withoutModel(s.ai, model.id) ?? s.ai }))}
              />
            </span>
          </Tooltip>
        </span>
      }
    />
  );
}

/** Settings › AI › API keys: one row per provider (and per OpenAI-compatible server) in use. */
function KeysGroup({ ai }: { ai: AiSettings }) {
  const { data: statuses } = useAiModels();
  const holders = keyHolders(ai.models);
  if (holders.length === 0) return null;
  return (
    <SettingsGroup title="API keys">
      {holders.map((holder) => {
        const user = statuses?.find(
          (s) =>
            s.provider === holder.kind &&
            (holder.kind !== "openai_compat" || (s.base_url?.trim() || null) === holder.base_url),
        );
        return (
          <ProviderKeyRow
            key={`${holder.kind}:${holder.base_url ?? ""}`}
            holder={holder}
            name={
              user?.provider_name ?? (holder.kind === "anthropic" ? "Anthropic" : "Your provider")
            }
            hasKey={user?.has_key ?? false}
          />
        );
      })}
    </SettingsGroup>
  );
}

/** One key's row: save and check it against its server, or remove it. */
function ProviderKeyRow({
  holder,
  name,
  hasKey,
}: {
  holder: KeyHolder;
  name: string;
  hasKey: boolean;
}) {
  const { save, clear } = useProviderKey();
  return (
    <KeyRow
      label={`${name} key`}
      description={holder.base_url ?? undefined}
      hasKey={hasKey}
      saving={save.isPending}
      clearing={clear.isPending}
      onSave={(key) => save.mutateAsync({ ...holder, key })}
      onClear={() => clear.mutate(holder)}
    />
  );
}

/**
 * Add a model: pick the provider, then name the model (and its server). Ollama models come from
 * the Local models list instead, and Claude Code asks you to accept the policy warning first.
 */
function AddModelDialog({
  open,
  onOpenChange,
  services,
  onAddLocal,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  services: ServerServices;
  onAddLocal: () => void;
}) {
  const id = useId();
  const { update } = useUpdateSettings();
  const [provider, setProvider] = useState<ProviderKind>("anthropic");
  const [model, setModel] = useState("");
  const [url, setUrl] = useState("");
  const { data: cc } = useClaudeCode(open && provider === "claude_code");
  // The server's own models join the list when they're in the plan
  const providers =
    services.ai.kind === "available"
      ? [
          {
            value: "cilica" as const,
            label: "Cilica",
            hint: `Models from ${services.server ?? "your Cilica server"}, in your plan. No key needed.`,
          },
          ...PROVIDERS,
        ]
      : PROVIDERS;
  const serverModel = services.models.some((m) => m.id === model)
    ? model
    : (services.models[0]?.id ?? "");
  const named = provider === "anthropic" || provider === "openai_compat";
  const filled =
    provider === "cilica"
      ? Boolean(serverModel)
      : !named || Boolean(model.trim() && (provider === "anthropic" || url.trim()));

  const close = () => {
    onOpenChange(false);
    setModel("");
    setUrl("");
  };
  const add = () => {
    if (!filled) return;
    if (provider === "ollama") onAddLocal();
    else if (provider === "claude_code")
      update((s) => ({ ...s, ai: withStandard(s.ai, CLAUDE_CODE) }));
    else if (provider === "cilica") {
      const draft: ModelDraft = { provider, model: serverModel, base_url: null };
      update((s) => ({ ...s, ai: withModel(s.ai, draft).ai }));
    } else {
      const draft: ModelDraft = {
        provider,
        model: model.trim(),
        base_url: provider === "openai_compat" ? url.trim() : null,
      };
      update((s) => ({ ...s, ai: withModel(s.ai, draft).ai }));
    }
    close();
  };

  return (
    <DialogRoot open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogSurface className="nt-dialog-wide">
        <DialogTitle>Add a model</DialogTitle>
        <form
          className="nt-model-form"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <FormField label="Provider" hint={providers.find((p) => p.value === provider)?.hint}>
            <SelectMenu
              label="Provider"
              value={provider}
              options={providers}
              onChange={setProvider}
            />
          </FormField>
          {provider === "cilica" && (
            <FormField label="Model">
              <SelectMenu
                label="Model"
                value={serverModel}
                options={services.models.map((m) => ({ value: m.id, label: m.display_name }))}
                onChange={setModel}
              />
            </FormField>
          )}
          {provider === "openai_compat" && (
            <FormField label="Server address" htmlFor={`${id}-url`}>
              <Field
                id={`${id}-url`}
                type="url"
                value={url}
                placeholder="https://openrouter.ai/api/v1"
                onChange={(e) => setUrl(e.target.value)}
              />
            </FormField>
          )}
          {named && (
            <FormField
              label="Model"
              htmlFor={`${id}-model`}
              hint="You add its API key next, under API keys."
            >
              <Field
                id={`${id}-model`}
                value={model}
                placeholder={MODEL_HINT[provider] ?? ""}
                onChange={(e) => setModel(e.target.value)}
              />
            </FormField>
          )}
          {provider === "ollama" && (
            <DialogDescription>
              Local models are downloaded from the Local models list on this page. Each one you
              download joins your models.
            </DialogDescription>
          )}
          {provider === "claude_code" && (
            <DialogDescription asChild>
              <div className="nt-confirm-body">
                <p>
                  Cilica will run your installed <code>claude</code> command to answer, limited to
                  Cilica's own tools: no shell and no file edits. Cilica never reads or stores your
                  Claude credentials. It becomes your standard model.
                </p>
                <p className="nt-policy">
                  <Icon icon={ShieldAlert} size="sm" />
                  <span>
                    Anthropic's consumer terms say Free, Pro and Max subscriptions may only be used
                    in Claude Code and claude.ai, and subscription access was cut off for
                    third-party tools in April 2026. Running it from Cilica may breach those terms
                    and put your account at risk. Check Anthropic's current terms first. An API key
                    is the supported way.
                  </span>
                </p>
                <p className="nt-faint">
                  {cc
                    ? cc.installed
                      ? `Found claude ${cc.version ?? ""}${cc.signed_in ? ", signed in." : ", not signed in yet."}`
                      : `Claude Code is not installed on ${THIS_DEVICE}.`
                    : "Looking for Claude Code…"}
                </p>
              </div>
            </DialogDescription>
          )}
          <DialogActions>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!filled}>
              {provider === "ollama"
                ? "Show local models"
                : provider === "claude_code"
                  ? "Use Claude Code"
                  : "Add model"}
            </Button>
          </DialogActions>
        </form>
      </DialogSurface>
    </DialogRoot>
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
