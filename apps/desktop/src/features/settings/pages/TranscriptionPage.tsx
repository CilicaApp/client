/**
 * Settings › Transcription: where speech is turned into text (a Whisper model on this computer,
 * a cloud service with the person's own key, or Cilica Cloud through the signed-in server when
 * the plan includes it), the careful pass after the meeting, who labels speakers live (and with
 * which voice model), and the spoken language.
 */
import { Check, CircleAlert, Cloud, Download, Laptop, Trash2, UserX, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { tweens } from "@/app/motion";
import { openInBrowser } from "@/features/account/hooks";
import { KeptOnThisComputer } from "@/features/achievements/KeptOnThisComputer";
import { useChooseCilicaTranscription, useServerServices } from "@/features/services/hooks";
import {
  isOffered,
  relayConsent,
  relayHint,
  relayProvider,
  type ServerServices,
  serviceProblem,
  transcriptionUsage,
} from "@/features/services/offers";
import { toAppError } from "@/ipc/client";
import type {
  SpeakerModel,
  SpeakerSource,
  SttEngine,
  SttModel,
  TranscriptionService,
} from "@/ipc/types";
import {
  Button,
  Chip,
  DialogActions,
  DialogDescription,
  DialogRoot,
  DialogSurface,
  DialogTitle,
  Icon,
  IconButton,
  Progress,
  SegmentedControl,
  SelectMenu,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SkeletonText,
  Spinner,
  Switch,
  Tooltip,
} from "@/ui";
import { KeyRow, TextSetting } from "../fields";
import { useSettings, useUpdateSettings } from "../hooks";
import {
  CLOUD_PROVIDERS,
  type CloudEngine,
  firstWordsLabel,
  hasLiveSpeakers,
  providerName,
  speakerAdvice,
  speakerLabels,
  speakerSourceHint,
} from "../speech";
import {
  type Download as DownloadState,
  formatBytes,
  useDownloads,
  useHardwareProfile,
  useModelActions,
  useSpeakerModelActions,
  useSpeakerModels,
  useSttModels,
  useSttProviderKey,
  useSttProviderStatus,
  useTranscriptionTest,
} from "../system";

export const LANGUAGES = [
  { value: "auto", label: "Detect automatically" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "sv", label: "Swedish" },
  { value: "da", label: "Danish" },
  { value: "no", label: "Norwegian" },
  { value: "fi", label: "Finnish" },
  { value: "pl", label: "Polish" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
  { value: "zh", label: "Chinese" },
] as const;

/** The model the careful pass after the meeting uses. */
const REFINE_MODEL = "large-v3-turbo-q5_0";

type Where = "local" | "cloud";

export function TranscriptionPage() {
  const { data: settings } = useSettings();
  const { patch } = useUpdateSettings();
  const { data: models, isLoading } = useSttModels();
  const { data: hardware } = useHardwareProfile();
  const downloads = useDownloads((s) => s.downloads);
  const [confirming, setConfirming] = useState<CloudEngine | null>(null);
  const services = useServerServices();
  const chooseCilica = useChooseCilicaTranscription();
  if (!settings) return null;
  const t = settings.transcription;
  const cilica = t.engine === "cilica_cloud";
  // Cilica Cloud is the first cloud choice when the plan includes it
  const cilicaOnPlan = services.transcription.kind === "available";
  const where: Where = t.engine === "whisper_local" ? "local" : "cloud";
  const active = models?.find((m) => m.id === t.model_id);
  const englishOnly = where === "local" && active ? !active.multilingual : false;
  const refineModel = models?.find((m) => m.id === REFINE_MODEL);

  const chooseWhere = (next: Where) => {
    if (next === where) return;
    if (next === "local") patch("transcription", { engine: "whisper_local" });
    else setConfirming(cilicaOnPlan ? "cilica_cloud" : "soniox");
  };
  const chooseCloud = (engine: CloudEngine) => {
    setConfirming(null);
    if (engine === "cilica_cloud") chooseCilica.mutate();
    else patch("transcription", { engine });
  };

  return (
    <SettingsPage
      title="Transcription"
      description={
        where === "local"
          ? "Speech is turned into text on this computer. Audio never leaves it."
          : cilica
            ? `Speech is sent through ${services.server ?? "your Cilica server"} to ${relayProvider(t.cloud.relay)} to be turned into text. Recordings and notes stay on this computer.`
            : `Speech is sent to ${providerName(t.engine)} to be turned into text, with your own key. Recordings and notes stay on this computer.`
      }
    >
      <KeptOnThisComputer />
      <SettingsGroup
        title="Live transcription"
        footer={
          where === "local"
            ? cilicaOnPlan
              ? "Cilica Cloud is included in your plan: choose Cloud service to use it. Models on this computer stay available."
              : hardware?.suggest_cloud
                ? "This computer may struggle to keep up with a live transcript. A cloud service gives better results for a few dollars a month."
                : "Larger models are more accurate and slower. Models download once and work offline."
            : cilica
              ? "Included in your plan. Transcribing on this computer stays available whenever you want it."
              : "You pay the service directly. Prices are approximate; check the service's own pricing."
        }
      >
        <SettingsRow
          label="Transcribe on"
          description={
            where === "local"
              ? "Private and free. Quality depends on this computer."
              : "Better live text on any computer. Audio goes to the service you pick."
          }
          control={
            <SegmentedControl<Where>
              label="Where speech is transcribed"
              value={where}
              onChange={chooseWhere}
              options={[
                { value: "local", label: "This computer", icon: Laptop },
                { value: "cloud", label: "Cloud service", icon: Cloud },
              ]}
            />
          }
        />
        {where === "local" ? (
          isLoading || !models ? (
            <div className="nt-settings-row">
              <SkeletonText lines={3} />
            </div>
          ) : (
            models.map((model) => (
              <ModelRow
                key={model.id}
                model={model}
                active={model.id === t.model_id}
                download={downloads[model.id]}
                onUse={() =>
                  patch("transcription", { model_id: model.id, engine: "whisper_local" })
                }
              />
            ))
          )
        ) : (
          <CloudSettings
            engine={t.engine as CloudEngine}
            services={services}
            relay={t.cloud.relay}
            baseUrl={t.cloud.base_url ?? ""}
            model={t.cloud.model ?? ""}
            onProvider={(engine) => setConfirming(engine)}
            onBaseUrl={(v) =>
              patch("transcription", { cloud: { ...t.cloud, base_url: v.trim() || null } })
            }
            onModel={(v) =>
              patch("transcription", { cloud: { ...t.cloud, model: v.trim() || null } })
            }
          />
        )}
      </SettingsGroup>

      {/* A cloud service's transcript is kept as it is: no second pass on this computer. */}
      {where === "local" && (
        <SettingsGroup title="After the meeting">
          <RefineRow
            on={t.refine_after_meeting}
            model={refineModel}
            download={refineModel ? downloads[refineModel.id] : undefined}
            onChange={(on) => patch("transcription", { refine_after_meeting: on })}
          />
        </SettingsGroup>
      )}

      <SpeakersGroup
        engine={t.engine}
        relay={t.cloud.relay}
        source={speakerLabels(t.speaker_source, t.engine, t.cloud.relay)}
        modelId={t.speaker_model}
        comfortable={hardware?.local_speakers ?? true}
        recognise={t.recognise_voices}
        downloads={downloads}
        onSource={(source) => patch("transcription", { speaker_source: source })}
        onRecognise={(on) => patch("transcription", { recognise_voices: on })}
      />

      <SettingsGroup title="Language">
        <SettingsRow
          label="Spoken language"
          description={
            englishOnly
              ? "The model in use only transcribes English. Choose a multilingual model for other languages."
              : "Detecting works for most meetings. Pick one if a meeting mixes languages."
          }
          control={
            <SelectMenu
              label="Spoken language"
              value={t.language ?? "auto"}
              options={LANGUAGES}
              disabled={englishOnly}
              onChange={(v) => patch("transcription", { language: v === "auto" ? null : v })}
            />
          }
        />
      </SettingsGroup>

      <CloudConsentDialog
        engine={confirming}
        services={services}
        fromCloud={where === "cloud"}
        onCancel={() => setConfirming(null)}
        onConfirm={chooseCloud}
      />
    </SettingsPage>
  );
}

/**
 * Who labels speakers live: Cilica on this computer (with a choice of voice model), the
 * transcription service where it can, or nobody. Recommends this computer only where it keeps
 * up comfortably.
 */
function SpeakersGroup({
  engine,
  relay,
  source,
  modelId,
  comfortable,
  recognise,
  downloads,
  onSource,
  onRecognise,
}: {
  engine: SttEngine;
  /** Cilica Cloud's service behind the server. */
  relay: TranscriptionService | null;
  /** What actually labels speakers (the service only where it can). */
  source: SpeakerSource;
  modelId: string;
  /** This computer tells speakers apart comfortably while it records. */
  comfortable: boolean;
  recognise: boolean;
  downloads: Record<string, DownloadState>;
  onSource: (source: SpeakerSource) => void;
  onRecognise: (on: boolean) => void;
}) {
  const { data: models } = useSpeakerModels();
  const { downloadAndUse, remove } = useSpeakerModelActions();
  const { cancel } = useModelActions();
  const service = hasLiveSpeakers(engine, relay);
  return (
    <SettingsGroup title="Speakers" footer={speakerAdvice(comfortable, engine, relay)}>
      <SettingsRow
        label="Label speakers"
        description={speakerSourceHint(source, engine, relay)}
        control={
          <SegmentedControl<SpeakerSource>
            label="Who labels speakers"
            value={source}
            onChange={onSource}
            options={[
              { value: "local", label: "This computer", icon: Laptop },
              ...(service
                ? [
                    {
                      value: "service" as const,
                      label:
                        engine === "cilica_cloud" ? relayProvider(relay) : providerName(engine),
                      icon: Cloud,
                    },
                  ]
                : []),
              { value: "off", label: "Off", icon: UserX },
            ]}
          />
        }
      />
      {source === "local" &&
        models &&
        models.length > 1 &&
        models.map((model) => (
          <VoiceModelRow
            key={model.id}
            model={model}
            active={model.id === modelId}
            download={downloads[model.id]}
            onUse={() => downloadAndUse.mutate(model.id)}
            onCancel={() => cancel.mutate(model.id)}
            onDelete={() => remove.mutate(model.id)}
          />
        ))}
      <SettingsRow
        label="Recognise saved voices"
        description={
          source === "off"
            ? "Needs speakers to be labelled."
            : recognise
              ? "Names speakers who sound like someone in Saved people, including you, and asks when it's less sure. Pick the right person to teach it. Voiceprints stay on your devices, synced end-to-end encrypted when sync is on; some places require people's consent before you keep one."
              : "Off: speakers stay Person 1, Person 2 and so on until you name them. Naming someone while recording still teaches Cilica their voice."
        }
        control={
          <Switch
            checked={recognise && source !== "off"}
            disabled={source === "off"}
            onCheckedChange={onRecognise}
            label="Recognise saved voices"
          />
        }
      />
    </SettingsGroup>
  );
}

/** One voice model for telling speakers apart: download, use or delete it. */
function VoiceModelRow({
  model,
  active,
  download,
  onUse,
  onCancel,
  onDelete,
}: {
  model: SpeakerModel;
  active: boolean;
  download: DownloadState | undefined;
  onUse: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const fraction = download?.total ? (download.downloaded ?? 0) / download.total : null;
  return (
    <SettingsRow
      label={
        <span className="nt-model-name">
          {model.name}
          {model.recommended && <Chip tone="accent">Recommended for this computer</Chip>}
        </span>
      }
      description={
        <>
          {model.description} {formatBytes(model.size_mb * 1024 * 1024)}
        </>
      }
      control={
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={download ? "dl" : model.downloaded ? (active ? "active" : "ready") : "get"}
            className="nt-model-control"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: tweens.base }}
            exit={{ opacity: 0, transition: tweens.exit }}
          >
            {download ? (
              <DownloadProgress name={model.name} fraction={fraction} onCancel={onCancel} />
            ) : model.downloaded ? (
              <>
                {active ? (
                  <Chip tone="success" icon={Check}>
                    In use
                  </Chip>
                ) : (
                  <Button size="sm" variant="secondary" onClick={onUse}>
                    Use this model
                  </Button>
                )}
                {model.removable && (
                  <Tooltip
                    label={active ? "Choose another model before deleting this one" : "Delete"}
                    side="top"
                  >
                    <span>
                      <IconButton
                        icon={Trash2}
                        iconMotion="trash"
                        label={`Delete ${model.name}`}
                        noTooltip
                        disabled={active}
                        onClick={onDelete}
                      />
                    </span>
                  </Tooltip>
                )}
              </>
            ) : (
              <Tooltip label="Downloads, then Cilica switches to it" side="top">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={Download}
                  iconMotion="up"
                  onClick={onUse}
                >
                  Download
                </Button>
              </Tooltip>
            )}
          </motion.span>
        </AnimatePresence>
      }
    />
  );
}

function ModelRow({
  model,
  active,
  download,
  onUse,
}: {
  model: SttModel;
  active: boolean;
  download: DownloadState | undefined;
  onUse: () => void;
}) {
  const { downloadAndUse, cancel, remove } = useModelActions();
  const fraction = download?.total ? (download.downloaded ?? 0) / download.total : null;
  return (
    <SettingsRow
      label={
        <span className="nt-model-name">
          {model.name}
          {model.recommended && <Chip tone="accent">Recommended for this computer</Chip>}
        </span>
      }
      description={
        <>
          {model.description} {formatBytes(model.size_mb * 1024 * 1024)}
          {model.multilingual ? " · Many languages" : " · English"}
        </>
      }
      control={
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={download ? "dl" : model.downloaded ? (active ? "active" : "ready") : "get"}
            className="nt-model-control"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: tweens.base }}
            exit={{ opacity: 0, transition: tweens.exit }}
          >
            {download ? (
              <DownloadProgress
                name={model.name}
                fraction={fraction}
                onCancel={() => cancel.mutate(model.id)}
              />
            ) : model.downloaded ? (
              <>
                {active ? (
                  <Chip tone="success" icon={Check}>
                    In use
                  </Chip>
                ) : (
                  <Button size="sm" variant="secondary" onClick={onUse}>
                    Use this model
                  </Button>
                )}
                <Tooltip
                  label={active ? "Choose another model before deleting this one" : "Delete"}
                  side="top"
                >
                  <span>
                    <IconButton
                      icon={Trash2}
                      iconMotion="trash"
                      label={`Delete ${model.name}`}
                      noTooltip
                      disabled={active}
                      onClick={() => remove.mutate(model.id)}
                    />
                  </span>
                </Tooltip>
              </>
            ) : (
              <Tooltip label="Downloads, then Cilica switches to it" side="top">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={Download}
                  iconMotion="up"
                  onClick={() => downloadAndUse.mutate(model.id)}
                >
                  Download
                </Button>
              </Tooltip>
            )}
          </motion.span>
        </AnimatePresence>
      }
    />
  );
}

