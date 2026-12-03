import { describe, expect, it } from "vitest";
import type { AiModel, AiModelStatus, AiSettings } from "@/ipc/types";
import {
  hostOf,
  isLocalServer,
  keyChoices,
  keyIdAfterSave,
  keyLeftUnused,
  needsKey,
  suggestedName,
  withModel,
  withModelChanged,
  withModelRestored,
  withNewModel,
  withoutModel,
} from "./aiModels";

const model = (m: Partial<AiModel> & Pick<AiModel, "id" | "provider" | "model">): AiModel => ({
  base_url: null,
  name: null,
  key_id: null,
  ...m,
});

const ai: AiSettings = {
  models: [
    model({ id: "a", provider: "anthropic", model: "claude-sonnet-5-5" }),
    model({ id: "b", provider: "anthropic", model: "claude-haiku-5-5" }),
  ],
  model_id: "a",
  small_model_id: "b",
  auto_apply_edits: false,
  conversation_retention_days: 7,
  suggestions: true,
  note_summaries: true,
  before_cilica: null,
};

const status = (m: AiModel, s: Partial<AiModelStatus> = {}): AiModelStatus => ({
  id: m.id,
  provider: m.provider,
  model: m.model,
  base_url: m.base_url,
  name: m.name ?? m.model,
  provider_name: "Anthropic",
  on_device: false,
  has_key: true,
  key_hint: "a91f",
  shares_key_with: [],
  ready: true,
  problem: null,
  ...s,
});

describe("withModel", () => {
  it("adds a model with a fresh id, no name and the provider's key", () => {
    const next = withModel(ai, { provider: "ollama", model: "qwen3:8b", base_url: " " });
    expect(next.ai.models).toHaveLength(3);
    expect(next.ai.models[2]).toEqual({
      id: next.id,
      provider: "ollama",
      model: "qwen3:8b",
      base_url: null,
      name: null,
      key_id: null,
    });
    expect(next.ai.model_id).toBe("a");
  });

  it("keeps a name and key id, and drops a blank name", () => {
    const named = withModel(ai, {
      provider: "anthropic",
      model: "claude-opus-5-5",
      base_url: null,
      name: " Deep thinker ",
      key_id: "k1",
    });
    expect(named.ai.models[2]).toMatchObject({ name: "Deep thinker", key_id: "k1" });
    const blank = withModel(ai, {
      provider: "anthropic",
      model: "claude-opus-5-5",
      base_url: null,
      name: "  ",
    });
    expect(blank.ai.models[2]?.name).toBeNull();
  });

  it("does not add the same model twice", () => {
    const next = withModel(ai, { provider: "anthropic", model: "claude-haiku-5-5", base_url: "" });
    expect(next).toEqual({ ai, id: "b" });
  });

  it("keeps the same name on two servers apart", () => {
    const one = withModel(ai, { provider: "openai_compat", model: "m", base_url: "https://a/v1" });
    const two = withModel(one.ai, {
      provider: "openai_compat",
      model: "m",
      base_url: "https://b/v1",
    });
    expect(two.ai.models).toHaveLength(4);
    expect(two.id).not.toBe(one.id);
  });
});

describe("withNewModel", () => {
  const empty: AiSettings = { ...ai, models: [], model_id: "", small_model_id: "" };

  it("makes the first model the standard and the small model", () => {
    const next = withNewModel(empty, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      base_url: null,
    });
    expect(next.ai).toMatchObject({ model_id: next.id, small_model_id: next.id });
  });

  it("leaves the jobs alone when they are taken", () => {
    const next = withNewModel(ai, { provider: "ollama", model: "qwen3:8b", base_url: null });
    expect(next.ai).toMatchObject({ model_id: "a", small_model_id: "b" });
  });

  it("makes Claude Code the standard model but never the small one", () => {
    const next = withNewModel(empty, { provider: "claude_code", model: "", base_url: null });
    expect(next.ai.model_id).toBe(next.id);
    expect(next.ai.small_model_id).toBe("");
    const beside = withNewModel(ai, { provider: "claude_code", model: "", base_url: null });
    expect(beside.ai).toMatchObject({ model_id: beside.id, small_model_id: "b" });
  });

  it("takes the small job when only Claude Code could have it", () => {
    const bridged = withNewModel(empty, { provider: "claude_code", model: "", base_url: null });
    const next = withNewModel(bridged.ai, {
      provider: "ollama",
      model: "qwen3:8b",
      base_url: null,
    });
    expect(next.ai).toMatchObject({ model_id: bridged.id, small_model_id: next.id });
  });
});

