// 2026-12-10: "play some focus music" must only start playback -- it opened (and raised) the
// Media window. An app command marked `background: true` (Media's playback.open) needs no window on
// screen: when its app has to be started for it, the window is created hidden and never placed or
// raised; the music shows in the panel's media control. Media opens when the person asks for it.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AppCommandTarget } from "../src/server/ai/catalogue/AppCommandTarget.js";
import { command } from "../src/client/core/ComponentCapabilities.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const catalogue = await new AgentCatalogue().load();
const target = { surface: "app:media", appId: "org.appmage.Media", windowInstanceId: "w", controllerInstanceId: "c", generation: 3 };

test("Media's playback.open is a background command in the catalogue", () => {
  const entry = catalogue.entries.find((e) => e.id === "app:org.appmage.Media:playback.open");
  assert.equal(entry?.background, true);
});

test("do: a background command asks for its app to be started hidden, and says so", async () => {
  const registry = createCommandRegistry({ catalogue });
  let asked = null;
  const out = await registry.resolve({ cmd: "do app:org.appmage.Media:playback.open", args: { value: "https://stream.example/focus" } },
    { appTarget: async (_appId, _commandId, _surface, options) => { asked = options; return { target, launched: true, background: true }; } });
  assert.deepEqual(asked, { background: true });
  assert.equal(out.ops[0].tool, "os_semantic_ui");
  assert.match(out.note, /background; its window stays closed/u);
});

test("AppCommandTarget starts the app in the background for a background command, normally otherwise", async () => {
  const launched = [];
  let targets = [];
  const appServer = { getService: async (name) => name === "UiControllerService" ? { allTargets: () => targets }
    : { launchApp: async (appId, options) => { launched.push([appId, options]); targets = [{ ...target, readinessPhase: "ready", commands: [{ id: "playback.open" }] }]; return { success: true }; } } };
  const out = await new AppCommandTarget(appServer, { timeoutMs: 200, pollMs: 5 }).resolve("org.appmage.Media", "playback.open", { background: true });
  assert.deepEqual(launched, [["org.appmage.Media", { background: true }]]);
  assert.equal(out.background, true);
  targets = [];
  await new AppCommandTarget(appServer, { timeoutMs: 200, pollMs: 5 }).resolve("org.appmage.Media", "playback.open");
  assert.deepEqual(launched[1], ["org.appmage.Media", {}]);
});

test("a command may declare background only as true", () => {
  const base = { id: "x.play", description: "Play", inputSchema: { type: "string" }, risk: "local-write" };
  assert.doesNotThrow(() => command({ ...base, background: true }, async () => {}));
  assert.throws(() => command({ ...base, background: "yes" }, async () => {}), /background may only be true/u);
});

async function registry({ open = [] } = {}) {
  const emitted = [];
  const calls = [];
  const services = {
    OSIdentityService: { requireCurrentUser: () => ({ username: "u", uid: "1000", home: "/home/u" }), getCurrentUser: () => ({ username: "u", uid: "1000", home: "/home/u" }), readPasswdUsers: () => [] },
    OSProcessService: { launchUserCommand: async () => ({ success: true }), runUserCommand: async () => ({ success: true, stdout: "" }) },
    OSConfigurationService: { getSettings: async () => ({ hidden: [] }), saveSettings: async () => ({}) },
    AppMageCompositorService: { call: async (method) => { calls.push(method); return {}; } },
    AppCenterService: { listInstalled: async () => [] },
    DesktopWindowService: { listWindows: async () => open, prepareLaunchPlacement: async () => { calls.push("place"); } },
  };
  const server = { getService: async (name) => services[name] || null, getEventManager: () => ({ emit() {}, on() {} }),
    io: { emit: (event, data) => emitted.push({ event, data }) }, contextManager: { get: () => null } };
  const service = new DesktopAppRegistryService(server, { watch: false, manifestPath: "/nonexistent/manifest.json" });
  await service.initialize();
  return { service, emitted, calls };
}

test("a background launch creates the window hidden, unplaced and unraised; an open window is left alone", async () => {
  const { service, emitted, calls } = await registry();
  const out = await service.launchApp("org.appmage.Media", { background: true });
  assert.equal(out.success, true);
  const created = emitted.filter((e) => e.event === "desktop-launch-app");
  assert.equal(created.length, 1);
  assert.equal(created[0].data.visible, false);
  assert.deepEqual(calls, []);
  const again = await registry({ open: [{ appId: "org.appmage.Media" }] });
  await again.service.launchApp("org.appmage.Media", { background: true });
  assert.deepEqual(again.emitted.filter((e) => e.event === "desktop-launch-app"), [], "re-creating it hidden would hide the open window");
  // An ordinary launch still shows (and places) it.
  const plain = await registry();
  await plain.service.launchApp("org.appmage.Media", {});
  assert.equal(plain.emitted.find((e) => e.event === "desktop-launch-app").data.visible, undefined);
  assert.ok(plain.calls.includes("place"));
});
