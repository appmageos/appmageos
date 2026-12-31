// The person's camera comes into a recording only after their own yes, each time: no profile, mode or saved yes allows it,
// whichever way the Assistant asks. What it asked for is never remembered as the person's own setting.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import CaptureRpc from "../src/server/rpc/CaptureRpc.js.transpiled.mjs";
import OSConfigurationRpc from "../src/server/rpc/OSConfigurationRpc.js.transpiled.mjs";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const FILE = new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url);
const SCREENSHOT = "org.appmage.Screenshot";
function newLoop(stored = {}) {
  const loop = new AgentToolLoop({ getService: async name => (name === "OSConfigurationService" ? { getSettingsStrict: async () => stored } : null), io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = new URL(".", FILE).pathname;
  Object.defineProperty(loop, "commands", { value: { catalogue: new AgentCatalogue({ document: JSON.parse(readFileSync(FILE, "utf8")) }), commands: new Map() } });
  loop.approvalStore = { matches: () => "allow" };   // "always allow", said earlier
  return loop;
}
const rpc = (method, params) => [["os_rpc_call", { method, params }], ["run_shell_command", { command: `os-cfg rpc call ${method} '${JSON.stringify(params)}'` }],
  ["run_shell_command", { command: `true; os-cfg rpc call ${method} '${JSON.stringify(params)}'` }]];
const command = (id, value) => [["os_semantic_ui", { kind: "command", id, target: { appId: SCREENSHOT }, value }], ...rpc("UiControllerRpc.executeSemantic", { target: { appId: SCREENSHOT }, operation: { kind: "command", id, value } }),
  ...rpc("UiControllerRpc.runBatch", { surface: `app:${SCREENSHOT}`, steps: [{ action: "semantic", kind: "command", id, value }] }), ...withoutApp(id, value)];
/** The same command where the target names no app: the surface the Screenshot tool is shown on, or only the live page. */
const act = (target, kind, id, value) => ["run_shell_command", { command: `os-cfg ui act '${JSON.stringify(target)}' ${kind} ${id}${value === undefined ? "" : ` --value '${JSON.stringify(value)}'`}` }];
const LIVE = { controllerInstanceId: "c1", generation: 1 }, OVERLAY = { surface: "shell:system_overlay", ...LIVE };
const withoutApp = (id, value) => [OVERLAY, LIVE, { app: "org.appmage.Calculator", ...LIVE }].flatMap((target) => [["os_semantic_ui", { kind: "command", id, target, value }],
  ...rpc("UiControllerRpc.executeSemantic", { target, operation: { kind: "command", id, value } }), act(target, "command", id, value)])
  .concat(rpc("UiControllerRpc.runBatch", { surface: "shell:system_overlay", steps: [{ action: "semantic", kind: "command", id, value }] }));
/** Pressing the Record button itself. */
const presses = [OVERLAY, LIVE].flatMap((target) => [["os_semantic_ui", { kind: "control", id: "screenshot-capture", operation: "activate", target }],
  ...rpc("UiControllerRpc.executeSemantic", { target, operation: { kind: "control", id: "screenshot-capture", operation: "activate" } }), act(target, "control", "screenshot-capture")])
  .concat(["shell:system_overlay", "0b0f6a52-7c1d-4e0a-9a51-3f4f1f0f2a77", "1766582400000-9f3a1c"].flatMap((surface) => [{ action: "click", selector: "#screenshot-capture" }, { action: "semantic", kind: "control", id: "screenshot-capture", operation: "activate" }]
    .flatMap((step) => rpc("UiControllerRpc.runBatch", { surface, steps: [step] }))));   // a batch takes a live page's id as its surface
const freely = { ...BUILT_IN_PROFILES[0], id: "all", rules: [{ kind: "rpc", pattern: "*", action: "allow" }, { kind: "command", pattern: "*", action: "allow" }], riskDefaults: { read: "allow", "local-write": "allow" } };

async function answers(loop, calls) {
  const seen = new Set();
  for (const [tool, args] of calls) for (const profile of [...BUILT_IN_PROFILES, freely]) for (const mode of ["assisted", "auto", "locked"]) {
    const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set(), userText: "" };
    loop.policyByThread.set("t", { mode, profile });
    const { decision } = await loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));
    assert.equal(decision, mode === "locked" ? "deny" : "ask", `${tool} ${JSON.stringify(args)}, ${profile.id} ${mode}`);
    seen.add(decision);
  }
  return seen;
}

test("asking for the camera is never allowed without the person", async () => {
  const loop = newLoop();
  await answers(loop, [...command("screenshot.capture", { camera: true }), ...command("screenshot.options.set", { camera: true }), ...command("screenshot.options.set", { cameraName: "Phone" }),
    ...rpc("CaptureRpc.setSettings", { camera: true }), ...rpc("CaptureRpc.setSettings", { cameraName: "Phone" }), ...rpc("OSConfigurationRpc.saveSettings", { name: "screenshot", settings: { camera: true } }),
    ...rpc("DesktopWindowRpc.openTransientSurface", { component: "capture_card", props: { kind: "frame", camera: { name: "" } } })]);
});

