/**
 * Step 4: where Cilica's language model runs. Anthropic with a key, Ollama on this computer, any
 * OpenAI-compatible server, or the experimental Claude Code bridge. Keys go to the keychain and
 * are checked before they are kept; nothing here changes the provider until it works.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Download, Globe, KeyRound, ShieldAlert, Type } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { qk } from "@/app/queryKeys";
import { useStandardModel } from "@/features/assistant/hooks";
import { useChooseCilicaAssistant, useServerServices } from "@/features/services/hooks";
import { isOffered, serviceProblem } from "@/features/services/offers";
import { useSettings, useUpdateSettings } from "@/features/settings/hooks";
import {
  OLLAMA_APP,
  OLLAMA_PREFIX,
  useClaudeCode,
  useDownloads,
  useLocalModelActions,
  useLocalModels,
  useOllamaStatus,
  useProviderKey,
} from "@/features/settings/system";
import { api, toAppError } from "@/ipc/client";
import type { AiModel, ProviderKind, Settings } from "@/ipc/types";
import { CLAUDE_CODE, withStandard } from "@/lib/aiModels";
import {
  Button,
  Chip,
  Field,
  Icon,
  Progress,
  SetupCard,
  SetupChoice,
  SetupChoices,
  SetupField,
  SetupFieldRow,
  SetupFields,
  SetupNote,
  SetupStep,
  SetupWarning,
} from "@/ui";
import { fraction, type StepProps, THIS_DEVICE } from "./shared";

/** Anthropic's defaults: Sonnet as the standard model, Haiku for small tasks. */
function withAnthropic(ai: Settings["ai"]): Settings["ai"] {
  const claude = (model: string) => ({ provider: "anthropic", model, base_url: null }) as const;
  const small = withStandard(ai, claude("claude-haiku-5-5"), true);
  return withStandard(small, claude("claude-sonnet-5-5"));
}

type Result = { ok: boolean; message: string } | null;

function Message({ result }: { result: Result }) {
  if (!result) return null;
  return (
    <p className={result.ok ? "nt-key-ok" : "nt-key-bad"} role="status">
      <Icon icon={result.ok ? Check : CircleAlert} size="sm" />
      {result.message}
    </p>
  );
}

/** The host of a web address, or null when it is not one. */
export function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.host : null;
  } catch {
    return null;
  }
}

export function ModelStep({ status, skipped, onNext, onReopen }: StepProps) {
  const { data: settings } = useSettings();
  // The standard model is the one this step sets up.
  const current = settings?.ai.models.find((m) => m.id === settings.ai.model_id);
  const [choice, setChoice] = useState<ProviderKind>(current?.provider ?? "anthropic");
  const standard = useStandardModel();
  const downloads = useDownloads((s) => s.downloads);
  const { data: localModels } = useLocalModels(current?.provider === "ollama");
  const services = useServerServices();
  const offersCilica = current?.provider === "cilica" || isOffered(services.ai);

  const ready = Boolean(standard?.ready);
  const pulling =
    current?.provider === "ollama" ? downloads[OLLAMA_PREFIX + current.model] : undefined;
  // Ollama and Claude Code count as set up once chosen: a model may still be downloading.
  const configured = ready || current?.provider === "ollama" || current?.provider === "claude_code";
  const localName = localModels?.find((m) => m.id === current?.model)?.name ?? current?.model;

  const summary = !configured
    ? "Skipped. Summaries wait until you add a model"
    : current?.provider === "cilica"
      ? `Cilica's own models from ${services.server ?? "your server"}`
      : current?.provider === "anthropic"
        ? "Anthropic connected · key in your keychain"
        : current?.provider === "openai_compat"
          ? `Connected to ${hostOf(current.base_url ?? "") ?? "your server"}`
          : current?.provider === "ollama"
            ? pulling
              ? `Ollama · downloading ${localName} ${Math.round((fraction(pulling) ?? 0) * 100)}%`
              : `Ollama with ${localName}`
            : "Claude Code connected";

  return (
    <SetupStep
      id="model"
      status={status}
      title="Connect Cilica to a model"
      summary={summary}
      skipped={skipped && !configured}
      onReopen={onReopen}
      onSkip={() => onNext(!configured)}
      description="Summaries and the assistant need a language model. Choose where it runs."
      actions={
        <Button variant={configured ? "primary" : "secondary"} onClick={() => onNext(!configured)}>
          {configured ? "Continue" : "Skip for now"}
        </Button>
      }
    >
      <SetupChoices label="Model provider">
        {offersCilica && (
          <SetupChoice
            title="Cilica"
            badge={<Chip tone="accent">In your plan</Chip>}
            description={`Models from ${services.server ?? "your server"}. No key.`}
            checked={choice === "cilica"}
            onSelect={() => setChoice("cilica")}
          />
        )}
        <SetupChoice
          title="Anthropic"
          description="Claude, with your API key."
          checked={choice === "anthropic"}
          onSelect={() => setChoice("anthropic")}
        />
        <SetupChoice
          title="Ollama"
          badge={<Chip>Runs locally</Chip>}
          description={`Nothing leaves ${THIS_DEVICE}.`}
          checked={choice === "ollama"}
          onSelect={() => setChoice("ollama")}
        />
        <SetupChoice
          title="OpenAI-compatible"
          description="Any server with that API."
          checked={choice === "openai_compat"}
          onSelect={() => setChoice("openai_compat")}
        />
        <SetupChoice
          title="Claude Code"
          badge={<Chip tone="warning">Experimental</Chip>}
          description="Uses the claude command."
          checked={choice === "claude_code"}
          onSelect={() => setChoice("claude_code")}
        />
      </SetupChoices>
      {choice === "cilica" && <CilicaModels active={current?.provider === "cilica"} />}
      {settings && choice === "anthropic" && <AnthropicKey settings={settings} />}
      {settings && choice === "openai_compat" && (
        <OpenAiServer
          settings={settings}
          current={current?.provider === "openai_compat" ? current : null}
        />
      )}
      {choice === "ollama" && (
        <OllamaSetup activeModel={current?.provider === "ollama" ? current.model : null} />
      )}
      {choice === "claude_code" && <ClaudeCodeSetup active={current?.provider === "claude_code"} />}
    </SetupStep>
  );
}

