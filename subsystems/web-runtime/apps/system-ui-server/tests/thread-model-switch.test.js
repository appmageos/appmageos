// Switch model and thinking level within a thread. The neutral level
// (default|low|medium|high|max) reaches each provider as its own field, only for models that
// support it; a thread's choice persists and applies from its next turn; history written by
// one provider stays valid for another.
import { describe, it, expect } from "bun:test";
import { modelProfile, nativeThinkingLevel } from "../src/server/ai/ModelProfiles.js";
import { OpenAIProvider } from "../src/server/ai/providers/OpenAIProvider.js";
import { AnthropicProvider } from "../src/server/ai/providers/AnthropicProvider.js";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** Captures the JSON body the provider would send, without any network. */
async function bodyFrom(ProviderClass, model, options, messages = [{ role: "user", content: "hi" }]) {
  const p = new ProviderClass();
  p.log = quiet;
  p.apiConfig = { apiKey: "k", model };
  p.baseUrl = "https://example.invalid";
  p.waitForRateLimit = async () => {};
  let body = null;
  const capture = async (urlOrPath, init) => {
    body = typeof init?.body === "string" ? JSON.parse(init.body) : init;
    throw new Error("captured");
  };
  p.fetchWithRetry = capture;
  p._request = async (path, payload) => { body = payload; throw new Error("captured"); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = capture;
  try { await p.chat(messages, options); } catch { /* expected */ } finally { globalThis.fetch = realFetch; }
  return body;
}

describe("model profiles", () => {
  it("offers levels only where the model supports them", () => {
    expect(modelProfile("anthropic", "claude-opus-5-5").levels).toEqual(["default", "low", "medium", "high", "max"]);
    expect(modelProfile("openai", "gpt-6.1-terra").levels).toEqual(["default", "low", "medium", "high", "max"]);
    expect(modelProfile("gemini", "gemini-3-pro").levels).toEqual(["default", "low", "medium", "high"]);
    expect(modelProfile("local-ai-engine", "qwen3-8b", { localContextMax: 32768 })).toMatchObject({ levels: ["default"], contextWindow: 32768 });
    expect(modelProfile("anthropic", "claude-haiku-4-5").levels).toEqual(["default"]);
  });
  it("maps the neutral scale to each provider's own values; default sends nothing", () => {
    expect(nativeThinkingLevel("openai", "gpt-5.2", "max")).toBe("xhigh");
    expect(nativeThinkingLevel("anthropic", "claude-sonnet-5-5", "max")).toBe("max");
    expect(nativeThinkingLevel("gemini", "gemini-3-flash", "max")).toBeNull();
    expect(nativeThinkingLevel("openai", "gpt-5.2", "default")).toBeNull();
  });
});

describe("provider requests carry the thread's thinking level", () => {
  it("Anthropic: output_config.effort", async () => {
    const body = await bodyFrom(AnthropicProvider, "claude-opus-5-5", { thinking_level: "high" });
    expect(body.output_config).toEqual({ effort: "high" });
  });
  // abc00e6f (2026-12-10): "default" is the mode's own effort on Anthropic, low for voice and
  // medium for text (anthropic-provider.test.js), not an absent field.
  it("Anthropic: default is the mode's effort", async () => {
    expect((await bodyFrom(AnthropicProvider, "claude-opus-5-5", {})).output_config).toEqual({ effort: "medium" });
    expect((await bodyFrom(AnthropicProvider, "claude-opus-5-5", { voice_mode: true })).output_config).toEqual({ effort: "low" });
  });
  it("Gemini 3+: generationConfig.thinkingConfig.thinkingLevel", async () => {
    const body = await bodyFrom(GeminiProvider, "gemini-3-pro", { thinking_level: "low" });
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
  });
  it("OpenAI reasoning models: reasoning.effort (max -> xhigh)", async () => {
    const body = await bodyFrom(OpenAIProvider, "gpt-6.1-terra", { thinking_level: "max" });
    const effort = body.reasoning?.effort ?? body.reasoning_effort;
    expect(effort).toBe("xhigh");
  });
  it("a model without levels gets no thinking field", async () => {
    const body = await bodyFrom(OpenAIProvider, "gpt-4o", { thinking_level: "high" });
    expect(body.reasoning).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
  });
});

describe("history stays valid across a provider switch", () => {
  // A turn made by Gemini: its tool call carries a provider-only thoughtSignature.
  const geminiHistory = [
    { role: "user", content: "list my files" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", thoughtSignature: "sig-abc", function: { name: "list_directory", arguments: "{\"path\":\"~\"}" } }] },
    { role: "tool", tool_call_id: "c1", name: "list_directory", content: "Documents\nPictures" },
    { role: "assistant", content: "You have Documents and Pictures." },
    { role: "user", content: "thanks, now in more detail" },
  ];
  for (const [name, Provider, model] of [["OpenAI", OpenAIProvider, "gpt-6.1-terra"], ["Anthropic", AnthropicProvider, "claude-sonnet-5-5"]]) {
    it(`${name} gets the tool call and result, without Gemini's signature`, async () => {
      const body = await bodyFrom(Provider, model, {}, geminiHistory);
      const text = JSON.stringify(body);
      expect(text).not.toContain("sig-abc");
      expect(text).not.toContain("thoughtSignature");
      expect(text).toContain("list_directory");
      expect(text).toContain("Documents");
    });
  }
});

