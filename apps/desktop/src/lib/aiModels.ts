/**
 * The list of models in Settings › AI as plain edits to `AiSettings`: add one (once), change one,
 * remove one (moving whichever job it had to another model), and which keychain key each reads.
 *
 * Keys: a model with a `key_id` reads its own keychain entry, and models with the same `key_id`
 * share one. A model without one reads its provider's key, as every model did before keys were
 * kept per model.
 */
import type { AiModel, AiModelStatus, AiSettings, ProviderKind } from "@/ipc/types";

/** A model to add. A name and key id are optional, and so is the id (a fresh one by default). */
export type ModelDraft = Omit<AiModel, "id" | "name" | "key_id"> &
  Partial<Pick<AiModel, "id" | "name" | "key_id">>;

/** The Claude Code bridge as a model: the CLI picks which Claude answers. */
export const CLAUDE_CODE: ModelDraft = { provider: "claude_code", model: "", base_url: null };

/** Providers that answer with an API key. */
export const NEEDS_KEY: ReadonlySet<ProviderKind> = new Set(["anthropic", "openai_compat"]);

const server = (model: Pick<AiModel, "base_url">) => model.base_url?.trim() || null;

/** A server on this computer (LM Studio, a local proxy): it needs no key. */
export function isLocalServer(baseUrl: string | null | undefined): boolean {
  return /\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(baseUrl?.trim() ?? "");
}

