/**
 * Settings that talk to the OS and the keychain: permissions, input devices, speech models and
 * their downloads, provider keys and the Claude Code bridge.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { create } from "zustand";
import { useBackendEvent } from "@/app/backendEvents";
import { SYSTEM_SETTINGS, THIS_DEVICE } from "@/app/platform";
import { qk } from "@/app/queryKeys";
import { api, errorMessage } from "@/ipc/client";
import type {
  AiModel,
  LocalLlmModel,
  ModelDownloadProgress,
  ModelUse,
  PermissionKind,
  Permissions,
  Settings,
  SpeakerModel,
  SttEngine,
  SttModel,
} from "@/ipc/types";
import type { KeyHolder } from "@/lib/aiModels";
import { haptic } from "@/lib/haptics";
import { toast } from "@/lib/toast";
import type { KeyCheck } from "./fields";

// ───────── Permissions ─────────

/** OS permissions. Polled while a page that shows them is open, so a grant in System Settings lands. */
export function usePermissions(poll = false) {
  return useQuery({
    queryKey: qk.permissions,
    queryFn: () => api.getPermissions(),
    refetchOnWindowFocus: true,
    refetchInterval: poll ? 3000 : false,
  });
}

export function useRequestPermission() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (kind: PermissionKind) => api.requestPermission(kind),
    onSuccess: (status, kind) => {
      queryClient.setQueryData<Permissions>(qk.permissions, (p) =>
        p ? { ...p, [kind]: status } : p,
      );
      if (status === "granted") haptic("generic");
      void queryClient.invalidateQueries({ queryKey: qk.permissions });
    },
    onError: (error) =>
      toast.error("Cilica could not ask for that", { description: errorMessage(error) }),
  });
}

export function openPermissionSettings(kind: PermissionKind) {
  api
    .openPermissionSettings(kind)
    .catch((error: unknown) =>
      toast.error(`Cilica could not open ${SYSTEM_SETTINGS}`, { description: errorMessage(error) }),
    );
}

export function useInputDevices() {
  return useQuery({ queryKey: qk.inputDevices, queryFn: () => api.listInputDevices() });
}

// ───────── Speech models ─────────

export function useSttModels() {
  return useQuery({ queryKey: qk.sttModels, queryFn: () => api.listSttModels() });
}

/** Voice models for telling speakers apart on this computer. */
export function useSpeakerModels() {
  return useQuery({ queryKey: qk.speakerModels, queryFn: () => api.listSpeakerModels() });
}

export interface Download {
  downloaded: number | null;
  total: number | null;
  error: string | null;
}

/** Downloads in flight, fed by `model_download` events (they keep going in the background). */
export const useDownloads = create<{
  downloads: Record<string, Download>;
  set: (modelId: string, download: Download | null) => void;
}>()((set) => ({
  downloads: {},
  set: (modelId, download) =>
    set((s) => {
      const downloads = { ...s.downloads };
      if (download) downloads[modelId] = download;
      else delete downloads[modelId];
      return { downloads };
    }),
}));

/** Downloads the person cancelled: their closing `error` event is expected, not a failure. */
const cancelled = new Set<string>();

/** The diarization models download under this id the first time speakers are told apart. */
export const SPEAKER_MODELS = "speaker-models";

/**
 * Mounted once: tracks progress and announces a finished or failed download. A cancelled
 * download keeps its partial file, so downloading again resumes.
 */
