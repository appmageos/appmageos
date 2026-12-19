// One control box for the conversation -- permission profile, model (with search),
// thinking level and run mode -- shared with MageLink Chat through agentControls.js. The thinking
// choices are the running model's own and are drawn again when the model changes; a model change
// keeps a level only when the new model offers it.
import { test, expect } from "bun:test";
import { controlView, modelChangeParams, levelChangeParams, thinkingLevelsFor, validLevel, applyModelResult, RUN_MODES } from "../src/client/components/agentControls.js";
import { AgentControlBox } from "../src/client/components/AgentControlBox.js";

const backends = [
  { id: "appmage-cloud", providerId: "appmage-cloud", label: "AppMage Cloud (you@example.com)", relation: "machine", models: [
    { id: "appmage-gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", tier: "fast", note: "Fast, low-cost", weight: 0.5, thinkingLevels: ["default", "low", "medium", "high"] },
    { id: "appmage-gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinkingLevels: ["default", "low", "medium", "high"] },
  ] },
  { id: "o", providerId: "openai", label: "OpenAI", models: [
    { id: "gpt-5.5", thinkingLevels: ["default", "low", "medium", "high", "max"] },
    { id: "gpt-5-mini", thinkingLevels: ["low", "medium", "high"] },
    { id: "gpt-6.1-terra", thinkingLevels: ["default", "low", "medium", "high", "max"] },
  ] },
  { id: "local", providerId: "local-ai-engine", label: "On this computer", local: true, models: [{ id: "qwen3-8b", thinkingLevels: ["default"] }] },
  { id: "x", providerId: "deepseek", label: "Out of credit", unavailable: { reason: "Out of credit" }, models: [{ id: "deepseek-v4", thinkingLevels: ["default"] }] },
];
const options = (over = {}) => ({ backendId: "o", model: "gpt-5.5", thinkingLevel: "max", backends, auto: { backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite" }, ...over });
const permission = { profile: { id: "p1", sourceId: "default", name: "Default" }, mode: "assisted", autoFallback: false, updateAvailable: false };
const profiles = { defaultId: "default", profiles: [{ id: "default", name: "Default" }, { id: "dev", name: "Developer", description: "Shell and files" }] };

test("one box: model, level, profile and mode from the three server answers", () => {
  const view = controlView({ options: options(), permission, profiles });
  expect(view.visible).toBe(true);
  expect(view.summary.modelLabel).toBe("GPT-5.5 · Max");
  expect(view.summary.permissionLabel).toBe("Ask first"); // the default profile is not repeated
  expect(view.summary.mode).toBe("assisted");
  expect(view.summary.icon).toBe("bi-openai");
  expect(view.mode.modes.map((m) => m.id)).toEqual(RUN_MODES.map((m) => m.id));
  expect(view.profile.items.find((p) => p.active).id).toBe("default");
  const dev = controlView({ options: options(), permission: { ...permission, profile: { id: "p2", sourceId: "dev", name: "Developer" }, mode: "auto" }, profiles });
  expect(dev.summary.permissionLabel).toBe("Developer · Auto");
});

test("the thinking levels are the running model's own and change with the model", () => {
  expect(controlView({ options: options() }).thinking.levels.map((l) => l.id)).toEqual(["default", "low", "medium", "high", "max"]);
  // gpt-5-mini offers no Auto: its own three, and the stored "max" is not offered.
  const mini = controlView({ options: options({ model: "gpt-5-mini", thinkingLevel: "max" }) });
  expect(mini.thinking.levels.map((l) => l.id)).toEqual(["low", "medium", "high"]);
  expect(mini.thinking.current).toBe("low");
  // One level only: no thinking choice at all.
  expect(controlView({ options: options({ backendId: "local", model: "qwen3-8b", thinkingLevel: "default" }) }).thinking.visible).toBe(false);
  // On the default model the levels are what Default runs on now.
  const def = controlView({ options: options({ backendId: null, model: null, thinkingLevel: "high" }) });
  expect(def.thinking.levels.map((l) => l.id)).toEqual(["default", "low", "medium", "high"]);
  expect(def.model.defaultRow).toMatchObject({ label: "Default — Gemini 3.5 Flash Lite", active: true });
  expect(def.summary.modelLabel).toBe("Gemini 3.5 Flash Lite · High");
});

test("picking a model keeps a level it offers, else Auto, else its first", () => {
  const o = options(); // gpt-5.5 at max
  expect(modelChangeParams(o, "t1", { backendId: "o", model: "gpt-6.1-terra" })).toEqual({ threadId: "t1", backendId: "o", model: "gpt-6.1-terra", thinkingLevel: "max" });
  expect(modelChangeParams(o, "t1", { backendId: "appmage-cloud", model: "appmage-gemini-4-hydrogen" }).thinkingLevel).toBe("default");
  expect(modelChangeParams(o, "t1", { backendId: "o", model: "gpt-5-mini" }).thinkingLevel).toBe("low");
  expect(modelChangeParams(o, "t1", { backendId: "local", model: "qwen3-8b" }).thinkingLevel).toBe("default");
  expect(modelChangeParams(options({ thinkingLevel: "high" }), "t1", null)).toEqual({ threadId: "t1", useDefault: true, thinkingLevel: "high" });
  expect(levelChangeParams(options({ backendId: null, model: null }), "t1", "max")).toEqual({ threadId: "t1", useDefault: true, thinkingLevel: "default" });
  expect(levelChangeParams(o, "t1", "low")).toEqual({ threadId: "t1", backendId: "o", model: "gpt-5.5", thinkingLevel: "low" });
  expect(thinkingLevelsFor(null)).toEqual(["default"]);
  expect(validLevel(["low", "high"], "max")).toBe("low");
});

test("model search narrows by model, note or account; out-of-credit accounts stay listed but disabled", () => {
  const all = controlView({ options: options() });
  expect(all.model.searchable).toBe(true); // 7 models
  expect(controlView({ options: options(), query: "hydrogen" }).model.groups.map((g) => g.models.map((m) => m.id))).toEqual([["appmage-gemini-4-hydrogen"]]);
  expect(controlView({ options: options(), query: "you@example" }).model.groups.map((g) => g.id)).toEqual(["appmage-cloud"]);
  const none = controlView({ options: options(), query: "zzz" });
  expect(none.model.empty).toBe(true);
  expect(none.model.defaultRow).toBeNull();
  const credit = all.model.groups.find((g) => g.id === "x");
  expect(credit.unavailable).toBe("Out of credit");
  expect(credit.models[0].disabled).toBe(true);
});

test("a failed answer hides only its own part of the box", () => {
  const noModel = controlView({ options: { error: "boom" }, permission, profiles });
  expect(noModel.visible).toBe(true);
  expect(noModel.model.visible).toBe(false);
  expect(noModel.mode.visible).toBe(true);
  expect(controlView({}).visible).toBe(false);
});

// The box writes through the same AiAgentRpc calls MageLink makes, and draws the thinking choices
// again from the new model's levels after a model change.
test("AgentControlBox: a model change writes one setThreadModel with a valid level and redraws the levels", async () => {
  const calls = [];
  const host = { threadId: "t1", t: (k, v) => (v ? k.replace(/\{\{(\w+)\}\}/g, (_, n) => v[n]) : k), log: { warn() {} }, notify() {},
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "AiAgentRpc.setThreadModel") return { threadId: params.threadId, backendId: params.backendId ?? null, model: params.model ?? null, thinkingLevel: params.thinkingLevel };
      if (method === "AiAgentRpc.setThreadRunMode") return { ...permission, mode: params.mode };
      return null;
    } };
  const box = new AgentControlBox(host);
  box.state = { options: options(), permission, profiles };
  expect(box.view().thinking.levels.map((l) => l.id)).toEqual(["default", "low", "medium", "high", "max"]);
  await box.setModel({ backendId: "o", model: "gpt-5-mini" });
  expect(calls).toEqual([["AiAgentRpc.setThreadModel", { threadId: "t1", backendId: "o", model: "gpt-5-mini", thinkingLevel: "low" }]]);
  expect(box.view().thinking.levels.map((l) => l.id)).toEqual(["low", "medium", "high"]);
  expect(box.view().summary.modelLabel).toBe("GPT-5 Mini · Low");
  await box.setModel({ backendId: "o", model: "gpt-5-mini" }); // same model: nothing written
  expect(calls.length).toBe(1);
  await box.setLevel("high");
  expect(calls[1]).toEqual(["AiAgentRpc.setThreadModel", { threadId: "t1", backendId: "o", model: "gpt-5-mini", thinkingLevel: "high" }]);
  await box.setMode("locked");
  expect(calls[2]).toEqual(["AiAgentRpc.setThreadRunMode", { threadId: "t1", mode: "locked" }]);
  expect(box.view().summary.permissionLabel).toBe("Locked");
  // A change made elsewhere to this thread updates the box; another thread's does not.
  box.applyRemoteModel({ threadId: "other", backendId: "local", model: "qwen3-8b", thinkingLevel: "default" });
  expect(box.state.options.model).toBe("gpt-5-mini");
  box.applyRemoteModel({ threadId: "t1", backendId: "local", model: "qwen3-8b", thinkingLevel: "default" });
  expect(box.view().thinking.visible).toBe(false);
  expect(applyModelResult(null, {})).toBeNull();
});

// Live 2026-12-08: ".agc-note { display: flex }" beat the hidden attribute, so "Auto paused" showed
// in Ask first mode. Every hidden part of the popover must really disappear.
test("hidden parts of the control box popover are not displayed by their own display rule", () => {
  const css = AgentControlBox.styles;
  expect(css).toMatch(/\.agc-pop \[hidden\]\s*\{\s*display:\s*none !important/);
  for (const cls of ["agc-note", "agc-update", "agc-sec", "agc-search"]) {
    const rule = css.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`));
    if (rule && /display:\s*(flex|grid|block|inline-flex)/.test(rule[1])) expect(css).toMatch(/\.agc-pop \[hidden\]/);
  }
});

// 2026-12-09 showcase take: after New chat the box still showed the previous conversation's Auto
// while the new one loaded, so pressing Auto was "no change" and the new chat ran in Ask first
// (a Projects approval card sat on screen for four minutes). Reproduced live on the default VM.
test("AgentControlBox: a new conversation never shows or keeps the previous one's run mode", async () => {
  const calls = [];
  const stored = { "t-old": "auto", "t-new": "assisted" };
  let releaseNew;
  const newLoaded = new Promise((resolve) => { releaseNew = resolve; });
  const host = { threadId: "t-old", t: (k) => k, log: { warn() {} }, notify() {},
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "AiAgentRpc.getThreadModelOptions") return options();
      if (method === "AiAgentRpc.listPermissionProfiles") return profiles;
      if (method === "AiAgentRpc.getThreadPermissionState") {
        if (params.threadId === "t-new") await newLoaded;
        return { ...permission, threadId: params.threadId, mode: stored[params.threadId] };
      }
      if (method === "AiAgentRpc.setThreadRunMode") { stored[params.threadId] = params.mode; return { ...permission, threadId: params.threadId, mode: params.mode }; }
      return null;
    } };
  const box = new AgentControlBox(host);
  await box.refresh();
  expect(box.view().summary.mode).toBe("auto");
  // New chat: the box reloads for the new conversation.
  host.threadId = "t-new";
  const loading = box.refresh();
  // While it loads, the old conversation's mode is neither shown nor treated as this one's.
  expect(box.view().mode.visible).toBe(false);
  expect(box.view().summary.mode).not.toBe("auto");
  await box.setMode("auto");
  expect(calls.some(([m]) => m === "AiAgentRpc.setThreadRunMode")).toBe(false);
  releaseNew();
  await loading;
  expect(box.view().summary.mode).toBe("assisted");
  // The person's press on Auto now reaches the new conversation.
  await box.setMode("auto");
  expect(calls.filter(([m]) => m === "AiAgentRpc.setThreadRunMode")).toEqual([["AiAgentRpc.setThreadRunMode", { threadId: "t-new", mode: "auto" }]]);
  expect(stored["t-new"]).toBe("auto");
  expect(box.view().summary.mode).toBe("auto");
});

test("AgentControlBox: a change answered after a conversation switch does not land on the new one", async () => {
  let answer;
  const host = { threadId: "a", t: (k) => k, log: { warn() {} }, notify() {},
    rpc: async (method, params) => {
      if (method === "AiAgentRpc.setThreadRunMode") return new Promise((resolve) => { answer = () => resolve({ ...permission, threadId: params.threadId, mode: params.mode }); });
      return null;
    } };
  const box = new AgentControlBox(host);
  box.state = { options: options(), permission: { ...permission, threadId: "a" }, profiles, threadId: "a" };
  const writing = box.setMode("locked");
  host.threadId = "b";
  box.state = { options: options(), permission: { ...permission, threadId: "b", mode: "assisted" }, profiles, threadId: "b" };
  answer();
  await writing;
  expect(box.state.permission).toMatchObject({ threadId: "b", mode: "assisted" });
});

// 2026-12-09 showcase take: "Applies from the next reply" after a model change came up as an
// ERROR alert with an OK button. It is a note: the box says so to its host (the Assistant's
// notify() and MageLink Chat's flash()).
test("AgentControlBox: a model change tells its host an info note, not an error", async () => {
  const notes = [];
  const host = { threadId: "t1", t: (k) => k, log: { warn() {} }, notify: (text, opts) => notes.push([text, opts]),
    rpc: async (method, params) => (method === "AiAgentRpc.setThreadModel" ? { threadId: params.threadId, backendId: params.backendId ?? null, model: params.model ?? null, thinkingLevel: params.thinkingLevel } : null) };
  const box = new AgentControlBox(host);
  box.state = { options: options(), permission, profiles };
  await box.setModel({ backendId: "o", model: "gpt-5-mini" });
  expect(notes).toEqual([["Applies from the next reply", { severity: "info" }]]);
});