describe("withModelChanged", () => {
  it("changes one model, trimming its name and server", () => {
    const next = withModelChanged(ai, "b", {
      name: " Quick ",
      model: "claude-haiku-5-6",
      base_url: " ",
      key_id: "k2",
    });
    expect(next.models[1]).toEqual({
      id: "b",
      provider: "anthropic",
      model: "claude-haiku-5-6",
      base_url: null,
      name: "Quick",
      key_id: "k2",
    });
    expect(next.models[0]).toBe(ai.models[0]);
    expect(withModelChanged(next, "b", { name: "" }).models[1]?.name).toBeNull();
  });
});

describe("withoutModel", () => {
  it("moves the standard job to another model", () => {
    const next = withoutModel(ai, "a");
    expect(next).toMatchObject({ model_id: "b", small_model_id: "b" });
    expect(next?.models.map((m) => m.id)).toEqual(["b"]);
  });

  it("moves the small job to a model that can do small tasks", () => {
    const bridged: AiSettings = {
      ...ai,
      models: [model({ id: "cc", provider: "claude_code", model: "" }), ...ai.models],
    };
    expect(withoutModel(bridged, "b")).toMatchObject({ model_id: "a", small_model_id: "a" });
  });

  it("leaves the choices alone when the model had no job", () => {
    const three = withModel(ai, { provider: "ollama", model: "qwen3:8b", base_url: null });
    expect(withoutModel(three.ai, three.id)).toEqual(ai);
  });

  it("never removes the last model, and ignores an unknown id", () => {
    const one = withoutModel(ai, "a") as AiSettings;
    expect(withoutModel(one, "b")).toBeNull();
    expect(withoutModel(ai, "nope")).toBe(ai);
  });
});

describe("withModelRestored", () => {
  it("puts a removed model back in place with the jobs it had", () => {
    const removed = withoutModel(ai, "a") as AiSettings;
    expect(withModelRestored(removed, ai, { id: "a" })).toEqual(ai);
  });

  it("keeps a job chosen again after the removal", () => {
    const three = withModel(ai, { provider: "ollama", model: "qwen3:8b", base_url: null, id: "c" });
    const removed = withoutModel(three.ai, "a") as AiSettings;
    const chosen = { ...removed, model_id: "c" };
    expect(withModelRestored(chosen, three.ai, { id: "a" })).toMatchObject({
      models: three.ai.models,
      model_id: "c",
    });
  });

  it("does nothing when the model is back already or unknown", () => {
    expect(withModelRestored(ai, ai, { id: "a" })).toBe(ai);
    expect(withModelRestored(ai, ai, { id: "nope" })).toBe(ai);
  });
});

