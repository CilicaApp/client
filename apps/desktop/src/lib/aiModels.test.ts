import { describe, expect, it } from "vitest";
import type { AiSettings } from "@/ipc/types";
import { keyHolders, withModel, withoutModel } from "./aiModels";

const ai: AiSettings = {
  models: [
    { id: "a", provider: "anthropic", model: "claude-sonnet-5-5", base_url: null },
    { id: "b", provider: "anthropic", model: "claude-haiku-5-5", base_url: null },
  ],
  model_id: "a",
  small_model_id: "b",
  auto_apply_edits: false,
  conversation_retention_days: 7,
  suggestions: true,
  note_summaries: true,
  before_cilica: null,
};

describe("withModel", () => {
  it("adds a model with a fresh id", () => {
    const next = withModel(ai, { provider: "ollama", model: "qwen3:8b", base_url: " " });
    expect(next.ai.models).toHaveLength(3);
    expect(next.ai.models[2]).toMatchObject({ id: next.id, model: "qwen3:8b", base_url: null });
    expect(next.ai.model_id).toBe("a");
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

describe("withoutModel", () => {
  it("moves the standard job to another model", () => {
    const next = withoutModel(ai, "a");
    expect(next).toMatchObject({ model_id: "b", small_model_id: "b" });
    expect(next?.models.map((m) => m.id)).toEqual(["b"]);
  });

  it("moves the small job to a model that can do small tasks", () => {
    const bridged: AiSettings = {
      ...ai,
      models: [{ id: "cc", provider: "claude_code", model: "", base_url: null }, ...ai.models],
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

describe("keyHolders", () => {
  it("lists one key per provider and server", () => {
    const models = [
      ...ai.models,
      { id: "c", provider: "openai_compat", model: "x", base_url: "https://openrouter.ai/api/v1" },
      { id: "d", provider: "openai_compat", model: "y", base_url: "https://openrouter.ai/api/v1" },
      {
        id: "e",
        provider: "openai_compat",
        model: "z",
        base_url: "https://api.groq.com/openai/v1",
      },
      { id: "f", provider: "ollama", model: "qwen3:8b", base_url: null },
    ] satisfies AiSettings["models"];
    expect(keyHolders(models)).toEqual([
      { kind: "anthropic", base_url: null },
      { kind: "openai_compat", base_url: "https://openrouter.ai/api/v1" },
      { kind: "openai_compat", base_url: "https://api.groq.com/openai/v1" },
    ]);
  });
});
