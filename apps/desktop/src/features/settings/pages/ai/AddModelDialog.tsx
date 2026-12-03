/**
 * Add a model: where it runs, the model and an optional name, and its key: a new one, checked
 * against the server before the model is added, or one another model already uses. Ollama
 * models come from those downloaded on this computer, the signed-in server's from its list, and
 * Claude Code asks you to accept the policy warning first.
 */
import { CircleAlert, Cloud, ShieldAlert } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { THIS_DEVICE } from "@/app/platform";
import { useAiModels } from "@/features/assistant/hooks";
import type { ServerServices } from "@/features/services/offers";
import { toAppError } from "@/ipc/client";
import type { AiModel, AiSettings, ProviderKind } from "@/ipc/types";
import {
  CLAUDE_CODE,
  canBeSmall,
  findSameModel,
  keyChoices,
  type ModelDraft,
  needsKey,
  newKeyId,
  suggestedName,
  withNewModel,
} from "@/lib/aiModels";
import { toast } from "@/lib/toast";
import {
  Button,
  Checkbox,
  ChipButton,
  ChoiceCards,
  DialogActions,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  Field,
  FormField,
  Icon,
  Spinner,
} from "@/ui";
import { useUpdateSettings } from "../../hooks";
import {
  formatBytes,
  useClaudeCode,
  useLocalModelActions,
  useLocalModels,
  useModelKey,
  useOllamaStatus,
} from "../../system";
import { KeyField, type KeyMode, KeyModeSwitch, SharedKeyMenu } from "./KeyField";
import { CLAUDE_MODELS, PROVIDERS, SERVERS, serverPreset } from "./providers";

export function AddModelDialog({
  open,
  onOpenChange,
  ai,
  services,
  onShowLocal,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ai: AiSettings;
  services: ServerServices;
  /** Close the dialog and show Local models, to download one. */
  onShowLocal: () => void;
}) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogSurface className="nt-dialog-wide nt-ai-add">
        {/* A new form each time it opens, so nothing typed before carries over. */}
        {open && (
          <AddModelForm
            ai={ai}
            services={services}
            onDone={() => onOpenChange(false)}
            onShowLocal={onShowLocal}
          />
        )}
      </DialogSurface>
    </DialogRoot>
  );
}