/** The host (and port) of a server address, lowercased; null when there is none. */
export function hostOf(baseUrl: string | null | undefined): string | null {
  const rest = (baseUrl ?? "").trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const host = rest.split(/[/?#]/)[0]?.split("@").pop()?.toLowerCase() ?? "";
  return host || null;
}

/** Whether a model on this provider and server answers with an API key. */
export function needsKey(provider: ProviderKind, baseUrl: string | null | undefined): boolean {
  return provider === "anthropic" || (provider === "openai_compat" && !isLocalServer(baseUrl));
}

/** A fresh key id: the model gets a keychain entry of its own. */
export function newKeyId(): string {
  return crypto.randomUUID();
}

/** The same model on the same server, whatever the ids. */
function sameModel(a: ModelDraft, b: ModelDraft): boolean {
  return a.provider === b.provider && a.model === b.model && server(a) === server(b);
}

/** The added model that is the same model on the same server as `draft`, if there is one. */
export function findSameModel(ai: AiSettings, draft: ModelDraft): AiModel | undefined {
  return ai.models.find((m) => sameModel(m, draft));
}

/** `ai` with `draft` added, unless it is already there. `id` is the one to point a choice at. */
export function withModel(ai: AiSettings, draft: ModelDraft): { ai: AiSettings; id: string } {
  const existing = findSameModel(ai, draft);
  if (existing) return { ai, id: existing.id };
  const model: AiModel = {
    ...draft,
    base_url: server(draft),
    name: draft.name?.trim() || null,
    key_id: draft.key_id ?? null,
    id: draft.id ?? crypto.randomUUID(),
  };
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

/**
 * `ai` with a new model added and given the jobs nobody can do yet: the first model becomes the
 * standard and the small model, and Claude Code always becomes the standard one (as it did when
 * it was a provider). Returns the new model's id.
 */
export function withNewModel(ai: AiSettings, draft: ModelDraft): { ai: AiSettings; id: string } {
  const first = ai.models.length === 0;
  const next = withModel(ai, draft);
  const added = next.ai.models.find((m) => m.id === next.id);
  if (!added) return next;
  const standardGone = !next.ai.models.some((m) => m.id === next.ai.model_id);
  const smallGone = !next.ai.models.some((m) => m.id === next.ai.small_model_id && canBeSmall(m));
  return {
    id: next.id,
    ai: {
      ...next.ai,
      model_id:
        first || standardGone || added.provider === "claude_code" ? added.id : next.ai.model_id,
      small_model_id: (first || smallGone) && canBeSmall(added) ? added.id : next.ai.small_model_id,
    },
  };
}

/** `ai` with one model's fields changed. A blank name clears it. */
export function withModelChanged(
  ai: AiSettings,
  id: string,
  patch: Partial<Omit<AiModel, "id" | "provider">>,
): AiSettings {
  return {
    ...ai,
    models: ai.models.map((m) => {
      if (m.id !== id) return m;
      const next = { ...m, ...patch };
      return { ...next, name: next.name?.trim() || null, base_url: server(next) };
    }),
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

/**
 * `ai` with a removed model put back where it was, for Undo. A job the removal moved goes back to
 * it, unless it was chosen again meanwhile.
 */
export function withModelRestored(
  ai: AiSettings,
  before: AiSettings,
  removed: Pick<AiModel, "id">,
): AiSettings {
  const model = before.models.find((m) => m.id === removed.id);
  if (!model || ai.models.some((m) => m.id === model.id)) return ai;
  const after = withoutModel(before, model.id);
  const index = before.models.indexOf(model);
  const models = [...ai.models];
  models.splice(Math.min(index, models.length), 0, model);
  const back = (role: "model_id" | "small_model_id") =>
    before[role] === model.id && ai[role] === after?.[role] ? model.id : ai[role];
  return { ...ai, models, model_id: back("model_id"), small_model_id: back("small_model_id") };
}

/** One keychain key: a provider, and for OpenAI-compatible ones the server it is for. */
export interface KeyHolder {
  kind: ProviderKind;
  base_url: string | null;
}

/** A saved key another model could share: the model that reads it, and its last 4 characters. */
export interface KeyChoice {
  /** The model whose key this is (the first in the list that reads it). */
  modelId: string;
  /** What the new model's `key_id` becomes to share it. */
  keyId: string | null;
  label: string;
  hint: string | null;
}

/**
 * The saved keys a model on `provider` and `baseUrl` could share, one per key, in list order:
 * keys of the same provider, and for OpenAI-compatible ones of the same server. `exceptId` leaves
 * out the model being edited.
 */
export function keyChoices(
  models: readonly AiModel[],
  statuses: readonly AiModelStatus[] | undefined,
  provider: ProviderKind,
  baseUrl: string | null,
  exceptId?: string,
): KeyChoice[] {
  if (!needsKey(provider, baseUrl)) return [];
  const host = provider === "openai_compat" ? hostOf(baseUrl) : null;
  const seen = new Set<string>();
  const out: KeyChoice[] = [];
  for (const model of models) {
    if (model.id === exceptId || model.provider !== provider) continue;
    if (provider === "openai_compat" && hostOf(model.base_url) !== host) continue;
    const status = statuses?.find((s) => s.id === model.id);
    if (!status?.has_key || seen.has(model.id)) continue;
    for (const id of [model.id, ...status.shares_key_with]) seen.add(id);
    out.push({
      modelId: model.id,
      keyId: model.key_id,
      label: status.name,
      hint: status.key_hint,
    });
  }
  return out;
}

/**
 * Which keychain entry a model reads after you save it. Sharing takes the other model's entry. A
 * new key goes to the entry the model reads now, replacing it for every model that shares it,
 * or to a fresh entry of its own when you ask for that (`onlyThis`), when it read its provider's
 * key on a server it is leaving, or when it had no key at all. Otherwise nothing changes.
 */
export function keyIdAfterSave(
  current: string | null,
  change: {
    share: Pick<KeyChoice, "keyId"> | null;
    newKey: boolean;
    onlyThis: boolean;
    serverMoved: boolean;
    hadKey: boolean;
  },
): string | null {
  if (change.share) return change.share.keyId;
  if (!change.newKey) return current;
  if (change.onlyThis || (!current && (change.serverMoved || !change.hadKey))) return newKeyId();
  return current;
}

/**
 * Whether removing a model leaves its key read by no model, so it can come out of the keychain.
 * `remaining` is the list after the removal.
 */
export function keyLeftUnused(
  status: Pick<AiModelStatus, "has_key" | "shares_key_with"> | undefined,
  remaining: readonly Pick<AiModel, "id">[],
): boolean {
  if (!status?.has_key) return false;
  return !status.shares_key_with.some((id) => remaining.some((m) => m.id === id));
}

/**
 * The name Settings › AI will show for a model you leave unnamed, as the app names it:
 * "claude-sonnet-5-5" → "Sonnet 5.5" (Anthropic says "Claude"), else the model id.
 */
export function suggestedName(provider: ProviderKind, model: string): string {
  const id = model.trim();
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id);
  if (provider === "anthropic" && match) {
    const [, family = "", major, minor] = match;
    return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
  }
  return id;
}