test("a recording while the person's own switch is on asks too; without the camera it doesn't", async () => {
  const starts = [...command("screenshot.capture", {}), ...rpc("DesktopWindowRpc.triggerShortcut", { action: "screen_record" }), ...rpc("DesktopWindowRpc.openTransientSurface", { component: "screenshot", props: { quick: "screen_record" } }), ...presses];
  await answers(newLoop({ camera: true }), starts);
  const off = newLoop({ camera: false }), on = newLoop({ camera: true });
  for (const [tool, args] of starts) assert.ok(!(await off._riskClass(tool, args, {}))?.usesCamera, JSON.stringify(args));
  for (const surface of ["app:calculator", "shell:panel", "desktop"]) for (const [tool, args] of rpc("UiControllerRpc.runBatch", { surface, steps: [{ action: "click", selector: "#x" }] })) assert.ok(!(await on._riskClass(tool, args, {}))?.usesCamera, surface);
  for (const [tool, args] of [...command("screenshot.capture", { camera: false }), ...command("screenshot.options.set", { camera: false }), ...rpc("CaptureRpc.setSettings", { camera: false, delay: 5 })])
    assert.ok(!(await on._riskClass(tool, args, {}))?.usesCamera, JSON.stringify(args));
});

test("only the Screenshot tool's own page can open the picture", async () => {
  const service = Object.assign(Object.create(DesktopWindowService.prototype), { transientHostSocketId: "overlay", isSessionLocked: async () => { throw new Error("got past"); } });
  const request = { component: "capture_card", props: { kind: "frame", camera: { name: "" } } };
  for (const socketId of [undefined, null, "other"]) await assert.rejects(service.openTransientSurface(request, { socketId }), { code: "CAMERA_NOT_ALLOWED" });
  await assert.rejects(service.openTransientSurface(request, { socketId: "overlay" }), /got past/);
  service.transientHostSocketId = null;
  await assert.rejects(service.openTransientSurface(request, {}), { code: "CAMERA_NOT_ALLOWED" });
});

test("only the person's own switch turns the camera on: no save, no older copy of the settings and no undo does", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "camera-setting-")), user = { username: "u", uid: 1000 }, file = path.join(dir, "screenshot.json");
  const config = Object.assign(Object.create(OSConfigurationService.prototype), { settingsCache: new Map(), systemConfigDir: path.join(dir, "defaults"), log: quiet, appServer: { io: { emit() {} } },
    identity: { requireCurrentUser: () => user }, getCurrentUserConfigDir: () => dir, chownToUser() {}, watchSettingsFile() {}, announceSettings() {}, ownRevisions: new Map(), applySettings: async () => ({ outcome: {} }) });
  const appServer = { getService: async () => config }, refused = { code: "CAMERA_NOT_ALLOWED" };
  const stored = async () => JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
  const capture = new CaptureRpc({}, appServer), settings = new OSConfigurationRpc({}, appServer);
  try {
    await assert.rejects(async () => settings.saveSettings({ name: "screenshot", settings: { camera: true } }), refused);
    await assert.rejects(async () => settings.saveSettings({ name: "screenshot", settings: { cameraName: "Phone" } }), refused);
    await assert.rejects(async () => config.updateSettingsStrict("screenshot", (current) => ({ ...current, camera: true })), refused);
    assert.notEqual((await stored()).camera, true);

    await capture.setCamera({ camera: true, cameraName: "Webcam" });
    assert.equal((await stored()).camera, true);
    await assert.rejects(async () => settings.saveSettings({ name: "screenshot", settings: { ...await stored(), cameraName: "Phone" } }), refused, "another camera than the person chose");
    await settings.saveSettings({ name: "screenshot", settings: { ...await stored(), delay: 5 } });   // a page saving the whole group
    assert.deepEqual([(await stored()).camera, (await stored()).cameraName, (await stored()).delay], [true, "Webcam", 5]);

    await capture.setSettings({ camera: false });
    const { changes } = await config.listSettingsChanges({ limit: 50 }, user);
    assert.equal(JSON.stringify(changes).includes("camera"), false, "no change of the camera is offered for undo");
    for (const { id } of changes) await config.undoSettingsChange({ id }, user);
    await config.undoSettingsChange({ count: 20 }, user);
    assert.equal((await stored()).camera, false);
    // A history that holds the change anyway.
    await writeFile(path.join(dir, "settings-history.json"), JSON.stringify({ version: 1, entries: [{ id: "0a1b2c3d", at: new Date().toISOString(), by: "you", group: "screenshot", changes: [{ key: "camera", from: true, to: false }] }] }));
    await assert.rejects(async () => config.undoSettingsChange({ id: "0a1b2c3d" }, user), refused);
    assert.equal((await stored()).camera, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