describe("AIAgentService.setThreadModel", () => {
  async function service() {
    const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
    const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
    svc.log = quiet;
    const threads = new Map([["t1", { threadId: "t1", backendId: "openai-main", model: "gpt-6.1-terra", thinkingLevel: "high" }]]);
    svc._storeForCurrentUser = () => ({
      getThread: async (id) => threads.get(id) || null,
      setThreadModel: async (id, change) => {
        const t = { ...(threads.get(id) || { threadId: id }) };
        if (change.backendId !== undefined) t.backendId = change.backendId;
        if (change.model !== undefined) t.model = change.model;
        if (change.thinkingLevel !== undefined) t.thinkingLevel = change.thinkingLevel === "default" ? null : change.thinkingLevel;
        threads.set(id, t);
        return t;
      },
    });
    svc.getAgentConfig = async () => ({ model: "gpt-6.1-terra" });
    svc.backendManager = { listBackends: async () => [
      { id: "openai-main", providerId: "openai", models: ["gpt-6.1-terra", "gpt-4o", "text-embedding-3-small", "whisper-1"] },
      { id: "claude", providerId: "anthropic", models: ["claude-opus-5-5", "claude-haiku-4-5"] },
      { id: "local", providerId: "local-ai-engine", models: [{ id: "qwen3-8b", contextMax: 32768 }] },
      { id: "voice", providerId: "deepgram", models: ["nova-3", "deepgram-aura-tts"] },
    ] };
    return { svc, threads };
  }

  it("switches backend and model, keeping a level the new model supports", async () => {
    const { svc, threads } = await service();
    const result = await svc.setThreadModel("t1", { backendId: "claude", model: "claude-opus-5-5" });
    expect(result).toMatchObject({ backendId: "claude", model: "claude-opus-5-5", thinkingLevel: "high" });
    expect(threads.get("t1").model).toBe("claude-opus-5-5");
  });
  it("a level the new model lacks falls back to default instead of failing", async () => {
    const { svc } = await service();
    const result = await svc.setThreadModel("t1", { backendId: "local" });
    expect(result).toMatchObject({ backendId: "local", model: "qwen3-8b", thinkingLevel: "default" });
  });
  it("changes only the level when that is all that is given", async () => {
    const { svc } = await service();
    expect(await svc.setThreadModel("t1", { thinkingLevel: "low" })).toMatchObject({ backendId: "openai-main", model: "gpt-6.1-terra", thinkingLevel: "low" });
  });
  it("reports what it was before, and useDefault goes back to the default model (undo)", async () => {
    const { svc, threads } = await service();
    const switched = await svc.setThreadModel("t1", { backendId: "claude", model: "claude-opus-5-5", thinkingLevel: "max" });
    expect(switched.previous).toEqual({ backendId: "openai-main", model: "gpt-6.1-terra", thinkingLevel: "high" });
    threads.set("t2", { threadId: "t2", backendId: null, model: null, thinkingLevel: null });
    const fromDefault = await svc.setThreadModel("t2", { backendId: "claude", model: "claude-haiku-4-5" });
    expect(fromDefault.previous).toEqual({ useDefault: true, thinkingLevel: "default" });
    const back = await svc.setThreadModel("t2", fromDefault.previous);
    expect(back).toMatchObject({ backendId: null, model: null, thinkingLevel: "default" });
    expect(threads.get("t2")).toMatchObject({ backendId: null, model: null });
  });
  it("rejects unknown backends, models and levels", async () => {
    const { svc } = await service();
    await expect(svc.setThreadModel("t1", { backendId: "nope" })).rejects.toMatchObject({ code: "BACKEND_NOT_FOUND" });
    await expect(svc.setThreadModel("t1", { backendId: "claude", model: "gpt-6.1-terra" })).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    await expect(svc.setThreadModel("t1", { thinkingLevel: "extreme" })).rejects.toMatchObject({ code: "INVALID_THINKING_LEVEL" });
  });
  it("options list each model's context window and levels", async () => {
    const { svc } = await service();
    const options = await svc.getThreadModelOptions("t1");
    const claude = options.backends.find((b) => b.id === "claude");
    expect(claude.models.slice(0, 2)).toMatchObject([
      { id: "claude-opus-5-5", contextWindow: 1000000, thinkingLevels: ["default", "low", "medium", "high", "max"] },
      { id: "claude-haiku-4-5", contextWindow: 200000, thinkingLevels: ["default"] },
    ]);
    // Every chat model from the catalog for that provider, without duplicates.
    expect(claude.models.map((m) => m.id)).toContain("claude-sonnet-5-5");
    expect(new Set(claude.models.map((m) => m.id)).size).toBe(claude.models.length);
    // Embedding, speech and voice models are not offered.
    const openai = options.backends.find((b) => b.id === "openai-main");
    expect(openai.models.map((m) => m.id)).not.toContain("text-embedding-3-small");
    expect(openai.models.map((m) => m.id)).not.toContain("whisper-1");
    expect(options.backends.find((b) => b.id === "local").models[0]).toMatchObject({ id: "qwen3-8b", contextWindow: 32768, thinkingLevels: ["default"] });
  });
});