/** Cilica's own models from the signed-in server: in use, or one click (the person's choice). */
function CilicaModels({ active }: { active: boolean }) {
  const services = useServerServices();
  const choose = useChooseCilicaAssistant();
  const problem = serviceProblem(services.ai, "Cilica's own models");
  return (
    <SetupCard
      title="Cilica's own models"
      badge={
        active && (
          <Chip tone="success" icon={Check}>
            In use
          </Chip>
        )
      }
      description={
        problem ??
        `${services.models.map((m) => m.display_name).join(", ")}, through ${services.server ?? "your server"}. Usage counts toward your plan; your own key or a local model stays available in Settings › AI.`
      }
      action={
        !active &&
        !problem && (
          <Button variant="primary" loading={choose.isPending} onClick={() => choose.mutate(null)}>
            Use them
          </Button>
        )
      }
    />
  );
}

/** Save the AI settings now (not optimistically), once the key they need is known to work. */
function useSaveAi() {
  const queryClient = useQueryClient();
  return async (settings: Settings, ai: Settings["ai"]) => {
    const saved = await api.updateSettings({ ...settings, ai });
    queryClient.setQueryData(qk.settings, saved);
    return saved;
  };
}

function KeyField({
  id,
  value,
  placeholder,
  onChange,
  onSubmit,
  button,
}: {
  id: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  button: ReactNode;
}) {
  return (
    <SetupFieldRow>
      <Field
        id={id}
        type="password"
        icon={KeyRound}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      {button}
    </SetupFieldRow>
  );
}

function AnthropicKey({ settings }: { settings: Settings }) {
  const id = useId();
  const { save } = useProviderKey();
  const saveAi = useSaveAi();
  const [key, setKey] = useState("");
  const [result, setResult] = useState<Result>(null);
  const submit = () => {
    const trimmed = key.trim();
    if (!trimmed || save.isPending) return;
    setResult(null);
    save.mutate(
      { kind: "anthropic", base_url: null, key: trimmed },
      {
        onSuccess: (check) => {
          setKey("");
          setResult(check);
          void saveAi(settings, withAnthropic(settings.ai));
        },
        onError: (error) => setResult({ ok: false, message: toAppError(error).message }),
      },
    );
  };
  return (
    <SetupFields>
      <SetupField label="API key" htmlFor={id}>
        <KeyField
          id={id}
          value={key}
          placeholder="sk-ant-…"
          onChange={setKey}
          onSubmit={submit}
          button={
            <Button
              variant="primary"
              disabled={!key.trim()}
              loading={save.isPending}
              onClick={submit}
            >
              Save key
            </Button>
          }
        />
      </SetupField>
      <Message result={result} />
      <SetupNote>The key goes into your keychain and is never shown again.</SetupNote>
    </SetupFields>
  );
}

