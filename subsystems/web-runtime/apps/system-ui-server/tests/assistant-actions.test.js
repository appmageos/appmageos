// The Assistant's steps are shown where they happen (an outline on the window, the
// setting's row, the page element) with a strip of results and Undo. "Show me how"
// puts a caption and an outline on screen and changes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assistantActionFrom, stepSucceeded, viewForApp, rectOfView, showHowPayload, overlayRectOf } from "../src/server/helpers/assistant-actions.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { EVERYDAY_RPCS } from "../src/server/ai/permissions/PermissionProfiles.js";

const ok = (result) => JSON.stringify({ ok: true, dispatched: true, verified: false, result });
const rpc = (method, params, extra = {}) => ({ phase: "finished", callId: "c1", toolName: "os_rpc_call", args: { method, params }, outcome: "executed", formattedOutput: ok({ success: true, verified: true }), ...extra });

const VIEWS = [
  { id: 7, appId: "com.appmage.shell.desktop", title: "Calculator | singleton-org.appmage.Calculator - AppMageOS - org.appmage.Calculator", mapped: true, toplevel: true, activated: true, localX: 533, localY: 111, width: 470, height: 690, output: "Virtual-1" },
  { id: 9, appId: "com.appmage.shell.desktop", title: "Home - AppMageOS - org.appmage.Files", mapped: true, toplevel: true, localX: 10, localY: 40, width: 900, height: 600, output: "Virtual-1" },
  { id: 11, appId: "com.appmage.shell.desktop", title: "Mail - AppMageOS - org.appmage.Mail", mapped: true, toplevel: true, minimized: true, localX: 0, localY: 0, width: 800, height: 600 },
];

test("acting steps become on-screen actions with a place to point at; reads and lookups do not", () => {
  const place = assistantActionFrom(rpc("DesktopWindowRpc.placeWindow", { app: "files", slot: "left" }));
  assert.deepEqual(place, { callId: "c1", label: "Place window · files · left", target: { kind: "window", app: "files" }, status: "done" });

  const setting = assistantActionFrom(rpc("OSConfigurationRpc.setSetting", { group: "appearance", key: "reducedMotion", value: true }));
  assert.equal(setting.label, "Turn on reduced motion");
  assert.deepEqual(setting.target, { kind: "setting", group: "appearance", key: "reducedMotion" });

  const page = assistantActionFrom({ phase: "started", callId: "p", toolName: "os_semantic_ui", args: { target: { appId: "org.appmage.Browser" }, kind: "command", id: "browser.page.type", value: { text: "ferns" } } });
  assert.deepEqual([page.status, page.label, page.target.kind], ["working", "Page type · ferns", "page"]);

  const packed = assistantActionFrom({ phase: "finished", callId: "v", toolName: "os", args: { cmd: "do controls:volume.set", args: { value: 25 } }, outcome: "executed", formattedOutput: "Volume is 25%." });
  assert.deepEqual([packed.label, packed.status], ["Volume set · 25", "done"]);

  assert.equal(assistantActionFrom(rpc("CalendarRpc.listEvents", {})), null, "a read shows nothing");
  assert.equal(assistantActionFrom(rpc("OSConfigurationRpc.getSetting", { group: "a", key: "b" })), null);
  assert.equal(assistantActionFrom({ phase: "finished", callId: "f", toolName: "os", args: { cmd: "find volume" }, outcome: "executed" }), null, "find/caps are lookups");
  assert.equal(assistantActionFrom({ phase: "finished", callId: "w", toolName: "web_search", args: { query: "x" }, outcome: "executed" }), null, "nothing on screen to show");
  assert.equal(assistantActionFrom(rpc("DesktopWindowRpc.showMeHow", { caption: "x" })), null, "show me how has its own event");
});

test("a step's result: ✓ only when it really worked", () => {
  assert.equal(stepSucceeded(rpc("X.y", {})), true);
  assert.equal(stepSucceeded(rpc("X.y", {}, { formattedOutput: ok({ ok: false, error: "No such window" }) })), false, "the method's own failure inside the envelope");
  assert.equal(stepSucceeded(rpc("X.y", {}, { formattedOutput: ok({ success: false }) })), false);
  assert.equal(stepSucceeded(rpc("X.y", {}, { formattedOutput: ok({ verified: false }) })), false, "not confirmed is not done");
  assert.equal(stepSucceeded(rpc("X.y", {}, { outcome: "denied" })), false);
  const refused = assistantActionFrom(rpc("DesktopWindowRpc.windowAction", { app: "files", action: "close" }, { outcome: "refused" }));
  assert.equal(refused.status, "failed");
  const stopped = assistantActionFrom(rpc("DesktopWindowRpc.windowAction", { app: "files", action: "focus" }, { outcome: "interrupted" }));
  assert.equal(stopped.status, "stopped");
});

test("the window an app name points at, for the outline", () => {
  assert.equal(viewForApp(VIEWS, "files").id, 9);
  assert.equal(viewForApp(VIEWS, "org.appmage.Files").id, 9);
  assert.equal(viewForApp(VIEWS, "Calculator").id, 7);
  assert.equal(viewForApp(VIEWS, null).id, 7, "no app: the window in front");
  assert.equal(viewForApp(VIEWS, "mail"), null, "a minimized window has nothing to outline");
  assert.deepEqual(rectOfView(VIEWS[1]), { x: 10, y: 40, width: 900, height: 600, output: "Virtual-1" });
});

