// The Assistant's model picker offers only models the connected account can use.
import { describe, it, expect } from "bun:test";
import { ProviderModelList } from "../src/server/ai/ProviderModelList.js";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";
import { OpenAIProvider } from "../src/server/ai/providers/OpenAIProvider.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

describe("ProviderModelList", () => {
  it("returns the provider's ids and caches them", async () => {
    let calls = 0;
    const list = new ProviderModelList({ getProvider: async () => ({ listModels: async () => { calls++; return ["a", "b"]; } }) });
    expect([...(await list.available("openai"))]).toEqual(["a", "b"]);
    await list.available("openai");
    expect(calls).toBe(1);
  });
  it("returns null when the list fails or is slow, without throwing", async () => {
    const failing = new ProviderModelList({ log: quiet, getProvider: async () => ({ listModels: async () => { throw new Error("401"); } }) });
    expect(await failing.available("openai")).toBeNull();
    const slow = new ProviderModelList({ waitMs: 10, getProvider: async () => ({ listModels: () => new Promise((r) => setTimeout(() => r(["x"]), 60)) }) });
    expect(await slow.available("gemini")).toBeNull();
    await new Promise((r) => setTimeout(r, 80));
    expect([...(await slow.available("gemini"))]).toEqual(["x"]); // finished in the background
  });
});

describe("provider model lists", () => {
  async function withFetch(response, fn) {
    const real = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => { urls.push(String(url)); return { ok: true, json: async () => response }; };
    try { return { result: await fn(), urls }; } finally { globalThis.fetch = real; }
  }
  it("Gemini: strips models/ and drops models that cannot chat", async () => {
    const p = new GeminiProvider(); p.apiConfig = { apiKey: "k" }; p.baseUrl = "https://x.invalid";
    const { result } = await withFetch({ models: [
      { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
      { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
    ] }, () => p.listModels());
    expect(result).toEqual(["gemini-3.5-flash-lite"]);
  });
  it("OpenAI: data[].id", async () => {
    const p = new OpenAIProvider(); p.apiConfig = { apiKey: "k" }; p.baseUrl = "https://x.invalid";
    const { result } = await withFetch({ data: [{ id: "gpt-5.5" }, { id: "gpt-5-mini" }] }, () => p.listModels());
    expect(result).toEqual(["gpt-5.5", "gpt-5-mini"]);
  });
});

describe("AIAgentService.getThreadModelOptions", () => {
  async function service(liveIds) {
    const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
    const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
    svc.log = quiet;
    svc._storeForCurrentUser = () => ({ getThread: async () => ({ threadId: "t1", backendId: "openai-main", model: "gpt-5.4" }) });
    svc.getAgentConfig = async () => ({});
    svc.backendManager = { listBackends: async () => [
      { id: "openai-main", type: "cloud_api", providerId: "openai", models: ["gpt-6.1-terra", "gpt-5.4", "gpt-5-mini"] },
      { id: "local", type: "local", providerId: "local-ai-engine", models: [{ id: "qwen3-8b", contextMax: 32768 }] },
    ] };
    svc.providerModels = new ProviderModelList({ getProvider: async () => ({ listModels: async () => liveIds }) });
    return svc;
  }
  it("offers only the models the account lists, plus the thread's own model", async () => {
    const svc = await service(["gpt-6.1-terra", "gpt-5-mini", "dall-e-3"]);
    const openai = (await svc.getThreadModelOptions("t1")).backends.find((b) => b.id === "openai-main");
    expect(openai.models.map((m) => m.id).sort()).toEqual(["gpt-5-mini", "gpt-5.4", "gpt-6.1-terra"]);
  });
  it("leaves local backends alone", async () => {
    const svc = await service(["gpt-5-mini"]);
    const local = (await svc.getThreadModelOptions("t1")).backends.find((b) => b.id === "local");
    expect(local.models.map((m) => m.id)).toEqual(["qwen3-8b"]);
  });
});
