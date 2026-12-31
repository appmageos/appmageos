import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import { screenLock } from "./helpers/screen-lock.js";

function createService() {
  const calls = [];
  const services = {
    DesktopWindowService: {
      openTransientSurface: async value => (calls.push(["surface", value.component]), { component: value.component }),
      toggleShowDesktop: async () => (calls.push(["show-desktop"]), { showingDesktop: true })
    },
    DesktopAppRegistryService: {
      launchApp: async id => (calls.push(["launch", id]), { id })
    },
    DesktopSessionService: {
      requestAction: async action => (calls.push(["session", action]), { action })
    },
    OSConfigurationService: {
      accessibility: { screenReader: false },
      owner: 0,
      runAsSessionOwner: async function (fn) { this.owner += 1; return fn(); },
      getSettings: async function (name) { return { ...this[name] }; },
      setSetting: async function (group, key, value) { calls.push(["setting", group, key, value]); this[group][key] = value; return { ok: true }; }
    },
    AppMageCompositorService: {
      switchRelative: async (x, y) => (calls.push(["workspace", x, y]), { x, y }),
      toggleExpo: async () => (calls.push(["workspace-overview"]), { success: true })
    }
  };
  const appServer = {
    log: { info() {}, warn() {}, error() {}, debug() {} },
    getService: async name => services[name],
    io: { emit: (...args) => calls.push(["emit", ...args]) }
  };
  return { service: new DesktopShortcutService(appServer, {}), calls };
}

test("core desktop shortcuts execute synchronously in backend services", async () => {
  const { service, calls } = createService();
  await service.execute("launcher");
  await service.execute("show_desktop");
  await service.execute("terminal");
  await service.execute("dialer");
  await service.execute("agent");
  await service.execute("media");
  await service.execute("files");
  await service.execute("quick_settings");
  await service.execute("notifications");
  await service.execute("tasks");
  await service.execute("workspace_right");
  await service.execute("workspace_overview");
  await service.execute("logout");
  assert.deepEqual(calls, [
    ["surface", "launcher"],
    ["show-desktop"],
    ["launch", "org.appmage.Terminal"],
    ["launch", "org.appmage.Phone"],
    ["launch", "org.appmage.Agent"],
    ["launch", "org.appmage.Media"],
    ["launch", "org.appmage.Files"],
    ["surface", "quick"],
    ["surface", "calendar"],
    ["surface", "tasks"],
    ["workspace", 1, 0],
    ["surface", "workspaces"],
    ["session", "logout"]
  ]);
});

test("UI-only shortcuts retain an explicit compatibility handoff", async () => {
  const { service, calls } = createService();
  const result = await service.execute("dock_1");
  assert.equal(result.delegatedToUi, true);
  assert.deepEqual(calls, [["emit", "trigger-desktop-shortcut", { action: "dock_1" }]]);
});

test("media keys act on whatever plays, not only on the Media app's own sound", async () => {
  const { service } = createService();
  const asked = [];
  service.appServer.getService = async (name) => (assert.equal(name, "MediaPlaybackService"), { control: async (request) => (asked.push(request), { ok: true }) });
  for (const key of ["media_play_pause", "media_next", "media_prev", "media_stop", "media_seek_backward"]) assert.equal((await service.execute(key)).success, true);
  assert.deepEqual(asked, [{ action: "toggle" }, { action: "next" }, { action: "previous" }, { action: "stop" }, { action: "seek", seconds: -10 }]);
  service.appServer.getService = async () => ({ control: async () => ({ ok: false, code: "NOTHING_PLAYING", error: "x" }) });
  const nothing = await service.execute("media_play_pause");
  assert.deepEqual([nothing.success, nothing.code], [false, "NOTHING_PLAYING"], "no false success");
});