function DownloadProgress({
  name,
  fraction,
  onCancel,
}: {
  name: string;
  fraction: number | null;
  onCancel: () => void;
}) {
  return (
    <>
      <span className="nt-model-progress">
        <Progress value={fraction} label={`Downloading ${name}`} />
        <span className="nt-faint nt-tnum">
          {fraction === null ? "Starting…" : `${Math.round(fraction * 100)}%`}
        </span>
      </span>
      <IconButton icon={X} iconMotion="x" label="Cancel download" onClick={onCancel} />
    </>
  );
}

function CloudSettings({
  engine,
  services,
  relay,
  baseUrl,
  model,
  onProvider,
  onBaseUrl,
  onModel,
}: {
  engine: CloudEngine;
  services: ServerServices;
  relay: TranscriptionService | null;
  baseUrl: string;
  model: string;
  onProvider: (engine: CloudEngine) => void;
  onBaseUrl: (value: string) => void;
  onModel: (value: string) => void;
}) {
  const { data: status, isLoading } = useSttProviderStatus(engine);
  const { save, clear } = useSttProviderKey(engine);
  // Cilica Cloud leads the list when the server offers it (or it's in use)
  const cilica = engine === "cilica_cloud";
  const options: { value: CloudEngine; label: string; hint: string }[] =
    cilica || isOffered(services.transcription)
      ? [
          {
            value: "cilica_cloud",
            label: "Cilica Cloud",
            hint: relayHint(relay ?? services.relay, services.server),
          },
          ...CLOUD_PROVIDERS,
        ]
      : [...CLOUD_PROVIDERS];
  const provider = options.find((p) => p.value === engine);
  const compatible = engine === "open_ai_compatible";
  const needsSetup = compatible && (!baseUrl || !model);
  const serviceRow = (
    <SettingsRow
      label="Service"
      description={provider?.hint}
      control={
        <SelectMenu
          label="Transcription service"
          value={engine}
          options={options}
          onChange={(next) => next !== engine && onProvider(next)}
        />
      }
    />
  );
  if (cilica) {
    return (
      <>
        {serviceRow}
        <CilicaCloudRows services={services} relay={relay} />
      </>
    );
  }
  return (
    <>
      {serviceRow}
      {compatible && (
        <>
          <TextSetting
            label="Base URL"
            description="The address before /audio/transcriptions."
            value={baseUrl}
            placeholder="https://api.groq.com/openai/v1"
            onSave={onBaseUrl}
          />
          <TextSetting
            label="Model"
            value={model}
            placeholder="whisper-large-v3-turbo"
            onSave={onModel}
          />
        </>
      )}
      <SettingsRow
        label="Status"
        description={
          status?.problem ??
          (needsSetup
            ? "Add the base URL and model, then your key."
            : status?.has_key
              ? "Meetings are transcribed by this service."
              : "Add your API key to start.")
        }
        control={
          isLoading ? (
            <Spinner label="Checking" />
          ) : status?.has_key && !needsSetup && !status.problem ? (
            <Chip tone="success" icon={Check}>
              Ready
            </Chip>
          ) : (
            <Chip tone="warning" icon={CircleAlert}>
              Not ready
            </Chip>
          )
        }
      />
      <KeyRow
        key={engine}
        hasKey={status?.has_key ?? false}
        saving={save.isPending}
        clearing={clear.isPending}
        onSave={(key) =>
          save
            .mutateAsync(key)
            .then((s) =>
              s.problem
                ? { ok: false, message: s.problem }
                : { ok: true, message: "The key works. It is saved in your keychain." },
            )
        }
        onClear={() => clear.mutate()}
      />
      <TestRow
        key={`test-${engine}`}
        name={compatible ? "your service" : (provider?.label ?? "the service")}
        ready={Boolean(status?.has_key) && !needsSetup}
      />
    </>
  );
}

