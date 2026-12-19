// Settings → AI chooses every model with the shared OsModelPicker (grouped by account,
// thinking levels per model). A pick is written where the OS reads it -- routing.<activity> (with
// the account and its thinking level), backgroundModel, autoReviewer -- and the person's own
// choice always beats Auto / the shipped default.
import test from "node:test";
import assert from "node:assert/strict";
import AiAgentSettingsPanel from "../src/client/components/panels/AiAgentSettingsPanel.js";

const groups = [
  { id: "appmage-cloud", providerId: "appmage-cloud", label: "AppMage Cloud (demo.user@example.com)", models: [{ id: "appmage-gemini-3.5-flash-lite", thinkingLevels: ["default", "low", "medium", "high"] }] },
  { id: "cloud:gemini:acc1", providerId: "gemini", label: "Google Gemini (key acc1)", models: [{ id: "gemini-4-hydrogen", thinkingLevels: ["default", "low", "medium", "high"] }] },
  { id: "local-ai-engine", providerId: "local-ai-engine", label: "On this computer", local: true, models: [{ id: "lfm2.5-1.2b-instruct", thinkingLevels: ["default"] }] },
];

function panelWith(agent = {}, auto = { backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite" }) {
  const panel = new AiAgentSettingsPanel();
  panel.shell = { t: (k) => k };
  panel._modelsConfig = { providers: {}, models: [{ id: "gemini-4-hydrogen", provider: "gemini" }] };
  panel._choices = Object.fromEntries(["chat", "avatar", "stt", "stt-realtime", "tts", "tts-streaming", "embeddings", "image_generation", "video_generation"].map((a) => [a, { activity: a, groups, auto }]));
  panel._pickerInputs = panel._modelPickerInputs(agent);
  return panel;
}

test("a fixed route shows its account, model and thinking level; Auto names what the OS picks now", () => {
  const panel = panelWith({ routing: { chat: { mode: "fixed", backendId: "cloud:gemini:acc1", model: "gemini-4-hydrogen", thinkingLevel: "high" } } });
  assert.deepEqual(panel._pickerData("chat").value, { backendId: "cloud:gemini:acc1", model: "gemini-4-hydrogen", thinkingLevel: "high" });
  assert.equal(panel._shownProviderOf("chat"), "gemini");
  const avatar = panel._pickerData("avatar");
  assert.equal(avatar.value, null);
  assert.deepEqual(avatar.auto, { backendId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite" });
  assert.equal(panel._shownProviderOf("avatar"), "appmage-cloud");
});

test("on a local-only machine Auto says what it uses now and what changes it (truthful)", () => {
  const panel = panelWith({}, { backendId: "local-ai-engine", model: "lfm2.5-1.2b-instruct" });
  // Signed out: AppMage Cloud never becomes "available" by itself; signing in or adding an AI account changes it.
  assert.equal(panel._pickerData("chat").defaultOption.label, "Auto: on-device until you sign in or add an AI account");
  panel._backends = [{ id: "appmage-cloud", providerId: "appmage-cloud", health: "unreachable" }];
  assert.equal(panel._pickerData("chat").defaultOption.label, "Auto: on-device while AppMage Cloud can't be reached");
});

test("routing entries: Auto stays auto; a pick is fixed to its account with its thinking level", () => {
  assert.deepEqual(AiAgentSettingsPanel.routingEntryFor(null), { mode: "auto", backendId: null, model: null });
  assert.deepEqual(AiAgentSettingsPanel.routingEntryFor({ backendId: "cloud:gemini:acc1", providerId: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" }),
    { mode: "fixed", backendId: "cloud:gemini:acc1", model: "gemini-4-hydrogen", thinkingLevel: "medium" });
  assert.deepEqual(AiAgentSettingsPanel.routingEntryFor({ backendId: "local-ai-engine", model: "lfm2.5-1.2b-instruct", thinkingLevel: "default" }),
    { mode: "fixed", backendId: "local-ai-engine", model: "lfm2.5-1.2b-instruct" });
});

test("background work: the shipped default shows as Recommended; the same model picked is the person's choice", () => {
  const shipped = panelWith({ backgroundModel: { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" } });
  assert.equal(shipped._pickerData("background").value, null, "Recommended (AppMage Cloud when signed in)");
  // Leaving it on Recommended keeps the shipped default (not marked chosen).
  assert.deepEqual(AiAgentSettingsPanel.backgroundModelFor(null, { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" }),
    { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" });
  // Picking that very model on an account makes it the person's own choice: it beats AppMage Cloud.
  assert.deepEqual(AiAgentSettingsPanel.backgroundModelFor({ backendId: "cloud:gemini:acc1", providerId: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" }, null),
    { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high", backendId: "cloud:gemini:acc1", chosen: true });
  assert.equal(AiAgentSettingsPanel.backgroundModelFor({ extra: "same" }, null), null);
  const chosen = panelWith({ backgroundModel: { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "low", chosen: true } });
  assert.deepEqual(chosen._pickerData("background").value, { backendId: null, model: "gemini-4-hydrogen", thinkingLevel: "low" });
  assert.deepEqual(panelWith({ backgroundModel: null })._pickerData("background").value, { extra: "same" });
});

test("save() writes the pickers' choices to the settings the OS reads", async () => {
  const panel = panelWith({});
  const values = {
    chat: { backendId: "cloud:gemini:acc1", providerId: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" },
    avatar: null,
    background: { backendId: "appmage-cloud", providerId: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite", thinkingLevel: "low" },
    reviewer: { backendId: "cloud:gemini:acc1", model: "gemini-4-hydrogen", thinkingLevel: "default" },
  };
  panel._pickers = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { getValue: () => (value ? { ...value } : null), destroy() {} }]));
  const root = { querySelector: () => null };
  panel._root = root;
  panel._agentBackground = { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" };
  let saved = null;
  await panel.save({ rpc: async (method, params) => { if (method === "AiAgentRpc.saveAgentSettings") saved = params.settings; return {}; } });
  assert.deepEqual(saved.routing.chat, { mode: "fixed", backendId: "cloud:gemini:acc1", model: "gemini-4-hydrogen", thinkingLevel: "high" });
  assert.deepEqual(saved.routing.avatar, { mode: "auto", backendId: null, model: null });
  assert.equal(saved.provider, "gemini");
  assert.equal(saved.model, "gemini-4-hydrogen");
  assert.deepEqual(saved.backgroundModel, { provider: "appmage-cloud", model: "appmage-gemini-3.5-flash-lite", thinkingLevel: "low", backendId: "appmage-cloud", chosen: true });
  // The reviewer's provider comes from the catalog when the pick only knew the account.
  assert.deepEqual(saved.autoReviewer, { provider: "gemini", model: "gemini-4-hydrogen", backendId: "cloud:gemini:acc1" });
});
