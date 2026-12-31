// Real bug, caught live via screenshot (2026-09-14): Settings -> AI Agent's "Primary Assistant
// Model" dropdown showed "No compatible models available" and its provider badge showed "None"
// despite a healthy, downloaded local LLM (local-ai-engine, chatAvailable: true). Root cause:
// this panel's model-matching logic only ever cross-referenced the STATIC CLOUD model catalog
// (this._modelsConfig.models) -- on-device models never had an entry there, so they were
// silently excluded from every dropdown (not just chat), every "is this provider active" badge
// check, and every write of the user's actual pick (which used dead flat fields
// AIAgentService.converse() never read for routing at all). These tests exercise the pure
// logic methods directly (no DOM needed -- _render()'s own DOM wiring is untouched by the fix).
// The dropdowns are now the shared OsModelPicker (grouped by account, server
// ModelChoices); its content and what Settings writes are tested in model-picker-settings.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import AiAgentSettingsPanel from "../src/client/components/panels/AiAgentSettingsPanel.js";
import modelsConfig from "../../system-ui-server/src/server/ai/models.config.js";

function localOnlyPanel() {
  const panel = new AiAgentSettingsPanel();
  panel.shell = { t: (k) => k };
  panel._modelsConfig = { providers: {}, models: [] }; // no cloud catalog configured at all
  panel._keyStatuses = {};
  panel._backends = [{
    id: "local-ai-engine", providerId: "local-ai-engine", provider: "local-ai-engine", health: "healthy",
    capabilities: ["chat", "tool-agent", "embeddings", "stt-realtime", "tts", "tts-streaming"],
    models: ["qwen3-0.6b", "lfm2.5-1.2b-instruct", "moonshine-tiny", "piper-en-single", "all-minilm-l6-v2"],
  }];
  panel._localModels = [
    { id: "qwen3-0.6b", kind: "llm" },
    { id: "lfm2.5-1.2b-instruct", kind: "llm" },
    { id: "moonshine-tiny", kind: "stt" },
    { id: "piper-en-single", kind: "tts" },
    { id: "all-minilm-l6-v2", kind: "embed" },
  ];
  panel._localDefaultSet = { llm: "lfm2.5-1.2b-instruct", stt: "moonshine-tiny", tts: "piper-en-single", embed: "all-minilm-l6-v2" };
  return panel;
}

test("_matchingModelsFor('chat') finds on-device LLMs even with zero cloud catalog entries", () => {
  const panel = localOnlyPanel();
  const chatModels = panel._matchingModelsFor("chat");
  assert.ok(chatModels.some((m) => m.id === "lfm2.5-1.2b-instruct"));
  assert.ok(chatModels.some((m) => m.id === "qwen3-0.6b"));
  // and doesn't leak other kinds into the chat list
  assert.ok(!chatModels.some((m) => ["moonshine-tiny", "piper-en-single", "all-minilm-l6-v2"].includes(m.id)));
});

test("_matchingModelsFor keeps stt/tts/embeddings scoped to their own kind", () => {
  const panel = localOnlyPanel();
  assert.deepEqual(panel._matchingModelsFor("stt").map((m) => m.id), ["moonshine-tiny"]);
  assert.deepEqual(panel._matchingModelsFor("tts").map((m) => m.id), ["piper-en-single"]);
  assert.deepEqual(panel._matchingModelsFor("embeddings").map((m) => m.id), ["all-minilm-l6-v2"]);
});

test("_matchingModelsFor(realtimeOnly) requires the backend to actually declare stt-realtime", () => {
  const panel = localOnlyPanel();
  assert.equal(panel._matchingModelsFor("stt", { realtimeOnly: true }).length, 1);
  panel._backends[0].capabilities = panel._backends[0].capabilities.filter((c) => c !== "stt-realtime");
  assert.equal(panel._matchingModelsFor("stt", { realtimeOnly: true }).length, 0);
});

test("_isProviderActive/_providerName recognize a healthy local backend with no cloud key configured", () => {
  const panel = localOnlyPanel();
  assert.equal(panel._isProviderActive("local-ai-engine"), true);
  assert.equal(panel._isProviderActive("openai"), false);
  assert.equal(panel._providerName("local-ai-engine"), "Local AI (on-device)");
});

test("gemini-3.7-flash was removed from the catalog; 3.8 is the current Gemini flagship", () => {
  assert.ok(!modelsConfig.models.some((m) => m.id === "gemini-3.7-flash"));
  assert.ok(modelsConfig.models.some((m) => m.id === "gemini-3.8-flash"));
});

test("Astra (gpt-5.5-mini) exists in the catalog under openai", () => {
  const astra = modelsConfig.models.find((m) => m.id === "gpt-5.5-mini");
  assert.ok(astra);
  assert.equal(astra.provider, "openai");
});

test("_qualityHintHtml surfaces the specific recommended upgrade for a minimal-tier activity", () => {
  const panel = localOnlyPanel();
  panel._capabilities = { qualityWarnings: [{ activity: "chat", tier: "minimal", reason: "Local AI (on-device) is a lightweight model for this activity. Connect Gemini 3.8 Flash (or another cloud account) in Online Accounts for much higher quality." }] };
  const html = panel._qualityHintHtml("chat");
  assert.match(html, /Gemini 3\.8 Flash/);
  assert.equal(panel._qualityHintHtml("tts"), ""); // no warning for that activity -> no hint rendered
});