/** Streams the sample clip to the service in real time and shows what comes back. */
function TestRow({
  name,
  ready,
  notReady = "Add your API key first.",
  cost = "Costs well under a cent.",
}: {
  name: string;
  ready: boolean;
  /** What to do first, while it can't run. */
  notReady?: string;
  /** What a test costs. */
  cost?: string;
}) {
  const { run, heard } = useTranscriptionTest();
  const result = run.data;
  const description = run.isPending ? (
    <span role="status">{heard ? `“${heard}”` : `Sending the clip to ${name}…`}</span>
  ) : run.error ? (
    <span className="nt-key-bad" role="status">
      <Icon icon={CircleAlert} size="sm" />
      {toAppError(run.error).message}
    </span>
  ) : result ? (
    <span className="nt-key-ok" role="status">
      <Icon icon={Check} size="sm" />
      {`Heard “${result.text}” ${firstWordsLabel(result.first_words_ms)}`.trim()}
    </span>
  ) : ready ? (
    `Plays an 11-second public-domain speech clip to ${name}, as a meeting would, and shows what comes back. ${cost}`
  ) : (
    notReady
  );
  return (
    <SettingsRow
      label="Test"
      description={description}
      control={
        <Button
          size="sm"
          variant="secondary"
          disabled={!ready}
          loading={run.isPending}
          onClick={() => run.mutate()}
        >
          {result || run.error ? "Test again" : "Run test"}
        </Button>
      }
    />
  );
}

