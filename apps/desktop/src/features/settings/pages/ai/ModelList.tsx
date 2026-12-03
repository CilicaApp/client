/**
 * Settings › AI › Models: every model you added, with who serves it, which key it reads and
 * whether it can answer. A row opens in place to rename the model, change it or its server,
 * replace or share its key, check it again or remove it. The plus button adds one.
 */
import { useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { THIS_DEVICE } from "@/app/platform";
import { qk } from "@/app/queryKeys";
import { useAiModels } from "@/features/assistant/hooks";
import { toAppError } from "@/ipc/client";
import type { AiModel, AiModelStatus, AiSettings } from "@/ipc/types";
import {
  keyChoices,
  keyIdAfterSave,
  keyLeftUnused,
  needsKey,
  suggestedName,
  withModelChanged,
  withModelRestored,
  withoutModel,
} from "@/lib/aiModels";
import { toast } from "@/lib/toast";
import {
  Button,
  Checkbox,
  Chip,
  Collapse,
  Field,
  FormField,
  Icon,
  IconButton,
  SettingsGroup,
  Spinner,
  Tooltip,
} from "@/ui";
import { useUpdateSettings } from "../../hooks";
import { useModelKey } from "../../system";
import { KeyField, type KeyMode, KeyModeSwitch, SharedKeyMenu } from "./KeyField";
import { keyLine, modelIcon } from "./providers";

export function ModelsGroup({ ai, onAdd }: { ai: AiSettings; onAdd: () => void }) {
  const { data: statuses, error, isFetching } = useAiModels();
  const { update } = useUpdateSettings();
  const { clear } = useModelKey();
  const [openId, setOpenId] = useState<string | null>(null);
  const statusOf = (id: string) => statuses?.find((s) => s.id === id);
  const nameOf = (id: string) => {
    const model = ai.models.find((m) => m.id === id);
    return statusOf(id)?.name ?? (model ? storedName(model) : "another model");
  };

  const remove = (model: AiModel) => {
    const before = ai;
    const after = withoutModel(ai, model.id);
    if (!after) return;
    const status = statusOf(model.id);
    const name = nameOf(model.id);
    setOpenId(null);
    update((s) => ({ ...s, ai: withoutModel(s.ai, model.id) ?? s.ai }));
    let undone = false;
    const moved =
      before.model_id === model.id
        ? ` ${nameOf(after.model_id)} is now the standard model.`
        : before.small_model_id === model.id && after.small_model_id !== before.small_model_id
          ? ` ${nameOf(after.small_model_id)} is now the small model.`
          : "";
    toast.undo(`Removed ${name}.${moved}`, {
      onUndo: () => {
        undone = true;
        update((s) => ({ ...s, ai: withModelRestored(s.ai, before, model) }));
      },
      // The key leaves the keychain once Undo is gone, and only when no model left reads it.
      onDismiss: () => {
        if (!undone && keyLeftUnused(status, after.models)) clear.mutate(model);
      },
    });
  };

  return (
    <SettingsGroup
      id="models"
      title="Models"
      count={ai.models.length || undefined}
      action={<IconButton icon={Plus} iconMotion="plus" label="Add a model" onClick={onAdd} />}
      footer={
        ai.models.length > 0 &&
        "Each model keeps its own key in your keychain, or shares one with another model from the same provider."
      }
      bare={ai.models.length === 0}
    >
      {ai.models.length === 0 ? (
        <div className="nt-card nt-ai-empty">
          <p className="nt-ai-empty-title">No models yet</p>
          <p className="nt-ai-empty-text">
            Add one so Cilica can answer, write meeting notes and summarise what you change.
          </p>
          <Button variant="primary" icon={Plus} iconMotion="plus" onClick={onAdd}>
            Add a model
          </Button>
        </div>
      ) : (
        ai.models.map((model) => (
          <ModelRow
            key={model.id}
            ai={ai}
            model={model}
            status={statusOf(model.id)}
            statuses={statuses}
            checkFailed={Boolean(error)}
            checking={isFetching}
            open={openId === model.id}
            onToggle={() => setOpenId(openId === model.id ? null : model.id)}
            onClose={() => setOpenId(null)}
            onRemove={() => remove(model)}
            nameOf={nameOf}
          />
        ))
      )}
    </SettingsGroup>
  );
}

/** A model before its status arrives: the name as stored. */
function storedName(model: AiModel): string {
  return model.name?.trim() || (model.provider === "claude_code" ? "Claude Code" : model.model);
}

function ModelRow({
  ai,
  model,
  status,
  statuses,
  checkFailed,
  checking,
  open,
  onToggle,
  onClose,
  onRemove,
  nameOf,
}: {
  ai: AiSettings;
  model: AiModel;
  status: AiModelStatus | undefined;
  statuses: AiModelStatus[] | undefined;
  checkFailed: boolean;
  checking: boolean;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onRemove: () => void;
  nameOf: (id: string) => string;
}) {
  const panelId = useId();
  // A new editor each time the row opens, so nothing typed before carries over.
  const [opened, setOpened] = useState(0);
  const name = status?.name ?? storedName(model);
  const standard = model.id === ai.model_id;
  const small = model.id === ai.small_model_id;

  return (
    <div className="nt-ai-model" data-open={open || undefined}>
      <button
        type="button"
        className="nt-ai-model-head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          if (!open) setOpened((n) => n + 1);
          onToggle();
        }}
      >
        <Icon icon={modelIcon(model)} className="nt-ai-model-glyph" />
        <span className="nt-ai-model-text">
          <span className="nt-ai-model-name">
            <span className="nt-ai-model-title">{name}</span>
            {standard && <Chip tone="accent">Standard</Chip>}
            {small && <Chip>Small</Chip>}
            {model.provider === "claude_code" && (
              <Chip tone="warning" icon={ShieldAlert}>
                Experimental
              </Chip>
            )}
          </span>
          {/* Open, the editor shows the problem, so the head goes back to what the model is. */}
          {status?.problem && !open ? (
            <span className="nt-ai-model-meta nt-key-bad">
              <Icon icon={CircleAlert} size="sm" />
              {status.problem}
            </span>
          ) : (
            <span className="nt-ai-model-meta">
              {status ? (
                <>
                  {status.provider_name}
                  {status.on_device && model.provider === "ollama" && `, on ${THIS_DEVICE}`}
                  {model.model && (
                    <>
                      <span className="nt-ai-sep" aria-hidden>
                        ·
                      </span>
                      <span className="nt-ai-mono">{model.model}</span>
                    </>
                  )}
                  <span className="nt-ai-sep" aria-hidden>
                    ·
                  </span>
                  {keyLine(status, nameOf)}
                </>
              ) : checkFailed ? (
                "Cilica could not check this model. Try again in a moment."
              ) : (
                model.model
              )}
            </span>
          )}
        </span>
        <span className="nt-ai-model-side">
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
          <Icon icon={ChevronDown} size="sm" className="nt-ai-model-chevron" />
        </span>
      </button>
      <Collapse open={open} id={panelId}>
        <ModelEditor
          key={opened}
          ai={ai}
          model={model}
          status={status}
          statuses={statuses}
          checking={checking}
          onClose={onClose}
          onRemove={onRemove}
          nameOf={nameOf}
        />
      </Collapse>
    </div>
  );
}