function AddModelForm({
  ai,
  services,
  onDone,
  onShowLocal,
}: {
  ai: AiSettings;
  services: ServerServices;
  onDone: () => void;
  onShowLocal: () => void;
}) {
  const id = useId();
  const { update } = useUpdateSettings();
  const { data: statuses } = useAiModels();
  const { check } = useModelKey();
  const { choose } = useLocalModelActions();
  const [provider, setProvider] = useState<ProviderKind>("anthropic");
  const [server, setServer] = useState<string>(SERVERS[1].url);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<KeyMode>("new");
  const [key, setKey] = useState("");
  const [shareFrom, setShareFrom] = useState("");
  const [local, setLocal] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);

  const named = provider === "anthropic" || provider === "openai_compat";
  const base_url = provider === "openai_compat" ? server.trim() || null : null;
  const keyed = named && needsKey(provider, base_url);
  const choices = keyChoices(ai.models, statuses, provider, base_url);
  const shared = mode === "shared" && choices.length > 0;
  const share = choices.find((c) => c.modelId === shareFrom) ?? choices[0];
  const who =
    provider === "anthropic"
      ? "Anthropic"
      : (SERVERS.find((s) => s.url === server.trim())?.label ?? "your provider");
  const hasClaudeCode = ai.models.some((m) => m.provider === "claude_code");
  const busy = check.isPending || choose.isPending;
  // The server's own models join the providers when they're in the plan
  const providers =
    services.ai.kind === "available"
      ? [
          {
            value: "cilica" as const,
            label: "Cilica",
            description: `Models from ${services.server ?? "your Cilica server"}, in your plan. No key needed.`,
            icon: Cloud,
          },
          ...PROVIDERS,
        ]
      : PROVIDERS;

  const ready =
    provider === "ollama"
      ? Boolean(local)
      : provider === "cilica"
        ? Boolean(model)
        : provider === "claude_code"
          ? accepted
          : Boolean(model.trim()) &&
            (provider === "anthropic" || Boolean(base_url)) &&
            (!keyed || (shared ? Boolean(share) : Boolean(key.trim())));

  const pickProvider = (next: ProviderKind) => {
    if (busy) return;
    setProvider(next);
    setModel("");
    setName("");
    setKey("");
    setMode("new");
    setModelError(null);
    setKeyError(null);
  };

  const added = (title: string, newId: string, nextAi: AiSettings, note?: string | null) => {
    onDone();
    const standard = nextAi.model_id === newId;
    const description = note ?? (standard ? "It answers in Cilica's panel now." : undefined);
    if (standard) toast.success(title, { description });
    else
      toast.action(title, {
        description,
        action: {
          label: "Make it standard",
          onClick: () => update((s) => ({ ...s, ai: { ...s.ai, model_id: newId } })),
        },
      });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setModelError(null);
    setKeyError(null);

    if (provider === "ollama" && local) {
      // Adds it on the Ollama server Cilica manages, and gives it the small job when nobody can do it.
      const useAs = ai.models.some(canBeSmall) ? "neither" : "small";
      choose.mutate(
        { modelId: local, useAs },
        {
          onSuccess: () =>
            toast.success(`Added ${local}`, { description: `It runs on ${THIS_DEVICE}.` }),
        },
      );
      onDone();
      return;
    }

    if (provider === "cilica") {
      const draft: ModelDraft = { provider, model, base_url: null };
      const next = withNewModel(ai, draft);
      update((s) => ({ ...s, ai: withNewModel(s.ai, draft).ai }));
      const listed = services.models.find((m) => m.id === model)?.display_name ?? model;
      added(`Added ${listed}`, next.id, next.ai);
      return;
    }

    if (provider === "claude_code") {
      const next = withNewModel(ai, CLAUDE_CODE);
      update((s) => ({ ...s, ai: withNewModel(s.ai, CLAUDE_CODE).ai }));
      added("Added Claude Code", next.id, next.ai);
      return;
    }

    const draft: AiModel = {
      id: crypto.randomUUID(),
      provider,
      model: model.trim(),
      base_url,
      name: name.trim() || null,
      key_id: keyed ? (shared ? (share?.keyId ?? null) : newKeyId()) : null,
    };
    if (findSameModel(ai, draft)) {
      setModelError("You already have this model. Open it in the list to change its key.");
      return;
    }
    let note: string | null = null;
    if (keyed && !shared) {
      try {
        const result = await check.mutateAsync({ model: draft, key: key.trim() });
        if (!result.ok) note = result.message;
      } catch (e) {
        setKeyError(toAppError(e).message);
        return;
      }
    }
    const next = withNewModel(ai, draft);
    update((s) => ({ ...s, ai: withNewModel(s.ai, draft).ai }));
    added(`Added ${draft.name ?? suggestedName(provider, draft.model)}`, draft.id, next.ai, note);
  };

  return (
    <>
      <DialogTitle>Add a model</DialogTitle>
      <DialogDescription>
        Pick where it runs, name the model and give it a key. Cilica checks the key before adding
        the model.
      </DialogDescription>
      <form className="nt-ai-add-form" onSubmit={submit}>
        <ChoiceCards
          label="Provider"
          value={provider}
          onChange={pickProvider}
          options={providers.map((p) => ({
            ...p,
            disabled: p.value === "claude_code" && hasClaudeCode,
            description:
              p.value === "claude_code" && hasClaudeCode
                ? "Already in your models."
                : p.description,
          }))}
        />

        {provider === "openai_compat" && (
          <FormField label="Server address" htmlFor={`${id}-server`}>
            <div className="nt-chip-row nt-ai-presets">
              {SERVERS.map((s) => (
                <ChipButton
                  key={s.value}
                  tone={serverPreset(server) === s.value ? "accent" : "neutral"}
                  aria-pressed={serverPreset(server) === s.value}
                  onClick={() => {
                    setServer(s.url);
                    setKeyError(null);
                  }}
                >
                  {s.label}
                </ChipButton>
              ))}
            </div>
            <Field
              id={`${id}-server`}
              type="url"
              fieldClassName="nt-ai-mono-field"
              value={server}
              placeholder="https://your-server.example/v1"
              onChange={(e) => setServer(e.target.value)}
            />
          </FormField>
        )}

        {named && (
          <FormField label="Model" htmlFor={`${id}-model`}>
            {provider === "anthropic" && (
              <div className="nt-chip-row nt-ai-presets">
                {CLAUDE_MODELS.map((m) => (
                  <ChipButton
                    key={m.value}
                    tone={model === m.value ? "accent" : "neutral"}
                    aria-pressed={model === m.value}
                    onClick={() => {
                      setModel(m.value);
                      setModelError(null);
                    }}
                  >
                    {m.label}
                  </ChipButton>
                ))}
              </div>
            )}
            <Field
              id={`${id}-model`}
              fieldClassName="nt-ai-mono-field"
              value={model}
              error={modelError}
              placeholder={
                provider === "anthropic" ? "claude-sonnet-5-5" : `The name as ${who} lists it`
              }
              onChange={(e) => {
                setModel(e.target.value);
                setModelError(null);
              }}
            />
          </FormField>
        )}

        {named && (
          <FormField label="Name in Cilica" htmlFor={`${id}-name`} aside="Optional">
            <Field
              id={`${id}-name`}
              value={name}
              placeholder={
                suggestedName(provider, model) || "Shown in menus and on the model's chip"
              }
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
        )}

        {keyed && (
          <div className="nt-form-field">
            <label className="nt-form-label" htmlFor={`${id}-key`}>
              API key
            </label>
            {choices.length > 0 && (
              <KeyModeSwitch mode={mode} onChange={setMode} newLabel="New key" />
            )}
            {shared ? (
              <>
                <SharedKeyMenu
                  choices={choices}
                  value={share?.modelId ?? ""}
                  onChange={setShareFrom}
                />
                <p className="nt-field-msg">Both use one key. Replace it once and both follow.</p>
              </>
            ) : (
              <>
                <KeyField
                  id={`${id}-key`}
                  value={key}
                  onChange={(v) => {
                    setKey(v);
                    setKeyError(null);
                  }}
                  placeholder={provider === "anthropic" ? "sk-ant-…" : `Paste the key from ${who}`}
                  error={keyError}
                />
                {!keyError && (
                  <p className="nt-field-msg">
                    Saved in your keychain for this model only. Cilica never shows it again.
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {provider === "openai_compat" && !keyed && base_url && (
          <p className="nt-field-msg">This server runs on {THIS_DEVICE}, so it needs no key.</p>
        )}

        {provider === "cilica" && (
          <ServerChoice ai={ai} services={services} value={model} onChange={setModel} />
        )}

        {provider === "ollama" && (
          <LocalChoice ai={ai} value={local} onChange={setLocal} onShowLocal={onShowLocal} />
        )}

        {provider === "claude_code" && (
          <ClaudeCodeChoice accepted={accepted} onAccept={setAccepted} />
        )}

        <DialogActions>
          <Button variant="secondary" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!ready} loading={busy}>
            {provider === "claude_code"
              ? "Use Claude Code"
              : keyed && !shared
                ? "Check key and add"
                : "Add model"}
          </Button>
        </DialogActions>
      </form>
    </>
  );
}

/** The signed-in server's models, each once. */
function ServerChoice({
  ai,
  services,
  value,
  onChange,
}: {
  ai: AiSettings;
  services: ServerServices;
  value: string;
  onChange: (id: string) => void;
}) {
  const added = new Set(ai.models.filter((m) => m.provider === "cilica").map((m) => m.model));
  return (
    <div className="nt-form-field">
      <span className="nt-form-label">Model</span>
      <ChoiceCards
        label="Model"
        layout="list"
        value={value || null}
        onChange={onChange}
        options={services.models.map((m) => ({
          value: m.id,
          label: m.display_name,
          description: m.id,
          disabled: added.has(m.id),
          trailing: added.has(m.id) ? <span className="nt-ai-local-size">Added</span> : undefined,
        }))}
      />
    </div>
  );
}

/** The models downloaded on this computer, or what to do when there are none. */
function LocalChoice({
  ai,
  value,
  onChange,
  onShowLocal,
}: {
  ai: AiSettings;
  value: string | null;
  onChange: (id: string) => void;
  onShowLocal: () => void;
}) {
  const { data: status, isLoading: statusLoading } = useOllamaStatus(true);
  const running = status?.running ?? false;
  const { data: models, isLoading } = useLocalModels(running);
  const downloaded = (models ?? []).filter((m) => m.downloaded);
  const added = new Set(ai.models.filter((m) => m.provider === "ollama").map((m) => m.model));

  if (statusLoading || (running && isLoading)) return <Spinner label="Looking for Ollama" />;
  if (!running || downloaded.length === 0) {
    return (
      <div className="nt-ai-local-empty">
        <p className="nt-field-msg">
          {running
            ? `No models are downloaded yet. Download one under Local models, then add it here.`
            : status?.installed
              ? "Ollama isn't running. Start it from Local models, then add a model here."
              : `Ollama isn't set up on ${THIS_DEVICE} yet. Set it up and download a model under Local models.`}
        </p>
        <Button size="sm" variant="secondary" onClick={onShowLocal}>
          Show local models
        </Button>
      </div>
    );
  }
  return (
    <div className="nt-form-field">
      <span className="nt-form-label">Downloaded models</span>
      <ChoiceCards
        label="Downloaded models"
        layout="list"
        value={value}
        onChange={onChange}
        options={downloaded.map((m) => ({
          value: m.id,
          label: m.name,
          description: m.id,
          disabled: added.has(m.id),
          trailing: (
            <span className="nt-ai-local-size">
              {added.has(m.id) ? "Added" : formatBytes(m.size_mb * 1024 * 1024)}
            </span>
          ),
        }))}
      />
      <p className="nt-field-msg">
        Runs on {THIS_DEVICE}, no key. Download more under{" "}
        <button type="button" className="nt-ai-link" onClick={onShowLocal}>
          Local models
        </button>
        .
      </p>
    </div>
  );
}

/** The Claude Code bridge: the policy warning, whether claude is found, and accepting the risk. */
function ClaudeCodeChoice({
  accepted,
  onAccept,
}: {
  accepted: boolean;
  onAccept: (accepted: boolean) => void;
}) {
  const id = useId();
  const { data: cc } = useClaudeCode(true);
  return (
    <div className="nt-confirm-body nt-ai-cc">
      <p className="nt-policy">
        <Icon icon={ShieldAlert} size="sm" />
        <span>
          Cilica will run your installed <code>claude</code> command to answer, limited to Cilica's
          own tools: no shell and no file edits. Cilica never reads or stores your Claude
          credentials. Anthropic's consumer terms say Free, Pro and Max subscriptions may only be
          used in Claude Code and claude.ai, and subscription access was cut off for third-party
          tools in April 2026. Running it from Cilica may breach those terms and put your account at
          risk. An API key is the supported way.
        </span>
      </p>
      <p className={cc && !cc.installed ? "nt-key-bad" : "nt-faint"}>
        {cc && !cc.installed && <Icon icon={CircleAlert} size="sm" />}
        {cc
          ? cc.installed
            ? `Found claude ${cc.version ?? ""}${cc.signed_in ? ", signed in." : ", not signed in yet."}`
            : `Claude Code is not installed on ${THIS_DEVICE}.`
          : "Looking for Claude Code…"}
      </p>
      <label className="nt-ai-accept" htmlFor={`${id}-accept`}>
        <Checkbox id={`${id}-accept`} checked={accepted} onCheckedChange={onAccept} />
        I've read this and want to use Claude Code anyway
      </label>
    </div>
  );
}
