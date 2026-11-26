/**
 * The cloud speech services Cilica supports, shared by Settings › Transcription and setup.
 */
import type { SpeakerSource, SttEngine, TranscriptionService } from "@/ipc/types";

export type CloudEngine = Exclude<SttEngine, "whisper_local">;

/** Cilica Cloud's service behind the server, where speaker labels depend on it. */
type Relay = TranscriptionService | null | undefined;

/** Cloud services, cheapest live option first. Prices are approximate, per hour of audio. */
export const CLOUD_PROVIDERS = [
  {
    value: "soniox",
    label: "Soniox",
    price: "About $0.12 an hour",
    hint: "About $0.12 an hour. Fast, 60+ languages.",
  },
  {
    value: "assembly_ai",
    label: "AssemblyAI",
    price: "About $0.15 an hour",
    hint: "About $0.15 an hour in English, $0.45 in other languages.",
  },
  {
    value: "deepgram",
    label: "Deepgram",
    price: "About $0.46 an hour",
    hint: "About $0.46 an hour, $0.55 for other languages. Nova-3.",
  },
  {
    value: "open_ai",
    label: "OpenAI",
    price: "About $0.27 an hour",
    hint: "About $0.27 an hour. Text appears after each pause.",
  },
  {
    value: "open_ai_compatible",
    label: "Other (OpenAI-compatible)",
    price: "Your own service",
    hint: "Groq, Fireworks, Together, Mistral or your own server. Text appears after each pause.",
  },
] as const satisfies readonly {
  value: CloudEngine;
  label: string;
  price: string;
  hint: string;
}[];

export function providerName(engine: SttEngine): string {
  if (engine === "open_ai_compatible") return "your transcription service";
  if (engine === "cilica_cloud") return "Cilica Cloud";
  return CLOUD_PROVIDERS.find((p) => p.value === engine)?.label ?? "Whisper";
}

/** "First words after 0.6 s." for the transcription test, or nothing when none came. */
export function firstWordsLabel(ms: number | null): string {
  if (ms === null) return "";
  return `First words after ${(ms / 1000).toFixed(1)} s.`;
}

/**
 * Services that can say who is speaking while the meeting is live (crates/domain:
 * `service_live_speakers`). Cilica Cloud follows the provider behind the server.
 */
export function hasLiveSpeakers(engine: SttEngine, relay?: Relay): boolean {
  if (engine === "cilica_cloud") return relay?.live_speakers ?? false;
  return engine === "soniox" || engine === "deepgram" || engine === "assembly_ai";
}

/** Who actually labels speakers (crates/domain: `speaker_labels`): the service only where it can. */
export function speakerLabels(
  source: SpeakerSource,
  engine: SttEngine,
  relay?: Relay,
): SpeakerSource {
  return source === "service" && !hasLiveSpeakers(engine, relay) ? "local" : source;
}

/** What the chosen way of labelling speakers does, under "Label speakers". */
export function speakerSourceHint(source: SpeakerSource, engine: SttEngine, relay?: Relay): string {
  switch (source) {
    case "local":
      return "Cilica tells voices apart on this computer as people talk. A line shows Pending for a few seconds until Cilica is sure who said it. Audio stays here.";
    case "service":
      switch (engine) {
        case "soniox":
          return "Soniox labels each person as they talk, on the call and in the room.";
        case "deepgram":
          return "Deepgram labels each person as they talk, on the call and in the room. Adds about $0.12 an hour for each.";
        case "cilica_cloud":
          return `${relay?.provider || "The service"} labels each person as they talk, on the call and in the room, through Cilica Cloud.`;
        default:
          return "AssemblyAI labels each person as they talk, on the call and in the room. In beta: very short turns may stay unlabelled.";
      }
    case "off":
      return "The transcript shows You for your microphone and Others for the call.";
  }
}

/**
 * Which way of labelling speakers suits this computer: on this computer is more accurate and
 * free, but only recommended where it keeps up comfortably alongside recording.
 */
export function speakerAdvice(comfortable: boolean, engine: SttEngine, relay?: Relay): string {
  if (comfortable) {
    return "Recommended: this computer. In Cilica's tests on recorded meetings it named the right person more often than transcription services did, and it costs nothing.";
  }
  const cost =
    "Telling voices apart on this computer is free and usually more accurate, but it adds work while you record, and this computer may not keep up.";
  if (hasLiveSpeakers(engine, relay)) {
    return `${cost} ${providerName(engine)}'s labels are the lighter choice here.`;
  }
  return `${cost} Turn it off if recording feels slow.`;
}