/**
 * Cilica Cloud in use: whether it can transcribe now (and what to do when it can't), this
 * month's use against the plan, and the test. No key: the server brings its own.
 */
function CilicaCloudRows({
  services,
  relay,
}: {
  services: ServerServices;
  relay: TranscriptionService | null;
}) {
  const state = services.transcription;
  const problem = serviceProblem(state, "Cilica Cloud transcription");
  const usage = transcriptionUsage(services);
  const upgrade = state.kind === "not_included" ? state.upgradeUrl : null;
  return (
    <>
      <SettingsRow
        label="Status"
        description={
          problem ??
          `Meetings are transcribed by ${relayProvider(relay)} through ${services.server ?? "your Cilica server"}.`
        }
        control={
          state.kind === "checking" ? (
            <Spinner label="Checking" />
          ) : problem ? (
            <span className="nt-key-control">
              {upgrade && (
                <Button size="sm" variant="secondary" onClick={() => openInBrowser(upgrade)}>
                  Upgrade
                </Button>
              )}
              <Chip tone="warning" icon={CircleAlert}>
                Not ready
              </Chip>
            </span>
          ) : (
            <Chip tone="success" icon={Check}>
              Ready
            </Chip>
          )
        }
      />
      {usage && (
        <SettingsRow
          label="Used this month"
          description={usage.renews}
          control={
            <span className="nt-model-progress">
              {usage.fraction !== null && (
                <Progress
                  value={usage.fraction}
                  label="Cilica Cloud transcription used this month"
                />
              )}
              <span className="nt-faint nt-tnum">{usage.used}</span>
            </span>
          }
        />
      )}
      <TestRow
        key="test-cilica"
        name={relayProvider(relay)}
        ready={problem === null}
        notReady={problem ?? undefined}
        cost="It counts 11 seconds toward this month's use."
      />
    </>
  );
}