describe("Anthropic history: tool calls and thinking blocks", () => {
  it("an assistant tool call becomes a tool_use block before its tool_result; results are not duplicated as text", async () => {
    const body = await bodyFrom(AnthropicProvider, "claude-opus-5-5", {}, [
      { role: "user", content: "list" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "list_directory", arguments: "{\"path\":\"~\"}" } }] },
      { role: "tool", tool_call_id: "c1", content: "Documents" },
    ]);
    expect(body.messages[1]).toEqual({ role: "assistant", content: [{ type: "tool_use", id: "c1", name: "list_directory", input: { path: "~" } }] });
    expect(body.messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "Documents" }] });
  });
  it("Claude's thinking blocks are kept on the reply and sent back first, unchanged", async () => {
    const p = new AnthropicProvider();
    const reply = p._toCanonical({ content: [
      { type: "thinking", thinking: "", signature: "sig-1" },
      { type: "text", text: "Let me look." },
      { type: "tool_use", id: "c1", name: "list_directory", input: {} },
    ], stop_reason: "tool_use" });
    expect(reply.message.providerBlocks).toEqual({ anthropic: [{ type: "thinking", thinking: "", signature: "sig-1" }] });
    const body = await bodyFrom(AnthropicProvider, "claude-opus-5-5", {}, [
      { role: "user", content: "list" }, reply.message, { role: "tool", tool_call_id: "c1", content: "x" },
    ]);
    expect(body.messages[1].content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(body.messages[1].content[0].signature).toBe("sig-1");
  });
});
