/**
 * The list of models in Settings › AI as plain edits to `AiSettings`: add one (once), remove one
 * (moving whichever job it had to another model), and which keychain key a model reads.
 */
import type { AiModel, AiSettings, ProviderKind } from "@/ipc/types";

export type ModelDraft = Omit<AiModel, "id">;

/** The Claude Code bridge as a model: the CLI picks which Claude answers. */
export const CLAUDE_CODE: ModelDraft = { provider: "claude_code", model: "", base_url: null };

/** Providers that answer with an API key. */
export const NEEDS_KEY: ReadonlySet<ProviderKind> = new Set(["anthropic", "openai_compat"]);

const server = (model: Pick<AiModel, "base_url">) => model.base_url?.trim() || null;

/** The same model on the same server, whatever the ids. */
function sameModel(a: ModelDraft, b: ModelDraft): boolean {
  return a.provider === b.provider && a.model === b.model && server(a) === server(b);
}

/** `ai` with `draft` added, unless it is already there. `id` is the one to point a choice at. */
export function withModel(ai: AiSettings, draft: ModelDraft): { ai: AiSettings; id: string } {
  const existing = ai.models.find((m) => sameModel(m, draft));
  if (existing) return { ai, id: existing.id };
  const model: AiModel = { ...draft, base_url: server(draft), id: crypto.randomUUID() };
  return { ai: { ...ai, models: [...ai.models, model] }, id: model.id };
}

/** `ai` with `draft` added and made the standard model, and the small one too with `andSmall`. */
export function withStandard(ai: AiSettings, draft: ModelDraft, andSmall = false): AiSettings {
  const next = withModel(ai, draft);
  return {
    ...next.ai,
    model_id: next.id,
    small_model_id: andSmall ? next.id : next.ai.small_model_id,
  };
}

/** The standard model: the chosen one, or the first when that choice is gone (`AiSettings::standard`). */
export function standardModel(ai: AiSettings): AiModel | undefined {
  return ai.models.find((m) => m.id === ai.model_id) ?? ai.models[0];
}

/** Whether the standard model is one of Cilica's own, from the signed-in server. */
export function usesCilica(ai: AiSettings): boolean {
  return standardModel(ai)?.provider === "cilica";
}

/**
 * `ai` with Cilica's own `model` as the standard model and `small` as the small one, the earlier
 * choices remembered for when the server's models go (`AiSettings::choose_cilica`).
 */
export function withCilica(ai: AiSettings, model: string, small: string): AiSettings {
  const before_cilica = usesCilica(ai)
    ? ai.before_cilica
    : { model_id: ai.model_id, small_model_id: ai.small_model_id };
  const rest = { ...ai, models: ai.models.filter((m) => m.provider !== "cilica"), before_cilica };
  const standard = withModel(rest, { provider: "cilica", model, base_url: null });
  const fast = withModel(standard.ai, { provider: "cilica", model: small, base_url: null });
  return { ...fast.ai, model_id: standard.id, small_model_id: fast.id };
}

/**
 * `ai` without Cilica's own models, the choices that pointed at them back on the earlier ones
 * (`AiSettings::leave_cilica`). Null when no model would be left: the caller starts over.
 */
export function withoutCilica(ai: AiSettings): AiSettings | null {
  const isCilica = (id: string) => ai.models.some((m) => m.id === id && m.provider === "cilica");
  const models = ai.models.filter((m) => m.provider !== "cilica");
  if (models.length === 0) return null;
  const before = ai.before_cilica;
  return {
    ...ai,
    models,
    model_id: before && isCilica(ai.model_id) ? before.model_id : ai.model_id,
    small_model_id:
      before && isCilica(ai.small_model_id) ? before.small_model_id : ai.small_model_id,
    before_cilica: null,
  };
}

/** Whether a model can do small tasks. Claude Code is too slow for them. */
export function canBeSmall(model: Pick<AiModel, "provider">): boolean {
  return model.provider !== "claude_code";
}

/**
 * `ai` without the model. A job it had moves to the first model left that can do it. Null when it
 * is the last model: Cilica always keeps one.
 */
export function withoutModel(ai: AiSettings, id: string): AiSettings | null {
  const models = ai.models.filter((m) => m.id !== id);
  const first = models[0];
  if (!first || models.length === ai.models.length) return models.length ? ai : null;
  return {
    ...ai,
    models,
    model_id: ai.model_id === id ? first.id : ai.model_id,
    small_model_id:
      ai.small_model_id === id ? (models.find(canBeSmall) ?? first).id : ai.small_model_id,
  };
}

/** One keychain key: a provider, and for OpenAI-compatible ones the server it is for. */
export interface KeyHolder {
  kind: ProviderKind;
  base_url: string | null;
}

/** The keys the added models read, one per provider and server, in list order. */
export function keyHolders(models: readonly AiModel[]): KeyHolder[] {
  const seen = new Set<string>();
  const out: KeyHolder[] = [];
  for (const model of models) {
    if (!NEEDS_KEY.has(model.provider)) continue;
    const base_url = model.provider === "openai_compat" ? server(model) : null;
    const key = `${model.provider}:${base_url ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: model.provider, base_url });
  }
  return out;
}