function RefineRow({
  on,
  model,
  download,
  onChange,
}: {
  on: boolean;
  model: SttModel | undefined;
  download: DownloadState | undefined;
  onChange: (on: boolean) => void;
}) {
  const { download: start, cancel } = useModelActions();
  const missing = model ? !model.downloaded : false;
  const fraction = download?.total ? (download.downloaded ?? 0) / download.total : null;
  return (
    <SettingsRow
      label="Improve the transcript when the meeting ends"
      description={
        missing && on
          ? `Needs ${model?.name ?? "Whisper Large v3 Turbo"} on this computer (${formatBytes((model?.size_mb ?? 0) * 1024 * 1024)}). Until then the live transcript is kept.`
          : "Transcribes the whole recording again, carefully, on this computer. It catches words the live transcript missed and takes a few minutes after long meetings."
      }
      control={
        <span className="nt-model-control">
          {download && model ? (
            <DownloadProgress
              name={model.name}
              fraction={fraction}
              onCancel={() => cancel.mutate(model.id)}
            />
          ) : missing && on && model ? (
            <Button
              size="sm"
              variant="secondary"
              icon={Download}
              iconMotion="up"
              onClick={() => start.mutate(model.id)}
            >
              Download
            </Button>
          ) : null}
          <Switch
            checked={on}
            onCheckedChange={onChange}
            label="Improve the transcript when the meeting ends"
          />
        </span>
      }
    />
  );
}