function OpenAiServer({ settings, current }: { settings: Settings; current: AiModel | null }) {
  const urlId = useId();
  const modelId = useId();
  const keyId = useId();
  const { save } = useProviderKey();
  const saveAi = useSaveAi();
  const [url, setUrl] = useState(current?.base_url ?? "");
  const [model, setModel] = useState(current?.model ?? "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>(null);
  const filled = Boolean(url.trim() && model.trim() && key.trim());

  const connect = async () => {
    if (!filled || busy) return;
    const host = hostOf(url);
    if (!host) {
      setResult({
        ok: false,
        message: "That is not a web address. It should start with https://.",
      });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const server = { provider: "openai_compat", base_url: url.trim() } as const;
      const check = await save.mutateAsync({ kind: server.provider, ...server, key: key.trim() });
      await saveAi(settings, withStandard(settings.ai, { ...server, model: model.trim() }, true));
      setKey("");
      setResult(
        check.ok
          ? { ok: true, message: `Connected to ${host}. The key is saved in your keychain.` }
          : check,
      );
    } catch (error) {
      setResult({ ok: false, message: toAppError(error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SetupFields>
      <SetupField label="Server address" htmlFor={urlId}>
        <Field
          id={urlId}
          type="url"
          icon={Globe}
          value={url}
          placeholder="https://api.example.com/v1"
          autoComplete="off"
          onChange={(e) => setUrl(e.target.value)}
        />
      </SetupField>
      <SetupField label="Model" htmlFor={modelId}>
        <Field
          id={modelId}
          icon={Type}
          value={model}
          placeholder="The model's name, as your server lists it"
          autoComplete="off"
          onChange={(e) => setModel(e.target.value)}
        />
      </SetupField>
      <SetupField label="API key" htmlFor={keyId}>
        <KeyField
          id={keyId}
          value={key}
          placeholder="Paste your key"
          onChange={setKey}
          onSubmit={() => void connect()}
          button={
            <Button
              variant="primary"
              disabled={!filled}
              loading={busy}
              onClick={() => void connect()}
            >
              Connect
            </Button>
          }
        />
      </SetupField>
      <Message result={result} />
      <SetupNote>
        Works with OpenAI, OpenRouter, LM Studio and other servers that use the OpenAI API. The key
        goes into your keychain.
      </SetupNote>
    </SetupFields>
  );
}

function OllamaSetup({ activeModel }: { activeModel: string | null }) {
  const { data: status, isLoading } = useOllamaStatus(true);
  const running = status?.running ?? false;
  const { data: models } = useLocalModels(running);
  const downloads = useDownloads((s) => s.downloads);
  const { setUp, pull, choose } = useLocalModelActions();
  const install = downloads[OLLAMA_APP];

  if (isLoading) return <SetupNote>Looking for Ollama…</SetupNote>;

  if (!running) {
    return (
      <SetupCard
        title="Ollama"
        description={
          install?.error
            ? `${install.error} Try again, or install Ollama yourself from ollama.com.`
            : status?.installed
              ? "Ollama is installed but not running. Cilica can start it."
              : `Cilica downloads Ollama, then a model that fits ${THIS_DEVICE}.`
        }
        progress={
          install &&
          !install.error && <Progress value={fraction(install)} label="Setting up Ollama" />
        }
        action={
          !install || install.error ? (
            <Button variant="primary" onClick={() => setUp.mutate()}>
              {install?.error ? "Try again" : status?.installed ? "Start Ollama" : "Set up Ollama"}
            </Button>
          ) : null
        }
      />
    );
  }

  const model = models?.find((m) => m.recommended) ?? models?.[0];
  if (!model) return <SetupNote>Loading the models Cilica can use…</SetupNote>;
  const progress = downloads[OLLAMA_PREFIX + model.id];
  const inUse = activeModel === model.id;
  return (
    <SetupCard
      title={model.name}
      badge={<Chip tone="accent">Recommended</Chip>}
      description={`${model.description} ${(model.size_mb / 1024).toFixed(1)} GB, needs ${model.min_ram_gb} GB of memory.`}
      progress={
        progress &&
        !progress.error && (
          <Progress value={fraction(progress)} label={`Downloading ${model.name}`} />
        )
      }
      action={
        progress && !progress.error ? null : inUse && model.downloaded ? (
          <Chip tone="success" icon={Check}>
            In use
          </Chip>
        ) : model.downloaded ? (
          <Button
            variant="primary"
            onClick={() => choose.mutate({ modelId: model.id, useAs: "both" })}
          >
            Use it
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={Download}
            iconMotion="up"
            onClick={() => {
              pull.mutate(model.id);
              choose.mutate({ modelId: model.id, useAs: "both" });
            }}
          >
            {progress?.error ? "Try again" : "Download"}
          </Button>
        )
      }
    />
  );
}

function ClaudeCodeSetup({ active }: { active: boolean }) {
  const { data: cc, isLoading, refetch, isFetching } = useClaudeCode(true);
  const { update } = useUpdateSettings();
  const found = Boolean(cc?.installed);
  return (
    <>
      <SetupCard
        title={found ? "Found the claude command" : "Claude Code"}
        description={
          isLoading
            ? `Looking for claude on ${THIS_DEVICE}…`
            : !cc?.installed
              ? "Claude Code is not installed. Install it and sign in, then check again."
              : !cc.signed_in
                ? `Found claude ${cc.version ?? ""}, but it is not signed in. Run claude in a terminal and sign in.`
                : `Found claude ${cc.version ?? ""}, signed in. Cilica never reads or stores its credentials.`
        }
        action={
          active ? (
            <Chip tone="success" icon={Check}>
              In use
            </Chip>
          ) : found ? (
            <Button
              variant="primary"
              onClick={() => update((s) => ({ ...s, ai: withStandard(s.ai, CLAUDE_CODE) }))}
            >
              Use Claude Code
            </Button>
          ) : (
            <Button variant="secondary" loading={isFetching} onClick={() => void refetch()}>
              Check again
            </Button>
          )
        }
      />
      <SetupWarning icon={ShieldAlert}>
        Anthropic's consumer terms say Free, Pro and Max subscriptions may only be used in Claude
        Code and claude.ai. Running it from Cilica may breach those terms and put your account at
        risk. An API key is the supported way.
      </SetupWarning>
    </>
  );
}