describe("servers and keys", () => {
  it("knows which servers need a key", () => {
    expect(needsKey("anthropic", null)).toBe(true);
    expect(needsKey("openai_compat", "https://openrouter.ai/api/v1")).toBe(true);
    expect(needsKey("openai_compat", "http://localhost:1234/v1")).toBe(false);
    expect(needsKey("ollama", null)).toBe(false);
    expect(needsKey("claude_code", null)).toBe(false);
    expect(isLocalServer("http://127.0.0.1:8080")).toBe(true);
    expect(isLocalServer("https://localhost.example.com")).toBe(false);
    expect(hostOf("https://user:pw@OpenRouter.ai/api/v1")).toBe("openrouter.ai");
    expect(hostOf("  ")).toBeNull();
  });

  it("offers each saved key of the same provider and server once", () => {
    const groq = model({
      id: "g",
      provider: "openai_compat",
      model: "llama",
      base_url: "https://api.groq.com/openai/v1",
      key_id: "kg",
    });
    const models = [
      ...ai.models,
      model({ id: "c", provider: "anthropic", model: "claude-opus-5-5", key_id: "k1" }),
      model({ id: "d", provider: "anthropic", model: "claude-opus-5-6", key_id: "k2" }),
      groq,
    ];
    const statuses = [
      status(models[0] as AiModel, { name: "Sonnet 5.5", shares_key_with: ["b"] }),
      status(models[1] as AiModel, { shares_key_with: ["a"] }),
      status(models[2] as AiModel, { name: "Opus 5.5", key_hint: "77aa" }),
      status(models[3] as AiModel, { has_key: false, key_hint: null }),
      status(groq),
    ];
    expect(keyChoices(models, statuses, "anthropic", null)).toEqual([
      { modelId: "a", keyId: null, label: "Sonnet 5.5", hint: "a91f" },
      { modelId: "c", keyId: "k1", label: "Opus 5.5", hint: "77aa" },
    ]);
    // Editing Sonnet: its own key is not offered, Haiku's (the same one) is.
    expect(keyChoices(models, statuses, "anthropic", null, "a").map((c) => c.modelId)).toEqual([
      "b",
      "c",
    ]);
    expect(
      keyChoices(models, statuses, "openai_compat", "https://api.groq.com/openai/v1/").map(
        (c) => c.modelId,
      ),
    ).toEqual(["g"]);
    expect(keyChoices(models, statuses, "openai_compat", "https://openrouter.ai/api/v1")).toEqual(
      [],
    );
    expect(keyChoices(models, statuses, "ollama", null)).toEqual([]);
    expect(keyChoices(models, undefined, "anthropic", null)).toEqual([]);
  });

  it("decides which key entry a saved model reads", () => {
    const change = {
      share: null,
      newKey: false,
      onlyThis: false,
      serverMoved: false,
      hadKey: true,
    };
    // Nothing about the key changed.
    expect(keyIdAfterSave("k1", change)).toBe("k1");
    expect(keyIdAfterSave(null, change)).toBeNull();
    // Sharing takes the other model's entry, the provider's one included.
    expect(keyIdAfterSave("k1", { ...change, share: { keyId: "k2" } })).toBe("k2");
    expect(keyIdAfterSave("k1", { ...change, share: { keyId: null } })).toBeNull();
    // A replaced key stays in the entry the model reads, for everyone sharing it…
    expect(keyIdAfterSave("k1", { ...change, newKey: true })).toBe("k1");
    expect(keyIdAfterSave(null, { ...change, newKey: true })).toBeNull();
    // …unless it is for this model only, it had no key, or it leaves its provider's server.
    const fresh = (c: Partial<typeof change>, current: string | null = null) =>
      keyIdAfterSave(current, { ...change, newKey: true, ...c });
    expect(fresh({ onlyThis: true }, "k1")).not.toMatch(/^(k1)?$/);
    expect(fresh({ hadKey: false })).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh({ serverMoved: true })).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh({ hadKey: false }, "k1")).toBe("k1");
  });

  it("frees a key only when no model left reads it", () => {
    const shared = { has_key: true, shares_key_with: ["b"] };
    expect(keyLeftUnused(shared, [{ id: "b" }])).toBe(false);
    expect(keyLeftUnused(shared, [{ id: "c" }])).toBe(true);
    expect(keyLeftUnused({ has_key: false, shares_key_with: [] }, [])).toBe(false);
    expect(keyLeftUnused(undefined, [])).toBe(false);
  });

  it("suggests the name Settings will show", () => {
    expect(suggestedName("anthropic", "claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(suggestedName("anthropic", "claude-opus-5")).toBe("Opus 5");
    expect(suggestedName("openai_compat", " openai/gpt-5 ")).toBe("openai/gpt-5");
  });
});
