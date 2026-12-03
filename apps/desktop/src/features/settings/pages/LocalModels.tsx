/**
 * Settings › AI › Local models: set up Ollama, then download, cancel and delete models, like
 * Settings › Transcription does for speech models. A downloaded model joins your models (Settings
 * › AI › Models), where it can be chosen as the standard or small model.
 */
import { Check, CircleAlert, Download, Trash2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { tweens } from "@/app/motion";
import { THIS_DEVICE } from "@/app/platform";
import type { LocalLlmModel } from "@/ipc/types";
import {
  Button,
  Chip,
  Icon,
  IconButton,
  Progress,
  SettingsGroup,
  SettingsRow,
  SkeletonText,
  Tooltip,
} from "@/ui";
import { useSettings } from "../hooks";
import {
  type Download as DownloadState,
  formatBytes,
  OLLAMA_APP,
  OLLAMA_PREFIX,
  useDownloads,
  useLocalModelActions,
  useLocalModels,
  useOllamaStatus,
} from "../system";

export function LocalModelsGroup() {
  const title = "Local models";
  const { data: settings } = useSettings();
  const added = new Set(
    settings?.ai.models.filter((m) => m.provider === "ollama").map((m) => m.model),
  );
  const { data: status, isLoading: statusLoading } = useOllamaStatus(true);
  const running = status?.running ?? false;
  const { data: models, isLoading } = useLocalModels(running);
  const downloads = useDownloads((s) => s.downloads);
  const { setUp } = useLocalModelActions();
  const setup = downloads[OLLAMA_APP];
  const installing = setup && !setup.error ? setup : undefined;
  const setupError = setup?.error ?? null;

  if (statusLoading) {
    return (
      <SettingsGroup title={title}>
        <div className="nt-settings-row">
          <SkeletonText lines={2} />
        </div>
      </SettingsGroup>
    );
  }

  if (!running) {
    const fraction = installing?.total ? (installing.downloaded ?? 0) / installing.total : null;
    return (
      <SettingsGroup
        title={title}
        footer={`Ollama runs models on ${THIS_DEVICE}. Notes and transcripts never leave it.`}
      >
        <SettingsRow
          label="Ollama"
          description={
            setupError ? (
              <span className="nt-key-bad" role="status">
                <Icon icon={CircleAlert} size="sm" />
                {setupError}
              </span>
            ) : installing ? (
              status?.installed ? (
                "Starting Ollama…"
              ) : (
                "Downloading Ollama. You pick a model next."
              )
            ) : status?.installed ? (
              "Ollama is installed but not running. Cilica can start it."
            ) : (
              "Cilica downloads and starts Ollama. You pick a model next."
            )
          }
          control={
            installing ? (
              <span className="nt-model-progress">
                <Progress value={fraction} label="Setting up Ollama" />
                <span className="nt-faint nt-tnum">
                  {fraction === null ? "Starting…" : `${Math.round(fraction * 100)}%`}
                </span>
              </span>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={Download}
                iconMotion="up"
                onClick={() => setUp.mutate()}
              >
                {setupError ? "Try again" : status?.installed ? "Start Ollama" : "Download Ollama"}
              </Button>
            )
          }
        />
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup
      title={title}
      footer={`These run on ${THIS_DEVICE} through Ollama ${status?.version ?? ""}. Larger models write better notes and need more memory; a light one is enough for small tasks.`}
    >
      {isLoading || !models ? (
        <div className="nt-settings-row">
          <SkeletonText lines={3} />
        </div>
      ) : (
        models.map((model) => (
          <LocalModelRow
            key={model.id}
            model={model}
            added={added.has(model.id)}
            download={downloads[OLLAMA_PREFIX + model.id]}
          />
        ))
      )}
    </SettingsGroup>
  );
}

function LocalModelRow({
  model,
  added,
  download: state,
}: {
  model: LocalLlmModel;
  /** It is in your models (Settings › AI › Models). */
  added: boolean;
  download: DownloadState | undefined;
}) {
  const { pull, cancel, remove, choose } = useLocalModelActions();
  const failed = state?.error ?? null;
  const download = failed ? undefined : state;
  const fraction = download?.total ? (download.downloaded ?? 0) / download.total : null;
  const facts = [
    model.size_mb ? formatBytes(model.size_mb * 1024 * 1024) : null,
    model.min_ram_gb ? `${model.min_ram_gb} GB memory or more` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsRow
      label={
        <span className="nt-model-name">
          {model.name}
          {model.recommended && <Chip tone="accent">Recommended</Chip>}
        </span>
      }
      description={
        failed ? (
          <span className="nt-key-bad" role="status">
            <Icon icon={CircleAlert} size="sm" />
            {failed}
          </span>
        ) : (
          <>
            {model.description} {facts}
          </>
        )
      }
      control={
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={download ? "dl" : model.downloaded ? (added ? "added" : "ready") : "get"}
            className="nt-model-control"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: tweens.base }}
            exit={{ opacity: 0, transition: tweens.exit }}
          >
            {download ? (
              <>
                <span className="nt-model-progress">
                  <Progress value={fraction} label={`Downloading ${model.name}`} />
                  <span className="nt-faint nt-tnum">
                    {fraction === null ? "Starting…" : `${Math.round(fraction * 100)}%`}
                  </span>
                </span>
                <IconButton
                  icon={X}
                  iconMotion="x"
                  label="Cancel download"
                  onClick={() => cancel.mutate(model.id)}
                />
              </>
            ) : model.downloaded ? (
              <>
                {added ? (
                  <Chip tone="success" icon={Check}>
                    Added
                  </Chip>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => choose.mutate({ modelId: model.id, useAs: "neither" })}
                  >
                    Add to models
                  </Button>
                )}
                <Tooltip
                  label={added ? "Remove it from Models before deleting it" : "Delete"}
                  side="top"
                >
                  <span>
                    <IconButton
                      icon={Trash2}
                      iconMotion="trash"
                      label={`Delete ${model.name}`}
                      noTooltip
                      disabled={added}
                      onClick={() => remove.mutate(model.id)}
                    />
                  </span>
                </Tooltip>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                icon={Download}
                iconMotion="up"
                onClick={() => pull.mutate(model.id)}
              >
                {failed ? "Try again" : "Download"}
              </Button>
            )}
          </motion.span>
        </AnimatePresence>
      }
    />
  );
}
