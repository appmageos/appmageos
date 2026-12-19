// AppMage Cloud as "the router" (2026-12-07): appmage- model ids, Deepgram voice through
// the portal signed with the AppMage account, and routing that offers the router without taking
// over the person's own accounts.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { AppMageCloudProvider } from "../src/server/ai/providers/AppMageCloudProvider.js";
import { upstreamVoiceModel, voiceFor } from "../src/server/ai/providers/AppMageCloudVoice.js";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { AI_CAPABILITIES } from "../src/server/ai/AICapabilities.js";
import { resolveRealtimeVoiceAgentConfig } from "../src/server/ai/resolveRealtimeVoiceAgentConfig.js";
import MODELS from "../src/server/ai/models.config.js";
import { chooseBackgroundModel, DEFAULT_BACKGROUND_MODEL } from "../src/server/ai/BackgroundModel.js";

const TOKEN = "tok-SECRET-123";
const USAGE = {
  plan: "Free",
  models: [{ id: "appmage-gemini-3.5-flash-lite", weight: 1 }, { id: "appmage-basic", weight: 0.5 }],
  pool: { used: 8, free: 2000 },
  voice: {
    stt: { models: [{ id: "appmage-nova-3", weight: 1 }], pool: { used: 0, free: 60, unit: "minute" } },
    tts: { models: [{ id: "appmage-aura-2", weight: 2 }], pool: { used: 0, free: 100, unit: "1k characters" } },
  },
};

function account() {
  return {
    portalUrl: async () => "https://portal.test/",
    accessToken: async () => TOKEN,
    refreshAccessToken: async () => TOKEN,
    aiUsage: async () => USAGE,
  };
}

async function provider(model) {
  const p = new AppMageCloudProvider({}, { pacer: { pause() {} } });
  await p.initialize({ model, providerSettings: { account: account() } });
  return p;
}

// A WebSocket stand-in that records how it was opened and never connects.
const RealWebSocket = globalThis.WebSocket;
let sockets;
class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url, options) { Object.assign(this, { url, options, readyState: 0, sent: [] }); sockets.push(this); }
  addEventListener() {}
  send(d) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
}

beforeEach(() => { sockets = []; globalThis.WebSocket = FakeSocket; });
afterEach(() => { globalThis.WebSocket = RealWebSocket; });

describe("router model ids", () => {
  it("the catalog lists the router's models as AppMage Cloud, apart from the same model on a Gemini key", () => {
    const byId = Object.fromEntries(MODELS.models.map((m) => [m.id, m]));
    for (const id of ["appmage-basic", "appmage-gemini-3.5-flash-lite", "appmage-gemini-4-hydrogen", "appmage-nova-3", "appmage-aura-2"]) {
      expect(byId[id]?.provider).toBe("appmage-cloud");
      expect(byId[id].name).toMatch(/^AppMage Cloud · /);
    }
    expect(byId["appmage-gemini-3.5-flash-lite"].name).toBe("AppMage Cloud · gemini-3.5-flash-lite");
    expect(byId["gemini-3.5-flash-lite"].provider).toBe("gemini"); // the direct model is unchanged
    expect(byId["appmage-nova-3"]).toMatchObject({ type: "stt", realtime: true });
    expect(byId["appmage-aura-2"]).toMatchObject({ type: "tts", realtime: true });
  });

  it("chat calls name the router model in the gateway URL", async () => {
    const p = await provider("appmage-gemini-3.5-flash-lite");
    expect(p._callUrl("streamGenerateContent")).toBe("https://portal.test/public/ai/v1/gemini/models/appmage-gemini-3.5-flash-lite:streamGenerateContent?alt=sse");
  });
});

