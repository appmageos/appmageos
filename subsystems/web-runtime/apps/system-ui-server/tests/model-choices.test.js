// Follow-up: every model picker lists models grouped by the account
// they run on ("AppMage Cloud (you@…)", "Google Gemini (key …)", on this computer), each with the
// thinking levels that model supports; Auto names what the OS would pick; a model the person
// picked always beats the defaults (router-as-default, the shipped background model).
import { describe, it, expect } from "bun:test";
import { accountOf, modelChoiceGroups, modelNote } from "../src/server/ai/ModelChoices.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import { chooseBackgroundModel, isShippedDefault } from "../src/server/ai/BackgroundModel.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

const usage = {
  plan: "Free",
  models: [{ id: "appmage-gemini-4-hydrogen", weight: 1 }, { id: "appmage-gemini-3.5-flash-lite", weight: 0.5 }],
  voice: { stt: { models: [{ id: "appmage-nova-3" }] }, tts: { models: [{ id: "appmage-aura-2" }] } },
  account: { email: "demo.user@example.com", relation: "machine" },
};
const router = appMageCloudBackend(usage);
const geminiKey = { id: "cloud:gemini:acc1", name: "key acc1", type: "cloud_api", providerId: "gemini", provider: "gemini", accountId: "acc1", capabilities: ["chat", "stt", "tts"], models: [], health: "healthy" };
const geminiPlain = { id: "cloud:gemini:acc2", name: "Google (Gemini)", type: "cloud_api", providerId: "gemini", provider: "gemini", accountId: "acc2", capabilities: ["chat"], models: [], health: "healthy" };
const local = { id: "local-ai-engine", type: "local", providerId: "local-ai-engine", capabilities: ["chat", "stt", "tts"], models: ["lfm2.5-1.2b-instruct", "moonshine-tiny", "piper-en-single"], health: "healthy" };

describe("account labels", () => {
  it("names AppMage Cloud by its login and how it relates to this computer", () => {
    expect(router.account).toEqual({ email: "demo.user@example.com", relation: "machine" });
    expect(accountOf(router)).toMatchObject({ provider: "AppMage Cloud", account: "demo.user@example.com", relation: "machine", label: "AppMage Cloud (demo.user@example.com)" });
  });
  it("names an Online Accounts key by its own label, not twice by its provider", () => {
    expect(accountOf(geminiKey).label).toBe("Google Gemini (key acc1)");
    expect(accountOf(geminiPlain).label).toBe("Google Gemini");
    expect(accountOf(local)).toMatchObject({ label: "On this computer", local: true });
  });
});

describe("modelChoiceGroups", () => {
  const groups = modelChoiceGroups({ activity: "chat", backends: [geminiKey, local, router] });
  it("groups chat models by account, AppMage Cloud first and on-device last", () => {
    expect(groups.map((g) => g.label)).toEqual(["AppMage Cloud (demo.user@example.com)", "Google Gemini (key acc1)", "On this computer"]);
  });
  it("lists only what the AppMage plan allows, never voice models or the whole router catalog", () => {
    expect(groups[0].models.map((m) => m.id).sort()).toEqual(["appmage-gemini-3.5-flash-lite", "appmage-gemini-4-hydrogen"]);
  });
  it("gives each model the thinking levels it supports", () => {
    const flash = groups[1].models.find((m) => m.id === "gemini-3.5-flash-lite");
    expect(flash.thinkingLevels).toEqual(["default", "low", "medium", "high"]);
    expect(groups[2].models.find((m) => m.id === "lfm2.5-1.2b-instruct").thinkingLevels).toEqual(["default"]);
    expect(groups[0].models.find((m) => m.id === "appmage-gemini-4-hydrogen").thinkingLevels).toEqual(["default", "low", "medium", "high"]);
  });
  it("notes fast/strong and the plan weight; names come from the catalog", () => {
    const lite = groups[0].models.find((m) => m.id === "appmage-gemini-3.5-flash-lite");
    expect(lite).toMatchObject({ name: "Gemini 3.5 Flash Lite", tier: "fast", weight: 0.5, note: "Fast, low-cost" });
    expect(groups[0].models.find((m) => m.id === "appmage-gemini-4-hydrogen")).toMatchObject({ tier: "strong", weight: 1 });
    expect(modelNote(geminiKey, "gemini-3.1-pro-preview").tier).toBe("strong");
  });
  it("speech pickers list speech models per account, without thinking levels", () => {
    const stt = modelChoiceGroups({ activity: "stt", backends: [geminiKey, local, router] });
    expect(stt.map((g) => [g.id, g.models.map((m) => m.id)])).toEqual([
      [router.id, ["appmage-nova-3"]],
      [geminiKey.id, ["gemini-speech-transcription"]],
      [local.id, ["moonshine-tiny"]],
    ]);
    expect(stt.every((g) => g.models.every((m) => m.thinkingLevels.length === 1))).toBe(true);
  });
  it("an account out of credit stays listed with the reason; the live key list narrows a cloud account", () => {
    const health = new Map([[geminiKey.id, { reason: "Out of credit" }]]);
    const live = new Map([[geminiKey.id, new Set(["gemini-3.5-flash-lite"])]]);
    const out = modelChoiceGroups({ activity: "chat", backends: [geminiKey], health: { get: (id) => health.get(id) }, live });
    expect(out[0].unavailable).toEqual({ reason: "Out of credit" });
    expect(out[0].models.map((m) => m.id)).toEqual(["gemini-3.5-flash-lite"]);
  });
});