export function useModelDownloadEvents() {
  const queryClient = useQueryClient();
  useBackendEvent("model_download", ({ progress }) => {
    const store = useDownloads.getState();
    if (progress.model_id.startsWith(OLLAMA_PREFIX)) {
      onLocalModelProgress(queryClient, progress);
      return;
    }
    const speakerModels = progress.model_id === SPEAKER_MODELS;
    const voiceModel = queryClient
      .getQueryData<SpeakerModel[]>(qk.speakerModels)
      ?.find((m) => m.id === progress.model_id);
    const name = speakerModels
      ? "The speaker models"
      : voiceModel
        ? `The ${voiceModel.name} voice model`
        : (queryClient
            .getQueryData<SttModel[]>(qk.sttModels)
            ?.find((m) => m.id === progress.model_id)?.name ?? "The speech model");
    if (progress.done) {
      store.set(progress.model_id, null);
      cancelled.delete(progress.model_id);
      if (speakerModels) return;
      if (voiceModel) {
        void queryClient.invalidateQueries({ queryKey: qk.speakerModels });
        toast.success(`${name} is ready`, {
          description: `Cilica tells speakers apart with it on ${THIS_DEVICE}.`,
        });
        return;
      }
      queryClient.setQueryData<SttModel[]>(qk.sttModels, (list) =>
        list?.map((m) => (m.id === progress.model_id ? { ...m, downloaded: true } : m)),
      );
      void queryClient.invalidateQueries({ queryKey: qk.sttModels });
      toast.success(`${name} is ready`, {
        description: `Meetings are transcribed on ${THIS_DEVICE}.`,
      });
      return;
    }
    if (progress.error) {
      store.set(progress.model_id, null);
      const wasCancelled = cancelled.delete(progress.model_id) || /cancel/i.test(progress.error);
      if (!wasCancelled) {
        toast.error(`${name} did not download`, {
          description: `${progress.error} Check your connection, then try again in Settings › Transcription.`,
        });
      }
      return;
    }
    store.set(progress.model_id, {
      downloaded: progress.downloaded_bytes,
      total: progress.total_bytes,
      error: null,
    });
  });
}

export function useModelActions() {
  const queryClient = useQueryClient();
  const download = useMutation({
    mutationFn: (modelId: string) => api.downloadSttModel(modelId),
    onMutate: (modelId) =>
      useDownloads.getState().set(modelId, { downloaded: 0, total: null, error: null }),
    onError: (error, modelId) => {
      useDownloads.getState().set(modelId, null);
      toast.error("The download did not start", { description: errorMessage(error) });
    },
  });
  const cancel = useMutation({
    mutationFn: (modelId: string) => api.cancelSttModelDownload(modelId),
    onMutate: (modelId) => {
      cancelled.add(modelId);
    },
    onSuccess: (_r, modelId) => useDownloads.getState().set(modelId, null),
    onError: (_e, modelId) => {
      cancelled.delete(modelId);
    },
  });
  const remove = useMutation({
    mutationFn: (modelId: string) => api.deleteSttModel(modelId),
    onSuccess: (_r, modelId) => {
      queryClient.setQueryData<SttModel[]>(qk.sttModels, (list) =>
        list?.map((m) => (m.id === modelId ? { ...m, downloaded: false } : m)),
      );
      toast("Deleted the speech model");
    },
    onError: (error) =>
      toast.error("The model was not deleted", { description: errorMessage(error) }),
  });
  /** Download a model (if needed), then switch to it once it is ready. */
  const downloadAndUse = useMutation({
    mutationFn: (modelId: string) => api.downloadAndUseSttModel(modelId),
    onMutate: (modelId) => {
      const model = queryClient
        .getQueryData<SttModel[]>(qk.sttModels)
        ?.find((m) => m.id === modelId);
      if (!model?.downloaded) {
        useDownloads.getState().set(modelId, { downloaded: 0, total: null, error: null });
      }
    },
    onError: (error, modelId) => {
      useDownloads.getState().set(modelId, null);
      toast.error("The download did not start", { description: errorMessage(error) });
    },
  });
  return { download, downloadAndUse, cancel, remove };
}

/** Download a voice model (if needed) and tell speakers apart with it; delete one. */
export function useSpeakerModelActions() {
  const queryClient = useQueryClient();
  const downloadAndUse = useMutation({
    mutationFn: (modelId: string) => api.downloadAndUseSpeakerModel(modelId),
    onMutate: (modelId) => {
      const model = queryClient
        .getQueryData<SpeakerModel[]>(qk.speakerModels)
        ?.find((m) => m.id === modelId);
      if (!model?.downloaded) {
        useDownloads.getState().set(modelId, { downloaded: 0, total: null, error: null });
      }
    },
    onError: (error, modelId) => {
      useDownloads.getState().set(modelId, null);
      toast.error("The download did not start", { description: errorMessage(error) });
    },
  });
  const remove = useMutation({
    mutationFn: (modelId: string) => api.deleteSttModel(modelId),
    onSuccess: (_r, modelId) => {
      queryClient.setQueryData<SpeakerModel[]>(qk.speakerModels, (list) =>
        list?.map((m) => (m.id === modelId ? { ...m, downloaded: false } : m)),
      );
      toast("Deleted the voice model");
    },
    onError: (error) =>
      toast.error("The model was not deleted", { description: errorMessage(error) }),
  });
  return { downloadAndUse, remove };
}