describe("voice through the router", () => {
  it("live listening opens the portal's Deepgram path, signed with the account, with the Deepgram model name", async () => {
    const p = await provider("appmage-nova-3");
    const conn = await p.startLiveTranscription({ configOverride: { sample_rate: 16000 }, callbacks: {} });
    expect(sockets.length).toBe(1);
    const url = new URL(sockets[0].url);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe("wss://portal.test/public/ai/v1/deepgram/listen");
    expect(url.searchParams.get("model")).toBe("nova-3");
    expect(url.searchParams.get("sample_rate")).toBe("16000");
    expect(sockets[0].options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sockets[0].url).not.toContain(TOKEN);
    conn.close();
  });

  it("live speech opens the portal's speak path with a Deepgram voice", async () => {
    const p = await provider("appmage-aura-2");
    const gen = p.streamSpeech((async function* () {})(), { sample_rate: 24000 });
    const first = gen.next();
    await new Promise((r) => setTimeout(r, 10));
    const url = new URL(sockets[0].url);
    expect(url.pathname).toBe("/public/ai/v1/deepgram/speak");
    expect(url.searchParams.get("model")).toBe("aura-2-thalia-en");
    expect(sockets[0].options.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    sockets[0].onclose?.();
    await first;
    expect(voiceFor("appmage-aura-2", "aura-2-andromeda-en")).toBe("aura-2-andromeda-en");
    expect(voiceFor("appmage-aura", null)).toBe("aura-asteria-en");
    expect(upstreamVoiceModel("appmage-nova-3")).toBe("nova-3");
  });

  it("a direct Deepgram account still signs with its own key", async () => {
    const p = new DeepgramProvider({}, {});
    await p.initialize({ apiKey: "DGKEY", model: "nova-3" });
    await p.startLiveTranscription({ callbacks: {} });
    expect(new URL(sockets[0].url).host).toBe("api.deepgram.com");
    expect(sockets[0].options.headers.Authorization).toBe("Token DGKEY");
  });

  it("the realtime voice config gives the router a Deepgram voice", async () => {
    const cfg = await resolveRealtimeVoiceAgentConfig({}, { sttRealtimeProvider: "appmage-cloud", sttRealtimeModel: "appmage-nova-3", ttsStreamingProvider: "appmage-cloud", ttsStreamingModel: "appmage-aura-2" });
    expect(cfg).toMatchObject({ sttProvider: "appmage-cloud", sttModel: "appmage-nova-3", ttsProvider: "appmage-cloud", ttsModel: "appmage-aura-2", ttsVoice: "aura-2-thalia-en" });
  });
});

/** A backend manager with the given online accounts and the AppMage Cloud source. */
function manager(accounts, { defaultAccount = null } = {}) {
  const accountService = {
    listAccounts: async () => accounts,
    resolveCredentials: async () => ({ apiKey: "k" }),
    _serviceDefaults: defaultAccount ? { ai: defaultAccount } : {},
  };
  const m = new AIBackendManager({ getService: (name) => (name === "UserAccountService" ? accountService : null) }, { isRegisteredProvider: () => true }, null);
  m.registerBackendSource(async () => appMageCloudBackend(USAGE));
  return m;
}
const deepgramAccount = { id: "dg1", providerId: "deepgram", services: { ai: { enabled: true } } };
const geminiAccount = { id: "g1", providerId: "gemini", services: { ai: { enabled: true } } };

describe("the router is the default once the AppMage account is signed in", () => {
  it("the backend carries voice when the portal serves it", () => {
    const b = appMageCloudBackend(USAGE);
    expect(b.capabilities).toEqual(expect.arrayContaining(["chat", "stt-realtime", "tts", "tts-streaming"]));
    expect(b.models).toEqual(["appmage-basic", "appmage-gemini-3.5-flash-lite", "appmage-nova-3", "appmage-aura-2"]);
    expect(appMageCloudBackend({ ...USAGE, voice: null }).capabilities).not.toContain("stt-realtime");
  });

  it("the backend carries this period's AI usage per person for Settings (none when the portal has none)", () => {
    const usage = { scope: "me", since: null, me: { name: "ann", me: true, units: 3, share: 1, ofPool: 0.002, models: [], listeningMinutes: 0, speechCharacters: 0 } };
    expect(appMageCloudBackend({ ...USAGE, usage }).cloud.usage).toEqual(usage);
    expect(appMageCloudBackend(USAGE).cloud.usage).toBeNull();
  });

  it("auto routing picks the router for chat and voice even with the person's own accounts", async () => {
    const m = manager([geminiAccount, deepgramAccount], { defaultAccount: "g1" });
    expect(await m.resolveBackend({ capability: AI_CAPABILITIES.STT_REALTIME })).toMatchObject({ providerId: "appmage-cloud", model: "appmage-nova-3" });
    expect(await m.resolveBackend({ capability: AI_CAPABILITIES.TTS })).toMatchObject({ providerId: "appmage-cloud", model: "appmage-aura-2" });
    expect(await m.resolveBackend({ capability: AI_CAPABILITIES.CHAT })).toMatchObject({ providerId: "appmage-cloud", model: "appmage-basic" });
  });

  it("an explicit choice wins: a fixed route, a thread's account, a named model", async () => {
    const m = manager([geminiAccount, deepgramAccount], { defaultAccount: "g1" });
    expect((await m.resolveBackend({ capability: AI_CAPABILITIES.STT_REALTIME, mode: "fixed", backendId: "deepgram" })).providerId).toBe("deepgram");
    expect((await m.resolveBackend({ capability: AI_CAPABILITIES.CHAT, threadBackendId: "cloud:gemini:g1", threadModel: "gemini-3.5-flash-lite" })))
      .toMatchObject({ providerId: "gemini", model: "gemini-3.5-flash-lite" });
    expect((await m.resolveBackend({ capability: AI_CAPABILITIES.CHAT, model: "gemini-4-hydrogen" })).providerId).toBe("gemini");
    expect(await m.resolveBackend({ capability: AI_CAPABILITIES.CHAT, mode: "fixed", backendId: "appmage-cloud", model: "appmage-gemini-4-hydrogen" }))
      .toMatchObject({ providerId: "appmage-cloud", model: "appmage-gemini-4-hydrogen" });
  });

  it("without the AppMage account nothing changes", async () => {
    const m = manager([geminiAccount, deepgramAccount], { defaultAccount: "g1" });
    m.backendSources = [];
    expect((await m.resolveBackend({ capability: AI_CAPABILITIES.CHAT })).providerId).toBe("gemini");
    expect((await m.resolveBackend({ capability: AI_CAPABILITIES.STT_REALTIME })).providerId).toBe("deepgram");
  });

  it("background agents run on the router while the background setting is the shipped default", () => {
    const cloud = appMageCloudBackend(USAGE);
    const gemini = { id: "cloud:gemini:g1", providerId: "gemini", capabilities: ["chat"], health: "healthy" };
    // Free has no hydrogen: a direct Gemini account keeps the strong model; without one, the
    // plan's strongest router model.
    expect(chooseBackgroundModel({ setting: { ...DEFAULT_BACKGROUND_MODEL }, backends: [gemini, cloud] })).toMatchObject({ backendId: "cloud:gemini:g1", model: "gemini-4-hydrogen" });
    expect(chooseBackgroundModel({ setting: { ...DEFAULT_BACKGROUND_MODEL }, backends: [cloud] })).toMatchObject({ backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite", source: "background" });
    const pro = appMageCloudBackend({ ...USAGE, models: [...USAGE.models, { id: "appmage-gemini-4-hydrogen", weight: 4 }] });
    expect(chooseBackgroundModel({ setting: DEFAULT_BACKGROUND_MODEL, backends: [gemini, pro] }).model).toBe("appmage-gemini-4-hydrogen");
    // A model the person picked wins; so does the conversation's own model (null).
    expect(chooseBackgroundModel({ setting: { provider: "gemini", model: "gemini-3.5-flash" }, backends: [gemini, cloud] })).toMatchObject({ backendId: "cloud:gemini:g1", model: "gemini-3.5-flash" });
    expect(chooseBackgroundModel({ setting: null, parent: { backendId: "cloud:gemini:g1", model: "m" }, backends: [gemini, cloud] }).source).toBe("parent");
    expect(chooseBackgroundModel({ setting: DEFAULT_BACKGROUND_MODEL, backends: [gemini] }).backendId).toBe("cloud:gemini:g1");
  });
});

describe("the account's usage carries the router's voice", () => {
  it("aiUsage keeps the voice models and pools the portal reports", async () => {
    const { default: AppMageAccountService } = await import("../src/server/services/AppMageAccountService.js");
    const service = new AppMageAccountService({ io: { emit() {} }, getService: async () => null }, {});
    service.item = async () => ({ load: async () => ({ secret: "R", attributes: { scope: "account ai", portalUrl: "https://portal.test" } }) });
    service.accessToken = async () => TOKEN;
    service.fetch = async () => ({ ok: true, json: async () => ({ ok: true, ...USAGE }) });
    const usage = await service.aiUsage({ fresh: true });
    expect(usage.voice).toEqual(USAGE.voice); // used to be dropped, so the router never offered voice
    expect(appMageCloudBackend(usage).capabilities).toContain("stt-realtime");
  });
});
