/** What Settings › AI offers when you add a model: providers, common servers and Claude models. */
import { Cloud, Laptop, type LucideIcon, SquareTerminal } from "lucide-react";
import { THIS_DEVICE } from "@/app/platform";
import type { AiModel, AiModelStatus, ProviderKind } from "@/ipc/types";
import { isLocalServer } from "@/lib/aiModels";

export const PROVIDERS = [
  {
    value: "anthropic",
    label: "Anthropic",
    description: "Claude models with your own API key. Recommended.",
    icon: Cloud,
  },
  {
    value: "openai_compat",
    label: "OpenAI-compatible",
    description: "OpenAI, OpenRouter, Groq, LM Studio or your own server.",
    icon: Cloud,
  },
  {
    value: "ollama",
    label: "Ollama",
    description: `Runs on ${THIS_DEVICE}. No key, and nothing leaves it.`,
    icon: Laptop,
  },
  {
    value: "claude_code",
    label: "Claude Code",
    description: "Experimental. Answers through your installed claude command.",
    icon: SquareTerminal,
  },
] as const satisfies readonly {
  value: ProviderKind;
  label: string;
  description: string;
  icon: LucideIcon;
}[];

/** OpenAI-compatible servers people use most, to fill the address in one click. */
export const SERVERS = [
  { value: "openai", label: "OpenAI", url: "https://api.openai.com/v1" },
  { value: "openrouter", label: "OpenRouter", url: "https://openrouter.ai/api/v1" },
  { value: "groq", label: "Groq", url: "https://api.groq.com/openai/v1" },
  { value: "lmstudio", label: "LM Studio", url: "http://localhost:1234/v1" },
] as const;

/** Claude models to pick from instead of typing their id. */
export const CLAUDE_MODELS = [
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
] as const;

/** The server preset an address is, if any. */
export function serverPreset(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, "");
  return SERVERS.find((s) => s.url === trimmed)?.value ?? null;
}

/** Where a model runs, as an icon: the cloud, this computer, or the claude command. */
export function modelIcon(model: Pick<AiModel, "provider" | "base_url">): LucideIcon {
  if (model.provider === "claude_code") return SquareTerminal;
  if (model.provider === "ollama" || isLocalServer(model.base_url)) return Laptop;
  return Cloud;
}

/** Which key a model reads, in a few words, for its line in the list. */
export function keyLine(status: AiModelStatus, names: (id: string) => string): string {
  if (status.provider === "claude_code") return "Your claude sign-in";
  if (status.provider === "cilica") return "In your plan";
  if (status.provider === "ollama" || status.on_device) return "No key needed";
  if (!status.has_key) return "No key yet";
  const ending = status.key_hint ? `Key ending ${status.key_hint}` : "Key saved";
  const shared = status.shares_key_with.map(names);
  return shared.length ? `${ending}, shared with ${joinNames(shared)}` : ending;
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
