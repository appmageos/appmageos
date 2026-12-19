// 2026-12-09 (test laptop): "Switch the system language to Tamil" was heard as "a file format", then as
// "toml". The recognizer is now told which names to expect, generated from the settings schema's
// value labels and the installed apps' names, never a hand-written list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keytermsFrom, loadVoiceKeyterms, KEYTERM_LIMIT } from "../src/server/core/voice/VoiceKeyterms.js";
import { loadSettingsSchema } from "../src/server/helpers/os-config/SettingsSchema.js";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";

test("the expected names come from the settings schema and the apps, names only", async () => {
  const schema = await loadSettingsSchema();
  const terms = keytermsFrom({ schema, apps: [{ name: "Task Manager" }, { name: "Studio" }, { name: "Hidden Thing", noDisplay: true }, { name: "tamil" }] });
  for (const name of ["Tamil", "Hindi", "Spanish", "Español", "Arabic", "Task Manager", "Studio"]) assert.ok(terms.includes(name), name);
  assert.ok(!terms.includes("Hidden Thing"), "apps not shown are not expected");
  assert.equal(terms.filter((t) => t.toLowerCase() === "tamil").length, 1, "once each");
  assert.ok(!terms.some((t) => /as big as it goes|normal colours|தமிழ்/u.test(t)), "descriptions and other scripts are not names");
  const many = keytermsFrom({ apps: Array.from({ length: 200 }, (_, i) => ({ name: `App Number${i}` })) });
  assert.ok(many.length <= KEYTERM_LIMIT && many.reduce((n, t) => n + Math.ceil(t.length / 4) + 1, 0) <= 400, "within Deepgram's limits");
});

test("loadVoiceKeyterms reads the installed apps through the registry", async () => {
  const terms = await loadVoiceKeyterms({ getService: async () => ({ getApps: async () => [{ name: "Quickly Unique App" }] }) }, { now: 1 });
  assert.ok(terms.includes("Quickly Unique App"));
  assert.ok(terms.includes("Tamil"));
});

async function listenUrl(model, keyterms) {
  const provider = new DeepgramProvider();
  await provider.initialize({ apiKey: "test-fake-key", model });
  let url = null;
  const saved = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor(u) { url = u; this.readyState = 1; } send() {} close() {} };
  try {
    const stt = await provider.startLiveTranscription({ configOverride: { model }, keyterms });
    stt.close();
  } finally { globalThis.WebSocket = saved; }
  return new URL(url.replace(/^ws/u, "http"));
}

test("each expected name is its own keyterm on Nova-3, a boosted keyword on Nova-2", async () => {
  const nova3 = await listenUrl("nova-3", ["Tamil", "Task Manager"]);
  assert.deepEqual(nova3.searchParams.getAll("keyterm"), ["Tamil", "Task Manager"]);
  assert.equal(nova3.searchParams.get("model"), "nova-3");
  const nova2 = await listenUrl("nova-2", ["Tamil"]);
  assert.deepEqual(nova2.searchParams.getAll("keywords"), ["Tamil:2"]);
  assert.deepEqual(nova2.searchParams.getAll("keyterm"), []);
  const none = await listenUrl("nova-3", undefined);
  assert.deepEqual(none.searchParams.getAll("keyterm"), []);
});

test("a listening connection refused with terms attached is retried without them, never broken", async () => {
  const provider = new DeepgramProvider();
  await provider.initialize({ apiKey: "test-fake-key", model: "nova-3" });
  const sockets = [];
  const saved = globalThis.WebSocket;
  const savedFetch = globalThis.fetch;
  globalThis.WebSocket = class { constructor(u) { this.url = u; this.readyState = 0; sockets.push(this); } send() {} close() {} };
  globalThis.fetch = async () => ({ status: 400, headers: { get: () => "Bad keyterm" }, text: async () => "" });
  try {
    DeepgramProvider.keytermsRefused = false;
    const first = await provider.startLiveTranscription({ configOverride: { model: "nova-3" }, keyterms: ["Task Manager", "Español"] });
    assert.match(sockets[0].url, /&keyterm=Task%20Manager&keyterm=Espa%C3%B1ol$/u, "spaces as %20");
    sockets[0].onclose({ code: 1006, reason: "", wasClean: false });
    const second = await provider.startLiveTranscription({ configOverride: { model: "nova-3" }, keyterms: ["Tamil"] });
    assert.doesNotMatch(sockets[1].url, /keyterm/u);
    first.close(); second.close();
    // A connection this side closes while it is still connecting is not a refusal.
    DeepgramProvider.keytermsRefused = false;
    const third = await provider.startLiveTranscription({ configOverride: { model: "nova-3" }, keyterms: ["Tamil"] });
    third.close();
    sockets[2].onclose({ code: 1006, reason: "", wasClean: false });
    assert.equal(DeepgramProvider.keytermsRefused, false);
  } finally { globalThis.WebSocket = saved; globalThis.fetch = savedFetch; DeepgramProvider.keytermsRefused = false; }
});

test("Browser keyterms include the misheard saved password phrase from shipped intents only", async () => {
  const { AgentInstalledDiscovery } = await import("../src/server/ai/tools/AgentInstalledDiscovery.js");
  const catalogue = await new AgentInstalledDiscovery({ contractsRoot: import.meta.dirname + "/../../../../../project/agent-contracts/generated" }).catalogue();
  const apps = catalogue.apps;
  const browser = keytermsFrom({ apps, catalogue, appId: "org.appmage.Browser" });
  assert.ok(browser.includes("saved password"), JSON.stringify(browser));
  assert.ok(browser.includes("sign in"));
  assert.ok(!browser.includes("same password"));
  assert.ok(browser.length <= 50);
  assert.ok(browser.reduce((n, t) => n + Math.ceil(t.length / 4) + 1, 0) <= 400);
  const other = keytermsFrom({ apps, catalogue, appId: "org.appmage.Calculator" });
  assert.ok(!other.includes("saved password"));
});

test("keyterms switch with focus even during the cache lifetime and never sample window text", async () => {
  const catalogue = { apps: [{ id: "app", name: "Example" }], entries: [
    { source: "app-command", app: "app", intents: ["apply vivid effects", "try vivid effects"] },
    { source: "app-command", app: "app", hidden: true, intents: ["hidden data", "hidden data"] }
  ] };
  const window = { active: true, appId: "app", title: "Private Name" };
  const server = { getService: async () => ({ listCompositorWindows: async () => [window], getApps: async () => [] }) };
  const discovery = { catalogue: async () => catalogue };
  const terms = await loadVoiceKeyterms(server, { now: 100000, discovery });
  assert.ok(terms.includes("vivid effects"));
  assert.doesNotMatch(JSON.stringify(terms), /private name|hidden data/iu);
  window.appId = "another";
  assert.ok(!(await loadVoiceKeyterms(server, { now: 100001, discovery })).includes("vivid effects"));
});