// AI usage per person (the AppMage Cloud pool is shared by the account): the card shows the
// person's own usage, and for the account admin everyone's.
function appMageCloudPanel(usage) {
  const panel = new AiAgentSettingsPanel();
  panel.shell = { t: (k, r) => Object.entries(r || {}).reduce((s, [a, b]) => s.replaceAll(`{${a}}`, String(b)), k) };
  panel._backends = [{ providerId: "appmage-cloud", cloud: { plan: "Pro", pool: { used: 18, free: 2000 }, models: [{ id: "appmage-basic", weight: 1 }], usage } }];
  return panel;
}
const ME = { name: "Ann", me: true, units: 15, share: 0.833, ofPool: 0.008, models: [], listeningMinutes: 0, speechCharacters: 1800 };
const BOB = { name: "bob@example.com", me: false, units: 3, share: 0.167, ofPool: 0.002, models: [], listeningMinutes: 2.5, speechCharacters: 0 };

test("AppMage Cloud card shows the person's own AI usage and share of the pool", () => {
  const html = appMageCloudPanel({ scope: "me", me: { ...BOB, me: true } })._renderAppMageCloud();
  assert.match(html, /Your usage this month: 3 units \(0% of the pool\) · 2\.5 min listening/);
  assert.ok(!html.includes("Usage per person"), "a member sees no one else");
});

test("the account admin also sees usage per person, most first", () => {
  const html = appMageCloudPanel({ scope: "account", me: ME, people: [ME, BOB], mostUsed: { name: "Ann", units: 15 } })._renderAppMageCloud();
  assert.match(html, /Your usage this month: 15 units \(1% of the pool\) · 1800 characters spoken/);
  assert.match(html, /Usage per person/);
  assert.ok(html.indexOf("Ann") < html.indexOf("bob@example.com"));
  assert.match(html, /bob@example\.com<\/span><\/span><span>3 units · 0% · 2\.5 min listening/);
  assert.equal(appMageCloudPanel(null)._renderAppMageCloud().includes("Your usage"), false, "no usage from the portal: nothing shown");
});

test("no 'Voice card position': the Assistant's pill is anchored to its panel orb, so the setting is gone", async () => {
  const { readFile } = await import("node:fs/promises");
  const panel = await readFile(new URL("../src/client/components/panels/AiAgentSettingsPanel.js", import.meta.url), "utf8");
  assert.doesNotMatch(panel, /aia-card-position|assistantPosition|Voice card position/);
  const defaults = JSON.parse(await readFile(new URL("../../system-ui-server/src/server/defaults/desktop-behavior.json", import.meta.url), "utf8"));
  assert.equal("assistantPosition" in defaults, false);
});

// The AI panel shows the Assistant's readiness sentence and its one action, translated,
// and nothing when the Assistant is ready.
test("_renderReadiness shows the readiness sentence and action, hidden when ready", () => {
  const panel = new AiAgentSettingsPanel();
  panel.shell = { t: (k) => `«${k}»` };
  panel._readiness = { reason: "ready", action: null, message: null };
  assert.equal(panel._renderReadiness(), "");
  panel._readiness = { reason: "needs-account", action: "account-sign-in", message: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI." };
  const html = panel._renderReadiness();
  assert.match(html, /«Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI\.»/);
  assert.match(html, /data-action="account-sign-in"[^>]*>«Sign in to your AppMage Account»/);
  panel._readiness = { reason: "portal-unreachable", action: "retry", message: "I can't reach AppMage Cloud right now. Please try again in a moment." };
  assert.match(panel._renderReadiness(), /data-action="retry"[^>]*>«Try again»/);
  panel._readiness = { reason: "local-only", action: "account-sign-in", message: null };
  assert.match(panel._renderReadiness(), /«The Assistant is using the on-device model only\.»/);
});

test("readiness actions open AppMage Account, Network, the captive portal, or re-check", async () => {
  const panel = new AiAgentSettingsPanel();
  const calls = [];
  const shell = { t: (k) => k, openPanel: (tab) => calls.push(["panel", tab]), rpc: async (method, params) => { calls.push([method, params]); return method === "AiAgentRpc.getReadiness" ? { reason: "ready" } : {}; } };
  panel._readiness = { reason: "captive-portal", action: "network-sign-in", captivePortalUrl: "http://login.example/" };
  await panel._runReadinessAction(shell, "network-sign-in");
  await panel._runReadinessAction(shell, "account-sign-in");
  await panel._runReadinessAction(shell, "network-settings");
  await panel._runReadinessAction(shell, "retry");
  assert.deepEqual(calls, [
    ["DesktopAppRegistryRpc.openUrl", { url: "http://login.example/" }],
    ["panel", "appmage-account"],
    ["panel", "network"],
    ["AiAgentRpc.getReadiness", { fresh: true }],
  ]);
  assert.equal(panel._readiness.reason, "ready");
});