function CloudConsentDialog({
  engine,
  services,
  fromCloud,
  onCancel,
  onConfirm,
}: {
  engine: CloudEngine | null;
  services: ServerServices;
  /** Switching between services rather than leaving this computer. */
  fromCloud: boolean;
  onCancel: () => void;
  onConfirm: (engine: CloudEngine) => void;
}) {
  const name = engine ? providerName(engine) : "";
  const label = engine === "open_ai_compatible" ? "the service you set up" : name;
  // Cilica Cloud names the provider doing the work behind the server
  const relay = engine === "cilica_cloud" ? relayConsent(services.relay, services.server) : null;
  return (
    <DialogRoot open={engine !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogSurface>
        <DialogTitle>{relay ? relay.title : `Send meeting audio to ${label}?`}</DialogTitle>
        <DialogDescription asChild>
          <div className="nt-confirm-body">
            <p>
              {relay
                ? relay.body
                : `While you use it, the audio of your meetings goes to ${label} to be turned into text, with your own API key. Its terms and privacy policy apply.`}
            </p>
            <p className="nt-faint">
              Recordings, notes and transcripts stay on this computer. You can switch back to
              transcribing on this computer at any time.
            </p>
          </div>
        </DialogDescription>
        <DialogActions>
          <Button variant="secondary" onClick={onCancel}>
            {fromCloud ? "Cancel" : "Keep it on this computer"}
          </Button>
          <Button variant="primary" onClick={() => engine && onConfirm(engine)}>
            {relay
              ? relay.confirm
              : `Use ${engine === "open_ai_compatible" ? "this service" : name}`}
          </Button>
        </DialogActions>
      </DialogSurface>
    </DialogRoot>
  );
}