test("every media key of the compositor's settings is one the session knows", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const config = fs.readFileSync(path.join(root, "mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
  const service = fs.readFileSync(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopShortcutService.js"), "utf8");
  const actions = new Set([...config.matchAll(/action=(media_\w+)/gu)].map((m) => m[1]));
  assert.ok(actions.size >= 3);
  for (const action of actions) assert.match(service, new RegExp(`  ${action}: \\{`, "u"));
});

test("bare Super launcher handling cannot occupy Wayfire command release state", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const config = fs.readFileSync(path.join(root, "mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
  const plugin = fs.readFileSync(path.join(root, "subsystems/wayfire-remote/src/appmage-remote.cpp"), "utf8");
  assert.match(config, /release_binding_launcher\s*=\s*none/);
  assert.doesNotMatch(config, /release_binding_launcher\s*=\s*<super>/);
  assert.match(plugin, /super_tap_chorded/);
  assert.match(plugin, /!output->is_inhibited\(\)/);
  assert.match(plugin, /action=launcher/);
});

test("workspace overview uses the shell overlay instead of native Expo", () => {
  const readFile = relative => fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", relative), "utf8");
  const shortcut = readFile("src/server/services/DesktopShortcutService.js");
  const applet = readFile("../desktop-shell/src/client/components/applets/WorkspacesApplet.js");
  const overlay = readFile("../desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  const overview = readFile("../desktop-shell/src/client/components/overlays/OsWorkspaceOverview.js");
  assert.match(shortcut, /workspace_overview[\s\S]*toggleSurface\("workspaces"\)/);
  assert.match(applet, /DesktopWindowRpc\.openTransientSurface[\s\S]*component: "workspaces"/);
  assert.match(overlay, /OsWorkspaceOverview/);
  assert.match(overview, /DesktopWindowRpc\.setWorkspace/);
  assert.match(overview, /item\.workspace/);
});

test("Super+Alt+S turns the screen reader on, then off, through the accessibility setting", async () => {
  const { service, calls } = createService();
  assert.equal((await service.execute("screen_reader")).screenReader, true);
  assert.equal((await service.execute("screen_reader")).screenReader, false);
  assert.deepEqual(calls.filter((c) => c[0] === "setting"), [["setting", "accessibility", "screenReader", true], ["setting", "accessibility", "screenReader", false]]);
  assert.equal(calls.some((c) => c[0] === "emit" && c[2]?.action === "screen_reader"), false, "handled in the backend, not handed to the UI");
  assert.equal((await service.appServer.getService("OSConfigurationService")).owner, 2, "a key press runs as the session's own user");
});

// The voice shortcut (Super+Shift+A) opens or closes the Assistant's voice overlay in the running
// desktop overlay; it never launches or resizes a window (the Assistant has no mini window).
test("the voice shortcut toggles the Assistant's voice overlay, not a window", async () => {
  const { service, calls } = createService();
  const overlay = [];
  const windows = await service.appServer.getService("DesktopWindowService");
  Object.assign(windows, screenLock());
  windows.transientTarget = role => (role === "system_overlay" ? { emit: (event, data) => overlay.push([event, data.action, data.view, data.source]) } : null);
  await service.execute("voice");
  await service.execute("voice", { open: true });
  await service.execute("voice", { open: false });
  assert.deepEqual(overlay, [
    ["assistant:voice-overlay", "toggle", "panel", "shortcut"],
    ["assistant:voice-overlay", "open", "panel", "shortcut"],
    ["assistant:voice-overlay", "close", "panel", "shortcut"],
  ]);
  assert.ok(!calls.some(([kind]) => kind === "launch"), "no window is launched");
});

test("Super+Shift+A reaches an older wayfire.ini, and the shipped one binds it", async () => {
  const { ensureCaptureBindings } = await import("../src/server/helpers/os-config/KeyboardShortcuts.js");
  const base = "[core]\nplugins = command\n\n[command]\nbinding_files = <super> KEY_E\ncommand_files = x\n";
  assert.match(ensureCaptureBindings(base), /binding_voice = <super> <shift> KEY_A\ncommand_voice = curl .* -d action=voice/u);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  for (const file of ["mkosi.extra/etc/skel/.config/wayfire.ini", "mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini"]) {
    assert.match(fs.readFileSync(path.join(root, file), "utf8"), /binding_voice = <super> <shift> KEY_A/u, file);
  }
});

test("Super in the workspace overview leaves it instead of opening the launcher over it", async () => {
  const { service, calls } = createService();
  const windows = await service.appServer.getService("DesktopWindowService");
  windows.activeTransientByLane = new Map([["interactive", { component: "workspaces" }]]);
  windows.dismissTransientSurface = async value => (calls.push(["dismiss", value.component]), { success: true });
  const result = await service.execute("launcher");
  assert.deepEqual(calls, [["dismiss", "workspaces"]]);
  assert.equal(result.visible, false);
  windows.activeTransientByLane = new Map([["interactive", { component: "quick" }]]);
  await service.execute("launcher");
  assert.deepEqual(calls.at(-1), ["surface", "launcher"]);
});