/** The row opened: its fields, its key and what you can do with it. */
function ModelEditor({
  ai,
  model,
  status,
  statuses,
  checking,
  onClose,
  onRemove,
  nameOf,
}: {
  ai: AiSettings;
  model: AiModel;
  status: AiModelStatus | undefined;
  statuses: AiModelStatus[] | undefined;
  checking: boolean;
  onClose: () => void;
  onRemove: () => void;
  nameOf: (id: string) => string;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const { update } = useUpdateSettings();
  const { check } = useModelKey();
  const [name, setName] = useState(model.name ?? "");
  const [modelId, setModelId] = useState(model.model);
  const [server, setServer] = useState(model.base_url ?? "");
  const [mode, setMode] = useState<KeyMode>("new");
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [onlyThis, setOnlyThis] = useState(false);
  const choices = keyChoices(ai.models, statuses, model.provider, server.trim() || null, model.id);
  const [shareFrom, setShareFrom] = useState(choices[0]?.modelId ?? "");
  const [error, setError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);

  const named = model.provider === "anthropic" || model.provider === "openai_compat";
  const keyed = needsKey(model.provider, server);
  const serverMoved =
    model.provider === "openai_compat" && server.trim() !== (model.base_url ?? "");
  // A key the model already has. Moving an OpenAI-compatible model to another server leaves
  // the key behind, unless it is one of the model's own.
  const hasKey = Boolean(status?.has_key) && !(serverMoved && !model.key_id);
  const shared = mode === "shared" && choices.length > 0;
  const askKey = keyed && !shared && (replacing || !hasKey);
  const others = (status?.shares_key_with ?? []).map(nameOf);
  const busy = check.isPending;
  const only = ai.models.length === 1;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setKeyError(null);
    if (named && !modelId.trim()) return setError("Name the model as your provider lists it.");
    if (model.provider === "openai_compat" && !server.trim())
      return setError("Add the server address, then save.");
    if (askKey && !key.trim())
      return setKeyError("Paste a key for this model, or use a saved one.");

    const key_id = keyIdAfterSave(model.key_id, {
      share: keyed && shared ? (choices.find((c) => c.modelId === shareFrom) ?? null) : null,
      newKey: askKey,
      onlyThis,
      serverMoved,
      hadKey: Boolean(status?.has_key),
    });
    const next: AiModel = {
      ...model,
      name: name.trim() || null,
      model: named ? modelId.trim() : model.model,
      base_url: model.provider === "openai_compat" ? server.trim() || null : model.base_url,
      key_id,
    };

    let note: string | null = null;
    if (askKey) {
      try {
        const result = await check.mutateAsync({ model: next, key: key.trim() });
        if (!result.ok) note = result.message;
      } catch (e) {
        return setKeyError(toAppError(e).message);
      }
    }
    update((s) => ({ ...s, ai: withModelChanged(s.ai, model.id, next) }));
    onClose();
    const title = `Saved ${next.name ?? status?.name ?? storedName(next)}`;
    if (note) toast(title, { description: note });
    else toast.success(title);
  };

  return (
    <form className="nt-ai-edit" onSubmit={save}>
      {status?.problem && (
        <p className="nt-ai-problem" role="status">
          <Icon icon={CircleAlert} size="sm" />
          {status.problem}
        </p>
      )}
      <div className="nt-ai-fields">
        <FormField label="Name in Cilica" htmlFor={`${id}-name`} aside="Optional">
          <Field
            id={`${id}-name`}
            value={name}
            placeholder={status?.name ?? suggestedName(model.provider, model.model)}
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>
        {named && (
          <FormField label="Model" htmlFor={`${id}-model`}>
            <Field
              id={`${id}-model`}
              fieldClassName="nt-ai-mono-field"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            />
          </FormField>
        )}
        {model.provider === "openai_compat" && (
          <FormField label="Server address" htmlFor={`${id}-server`} className="nt-ai-span">
            <Field
              id={`${id}-server`}
              type="url"
              fieldClassName="nt-ai-mono-field"
              value={server}
              onChange={(e) => setServer(e.target.value)}
            />
          </FormField>
        )}
        {keyed && (
          <div className="nt-form-field nt-ai-span">
            <span className="nt-form-label">API key</span>
            {choices.length > 0 && (
              <KeyModeSwitch mode={mode} onChange={setMode} newLabel="Its own key" />
            )}
            {shared ? (
              <SharedKeyMenu choices={choices} value={shareFrom} onChange={setShareFrom} />
            ) : askKey ? (
              <>
                <span className="nt-ai-key-row">
                  <KeyField
                    id={`${id}-key`}
                    value={key}
                    onChange={(v) => {
                      setKey(v);
                      setKeyError(null);
                    }}
                    placeholder={hasKey ? "Paste the new key" : "Paste your API key"}
                    error={keyError}
                    autoFocus={replacing}
                  />
                  {replacing && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setReplacing(false);
                        setKey("");
                        setKeyError(null);
                      }}
                    >
                      Keep current
                    </Button>
                  )}
                </span>
                {replacing && others.length > 0 && (
                  <label className="nt-ai-accept" htmlFor={`${id}-only`}>
                    <Checkbox id={`${id}-only`} checked={onlyThis} onCheckedChange={setOnlyThis} />
                    Use the new key for this model only, not for {others.join(" and ")}
                  </label>
                )}
                {!keyError && (
                  <p className="nt-field-msg">
                    {replacing && others.length > 0 && !onlyThis
                      ? `Replaces the key for ${others.join(" and ")} too.`
                      : "Saved in your keychain for this model. Cilica never shows it again."}
                  </p>
                )}
              </>
            ) : (
              <>
                <span className="nt-ai-saved-key">
                  <span className="nt-ai-saved-key-text">
                    {status?.key_hint
                      ? `Saved in your keychain, ending ${status.key_hint}`
                      : "Saved in your keychain"}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
                    Replace key
                  </Button>
                </span>
                {others.length > 0 && (
                  <p className="nt-field-msg">
                    {others.join(" and ")} {others.length > 1 ? "use" : "uses"} this key too.
                  </p>
                )}
              </>
            )}
          </div>
        )}
        {model.provider === "ollama" && (
          <p className="nt-field-msg nt-ai-span">
            Runs on {THIS_DEVICE}. Nothing you send it leaves the machine.
          </p>
        )}
        {model.provider === "cilica" && (
          <p className="nt-field-msg nt-ai-span">
            From your Cilica server, in your plan. No key needed.
          </p>
        )}
        {model.provider === "claude_code" && (
          <p className="nt-field-msg nt-ai-span">
            Answers through your installed claude command, limited to Cilica's own tools. Using a
            subscription this way may breach Anthropic's terms.
          </p>
        )}
      </div>
      {error && (
        <p className="nt-key-bad nt-ai-error" role="alert">
          <Icon icon={CircleAlert} size="sm" />
          {error}
        </p>
      )}
      <div className="nt-ai-edit-actions">
        <Tooltip label="Add another model before removing this one" enabled={only} side="top">
          <span>
            <Button
              size="sm"
              variant="danger"
              icon={Trash2}
              iconMotion="trash"
              disabled={only}
              onClick={onRemove}
            >
              Remove
            </Button>
          </span>
        </Tooltip>
        <span className="nt-ai-grow" />
        <Button
          size="sm"
          variant="ghost"
          icon={RefreshCw}
          loading={checking}
          onClick={() => void queryClient.invalidateQueries({ queryKey: qk.aiModels })}
        >
          Check again
        </Button>
        <Button size="sm" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}