/** What this computer can run (cores, memory, chip) and whether a cloud service suits it better. */
export function useHardwareProfile() {
  return useQuery({
    queryKey: qk.hardwareProfile,
    queryFn: () => api.getHardwareProfile(),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

// ───────── Cloud speech services ─────────

export function useSttProviderStatus(engine: SttEngine) {
  return useQuery({
    queryKey: qk.sttProviderStatus(engine),
    queryFn: () => api.getSttProviderStatus(engine),
    enabled: engine !== "whisper_local",
  });
}

export function useSttProviderKey(engine: SttEngine) {
  const queryClient = useQueryClient();
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: qk.sttProviderStatus(engine) });
  const save = useMutation({
    mutationFn: (key: string) => api.setSttProviderKey(engine, key),
    onSuccess: (status) => queryClient.setQueryData(qk.sttProviderStatus(engine), status),
  });
  const clear = useMutation({
    mutationFn: () => api.clearSttProviderKey(engine),
    onSuccess: (status) => {
      queryClient.setQueryData(qk.sttProviderStatus(engine), status);
      refresh();
      toast("Removed the key from your keychain");
    },
    onError: (error) =>
      toast.error("The key was not removed", { description: errorMessage(error) }),
  });
  return { save, clear };
}

/**
 * Stream the sample clip to the transcription engine in Settings. `heard` is what has come back
 * so far while it runs; the mutation resolves with the full result.
 */
export function useTranscriptionTest() {
  const [heard, setHeard] = useState("");
  useBackendEvent("transcription_test_progress", ({ text }) => setHeard(text));
  const run = useMutation({
    mutationFn: () => api.testTranscription(),
    onMutate: () => setHeard(""),
  });
  return { run, heard };
}

// ───────── Local models (Ollama) ─────────

/** Download events for Ollama carry `ollama:<tag>`; installing Ollama itself is `ollama:app`. */
export const OLLAMA_PREFIX = "ollama:";
export const OLLAMA_APP = `${OLLAMA_PREFIX}app`;

export function useOllamaStatus(enabled: boolean) {
  return useQuery({
    queryKey: qk.ollamaStatus,
    queryFn: () => api.getOllamaStatus(),
    enabled,
    refetchOnWindowFocus: true,
  });
}

export function useLocalModels(enabled: boolean) {
  return useQuery({ queryKey: qk.localModels, queryFn: () => api.listLocalModels(), enabled });
}

function refreshLocal(queryClient: ReturnType<typeof useQueryClient>) {
  for (const key of [qk.localModels, qk.ollamaStatus, qk.aiModels]) {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

function onLocalModelProgress(
  queryClient: ReturnType<typeof useQueryClient>,
  progress: ModelDownloadProgress,
) {
  const store = useDownloads.getState();
  const id = progress.model_id;
  const isApp = id === OLLAMA_APP;
  const tag = id.slice(OLLAMA_PREFIX.length);
  const name =
    queryClient.getQueryData<LocalLlmModel[]>(qk.localModels)?.find((m) => m.id === tag)?.name ??
    "The local model";
  if (progress.done) {
    store.set(id, null);
    cancelled.delete(id);
    refreshLocal(queryClient);
    if (!isApp) {
      const ai = queryClient.getQueryData<Settings>(qk.settings)?.ai;
      const chosen = (id: string | undefined) => {
        const model = ai?.models.find((m) => m.id === id);
        return model?.provider === "ollama" && model.model === tag;
      };
      const description = chosen(ai?.model_id)
        ? `Cilica now runs on ${THIS_DEVICE}.`
        : chosen(ai?.small_model_id)
          ? `Small tasks now run on ${THIS_DEVICE}.`
          : "It is in your models. Choose it as the standard or small model to use it.";
      // A downloaded model joins your models; what it is used for stays as it was.
      void api.selectLocalModel(tag, "neither").then(() => refreshLocal(queryClient));
      toast.success(`${name} is ready`, { description });
    }
    return;
  }
  if (progress.error) {
    refreshLocal(queryClient);
    const wasCancelled = cancelled.delete(id) || /cancel/i.test(progress.error);
    // Shown inline on Settings › AI, next to the button that tries again.
    store.set(id, wasCancelled ? null : { downloaded: null, total: null, error: progress.error });
    return;
  }
  store.set(id, {
    downloaded: progress.downloaded_bytes,
    total: progress.total_bytes || null,
    error: null,
  });
}

export function useLocalModelActions() {
  const queryClient = useQueryClient();
  const refresh = () => refreshLocal(queryClient);
  const fail = (title: string) => (error: unknown) =>
    toast.error(title, { description: errorMessage(error) });
  const setUp = useMutation({
    mutationFn: () => api.setUpOllama(),
    onMutate: () =>
      useDownloads.getState().set(OLLAMA_APP, { downloaded: 0, total: null, error: null }),
    // The backend ends setup with an `ollama:app` event (done or error), which clears this state.
    onError: (error) =>
      useDownloads
        .getState()
        .set(OLLAMA_APP, { downloaded: null, total: null, error: errorMessage(error) }),
  });
  const pull = useMutation({
    mutationFn: (modelId: string) => api.pullLocalModel(modelId),
    onMutate: (modelId) =>
      useDownloads
        .getState()
        .set(OLLAMA_PREFIX + modelId, { downloaded: 0, total: null, error: null }),
    onError: (error, modelId) =>
      useDownloads.getState().set(OLLAMA_PREFIX + modelId, {
        downloaded: null,
        total: null,
        error: errorMessage(error),
      }),
  });
  const cancel = useMutation({
    mutationFn: (modelId: string) => api.cancelLocalModelPull(modelId),
    onMutate: (modelId) => {
      cancelled.add(OLLAMA_PREFIX + modelId);
    },
    onSuccess: (_r, modelId) => useDownloads.getState().set(OLLAMA_PREFIX + modelId, null),
  });
  const remove = useMutation({
    mutationFn: (modelId: string) => api.deleteLocalModel(modelId),
    onSuccess: () => {
      refresh();
      toast("Deleted the local model");
    },
    onError: fail("The model was not deleted"),
  });
  /** Add a local model to your models; `useAs` also gives it a job ("both" for a first model). */
  const choose = useMutation({
    mutationFn: async ({ modelId, useAs }: { modelId: string; useAs: ModelUse | "both" }) => {
      if (useAs !== "both") return api.selectLocalModel(modelId, useAs);
      await api.selectLocalModel(modelId, "standard");
      return api.selectLocalModel(modelId, "small");
    },
    onSuccess: refresh,
    onError: fail("Cilica could not add that model"),
  });
  return { setUp, pull, cancel, remove, choose };
}

// ───────── Providers ─────────

/**
 * Save or remove a provider's key (for an OpenAI-compatible provider, the key of one server).
 * Saving resolves with what the check found; a rejected key is an error and is not kept.
 */
export function useProviderKey() {
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.aiModels });
  const save = useMutation({
    mutationFn: async ({ kind, base_url, key }: KeyHolder & { key: string }): Promise<KeyCheck> => {
      const note = await api.setProviderKey(kind, base_url, key);
      return note
        ? { ok: false, message: note }
        : { ok: true, message: "The key works. It is saved in your keychain." };
    },
    onSuccess: refresh,
  });
  const clear = useMutation({
    mutationFn: ({ kind, base_url }: KeyHolder) => api.clearProviderKey(kind, base_url),
    onSuccess: () => {
      refresh();
      toast("Removed the key from your keychain");
    },
    onError: (error) =>
      toast.error("The key was not removed", { description: errorMessage(error) }),
  });
  return { save, clear };
}

/**
 * A model's key. `check` sends a key to the model's server and saves it in the keychain only
 * when the server accepts it, so a new model's key is checked before the model is added; it
 * resolves with what the check found and rejects when the key was not saved. `clear` takes a key
 * no model reads any more out of the keychain.
 */
export function useModelKey() {
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.aiModels });
  const check = useMutation({
    mutationFn: async ({ model, key }: { model: AiModel; key: string }): Promise<KeyCheck> => {
      const note = await api.setModelKey(model, key);
      return note ? { ok: false, message: note } : { ok: true, message: "The key works." };
    },
    onSuccess: refresh,
  });
  const clear = useMutation({
    mutationFn: (model: AiModel) => api.clearModelKey(model),
    onSuccess: refresh,
    onError: (error) =>
      toast.error("The key was not removed from your keychain", {
        description: errorMessage(error),
      }),
  });
  return { check, clear };
}

export function useClaudeCode(enabled: boolean) {
  return useQuery({ queryKey: qk.claudeCode, queryFn: () => api.detectClaudeCode(), enabled });
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