test("outlines are drawn in the overlay's coordinates: the workarea's origin is taken off (seen live: a dock-width off)", async () => {
  const compositor = { call: async (method, data) => (method === "appmage/set-view-geometry" && data.query && data.id === 9
    ? { x: 50, y: 36, width: 900, height: 1044, workarea: { x: 50, y: 36, width: 1870, height: 1044 } } : { error: "no" }) };
  assert.deepEqual(await overlayRectOf(compositor, VIEWS[1]), { x: 0, y: 0, width: 900, height: 1044, output: "Virtual-1" });
  assert.deepEqual(await overlayRectOf(compositor, VIEWS[0]), rectOfView(VIEWS[0]), "no geometry answer: the view's own rectangle");
  assert.equal(await overlayRectOf(compositor, null), null);
});

test("the agent service sends each acting step to the desktop, with the window's place when it moved", async () => {
  const sent = [];
  const self = Object.create(AIAgentService.prototype);
  self.log = { warn() {}, info() {} };
  self.appServer = { io: { emit: (event, payload) => sent.push([event, payload]) }, getService: async () => ({ listViews: async () => VIEWS }) };
  self._showAction("t1", rpc("DesktopWindowRpc.placeWindow", { app: "files", slot: "left" }));
  self._showAction("t1", rpc("CalendarRpc.listEvents", {}));
  self._showAction("t1", { ...rpc("DesktopWindowRpc.windowAction", { app: "files", action: "minimize" }), callId: "c2" });
  await self._actionSchema; // the settings contract names setting changes; read once
  await new Promise((resolve) => setTimeout(resolve, 10));
  const actions = sent.filter(([e]) => e === "assistant:action").map(([, p]) => p);
  assert.equal(actions.length, 2, "the read is not shown");
  const placed = actions.find((a) => a.callId === "c1");
  assert.deepEqual([placed.threadId, placed.status, placed.rect], ["t1", "done", { x: 10, y: 40, width: 900, height: 600, output: "Virtual-1" }]);
  assert.equal(actions.find((a) => a.callId === "c2").rect, undefined, "a minimized window gets no outline");
});

test("a settings change by the Assistant is announced with its history id (for Undo); the person's own is not", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "assistant-actions-"));
  const sent = [];
  const self = Object.create(OSConfigurationService.prototype);
  Object.assign(self, {
    dir, settingsCache: new Map(), log: { info() {}, warn() {}, error() {}, debug() {} },
    appServer: { io: { emit: (event, payload) => sent.push([event, payload]) } },
    identity: { requireCurrentUser: () => ({ username: "u", uid: 1000 }) },
    getCurrentUserConfigDir: () => dir, chownToUser() {}, watchSettingsFile() {}, announceSettings() {}, ownRevisions: new Map(), applySettings: async () => ({ outcome: {} }),
  });
  const user = { username: "u", uid: 1000 };
  try {
    await self.saveSettings("dock", { position: "bottom" }, user);
    assert.equal(sent.filter(([e]) => e === "assistant:settings-change").length, 0);
    await elevationNeeds.run({ missing: null }, () => self.saveSettings("dock", { position: "left" }, user));
    const [, change] = sent.find(([e]) => e === "assistant:settings-change");
    assert.match(change.id, /^[0-9a-f]{8}$/u);
    assert.deepEqual([change.by, change.group, change.changes[0].setting, change.changes[0].to], ["assistant", "dock", "dock.position", '"left"']);
    const undo = await self.undoSettingsChange({ id: change.id }, user);
    assert.equal(undo.ok, true, "the strip's Undo puts it back");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("show me how: a caption, steps and an outline, nothing changed", async () => {
  const schema = { groups: { appearance: { settings: { reducedMotion: { label: "Reduce motion (animations off when true)" } } } } };
  const { payload, notes } = showHowPayload({ caption: "Open Settings, then Appearance.", steps: ["Open Settings", " ", "Turn on Reduce motion"], app: "files", setting: "appearance.reducedMotion" }, { schema, views: VIEWS });
  assert.equal(payload.caption, "Open Settings, then Appearance.");
  assert.deepEqual(payload.steps, ["Open Settings", "Turn on Reduce motion"]);
  assert.deepEqual(payload.window, { app: "files", x: 10, y: 40, width: 900, height: 600, output: "Virtual-1" });
  assert.deepEqual(payload.setting, { group: "appearance", key: "reducedMotion", label: "Reduce motion (animations off when true)" });
  assert.deepEqual(notes, []);
  const missing = showHowPayload({ caption: "x", app: "mail", setting: "nope.key" }, { schema, views: VIEWS });
  assert.equal(missing.payload.window, undefined);
  assert.equal(missing.notes.length, 2, "it says what it could not point at");

  const source = await readFile(new URL("../src/server/rpc/DesktopWindowRpc.js", import.meta.url), "utf8");
  const decl = source.slice(source.lastIndexOf("@rpcMethod", source.indexOf("async showMeHow(")), source.indexOf("async showMeHow("));
  assert.match(decl, /everyday: true, risk: "read"/u);
  assert.match(decl, /intents: \[[^\]]*"show me how"/u);
  assert.ok(EVERYDAY_RPCS.includes("DesktopWindowRpc.showMeHow"));
  assert.match(source.slice(source.indexOf("async showMeHow(")), /^[\s\S]*?io\?\.emit\("assistant:show-how"/u);
});

test("the setting that turns it off is a described desktop-behavior setting, on by default", async () => {
  const schema = JSON.parse(await readFile(new URL("../src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  const defaults = JSON.parse(await readFile(new URL("../src/server/defaults/desktop-behavior.json", import.meta.url), "utf8"));
  assert.equal(schema.groups["desktop-behavior"].settings.showAssistantActions.type, "boolean");
  assert.equal(defaults.showAssistantActions, true);
});