describe("AIAgentService model options", () => {
  async function service({ thread = null, resolved = null } = {}) {
    const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
    const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
    svc.log = quiet;
    svc._storeForCurrentUser = () => ({ getThread: async () => thread });
    svc.getAgentConfig = async () => ({});
    const calls = [];
    svc.backendManager = {
      listBackends: async () => [geminiKey, router],
      resolveBackend: async (params) => { calls.push(params); return resolved; },
    };
    return { svc, calls };
  }
  it("the Assistant's options are grouped by account, with the AppMage login's email (fails on the provider-only label)", async () => {
    const { svc } = await service({ resolved: { backendId: router.id, model: "appmage-gemini-3.5-flash-lite" } });
    const options = await svc.getThreadModelOptions("t1");
    expect(options.backends.map((b) => b.label)).toEqual(["AppMage Cloud (demo.user@example.com)", "Google Gemini (key acc1)"]);
    // "Default" names what a thread without its own model runs on now: the router.
    expect(options.auto).toEqual({ backendId: router.id, model: "appmage-gemini-3.5-flash-lite" });
  });
  it("Settings' Auto label asks what Auto would pick, ignoring a fixed route", async () => {
    const { svc, calls } = await service({ resolved: { backendId: geminiKey.id, model: "gemini-4-hydrogen" } });
    const out = await svc.listModelChoices("avatar");
    expect(calls[0]).toMatchObject({ activity: "avatar", capability: "chat", ignoreRouting: true });
    expect(out.groups.length).toBe(2);
  });
});

describe("resolveBackend ignoreRouting", () => {
  it("returns the Auto pick (AppMage Cloud) even when Settings fixed another account", async () => {
    const { AIBackendManager } = await import("../src/server/ai/AIBackendManager.js");
    const manager = Object.create(AIBackendManager.prototype);
    manager.listBackends = async () => [geminiKey, router];
    manager.settingsStore = { read: async () => ({ routing: { chat: { mode: "fixed", backendId: geminiKey.id, model: "gemini-4-hydrogen" } } }) };
    manager._getAuthenticatedUser = () => null;
    manager._getAccountService = async () => null;
    manager._buildResolvedExecution = async (backend, model) => ({ backendId: backend.id, model });
    expect((await manager.resolveBackend({ activity: "chat" })).backendId).toBe(geminiKey.id);
    expect((await manager.resolveBackend({ activity: "chat", ignoreRouting: true })).backendId).toBe(router.id);
  });
});

describe("the person's own background choice beats the defaults", () => {
  const backends = [
    { id: "cloud:gemini:acc1", providerId: "gemini", capabilities: ["chat"], health: "healthy" },
    { id: "cloud:gemini:acc2", providerId: "gemini", capabilities: ["chat"], health: "healthy" },
    { ...router, health: "healthy" },
  ];
  it("the shipped default goes to AppMage Cloud once signed in", () => {
    const out = chooseBackgroundModel({ setting: { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" }, backends });
    expect(out.backendId).toBe(router.id);
  });
  it("the same model picked in Settings (chosen, on an account) stays on that account (fails on old code)", () => {
    const setting = { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high", backendId: "cloud:gemini:acc2", chosen: true };
    expect(isShippedDefault(setting)).toBe(false);
    expect(chooseBackgroundModel({ setting, backends })).toMatchObject({ backendId: "cloud:gemini:acc2", model: "gemini-4-hydrogen", thinkingLevel: "high", source: "background" });
  });
  it("setBackgroundModel marks a named model as the person's choice; a thinking-only change keeps it as it was", async () => {
    const { default: AiAgentRpc } = await import("../src/server/rpc/AiAgentRpc.js");
    const rpc = Object.create(AiAgentRpc.prototype);
    let stored;
    const svc = {
      getAgentConfig: async () => (stored === undefined ? {} : { backgroundModel: stored }),
      saveAgentSettings: async ({ backgroundModel }) => { stored = backgroundModel; return { backgroundModel }; },
      backgroundModelFor: async () => stored,
    };
    rpc.appServer = { getService: async () => svc };
    expect((await rpc.setBackgroundModel({ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" })).ok).toBe(true);
    expect(stored).toEqual({ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high", chosen: true });
    await rpc.setBackgroundModel({ thinkingLevel: "low" });
    expect(stored).toEqual({ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "low", chosen: true });
  });
});

it("an on-device voice that is no longer offered is a choice only where it is downloaded", () => {
  const ids = (backend) => modelChoiceGroups({ activity: "tts", backends: [backend] })[0].models.map((m) => m.id);
  expect(ids(local)).not.toContain("piper-en-single");
  expect(ids(local)).toContain("piper-en-ljspeech");
  expect(ids({ ...local, downloaded: { tts: ["piper-en-single"] } })).toContain("piper-en-single");
});
