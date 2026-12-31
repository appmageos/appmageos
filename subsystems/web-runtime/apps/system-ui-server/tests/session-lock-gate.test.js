// Nothing opens over the lock screen (test VM, 2026-12-18: Super+W showed the open windows above it).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { CompositorKeys } from "../src/server/desktop/CompositorKeys.js";
import { SessionLock, allowedWhileLocked, lockedKeys } from "../src/server/desktop/SessionLock.js";

function desktop({ locked = false } = {}) {
  const sent = [];
  const service = Object.create(DesktopWindowService.prototype);
  const target = { emit: (name, payload) => sent.push([name, payload.component || payload.reason]) };
  Object.assign(service, {
    transientGeneration: 0, activeTransientByLane: new Map(), transientModalQueue: [], transientTarget: () => target,
    resolveTransientAnchor: async () => ({ x: 0, y: 0, width: 0, height: 0 }), emitTransientResult() {}, _noteTransient() {},
    appServer: { io: { emit() {} } },
  });
  service.sessionLock = new SessionLock({ createSource: ({ presence }) => ({ start: async () => presence.setLocked(locked), presence }), onChange: (now) => service._onSessionLock(now) });
  return { service, sent, setLocked: (now) => service.sessionLock.source.presence.setLocked(now) };
}
async function waitFor(test) {
  for (let i = 0; i < 200 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(test());
}
const open = (component, lane = "interactive") => ({ component, lane, placement: "center", source: {}, anchor: {} });

test("no panel and no dialog opens while the screen is locked", async () => {
  const { service, sent, setLocked } = desktop({ locked: true });
  for (const [component, lane] of [["workspaces"], ["launcher"], ["agent"], ["dialog", "modal"], ["keyring_prompt", "modal"], ["capture_card", "ambient"]]) {
    await assert.rejects(service.openTransientSurface(open(component, lane)), { code: "SESSION_LOCKED" });
  }
  assert.deepEqual(sent, []);
  setLocked(false);
  assert.equal((await service.openTransientSurface(open("workspaces"))).success, true);
});

test("a lock during the preparation of a panel stops it too", async () => {
  const { service, sent, setLocked } = desktop();
  service.resolveTransientAnchor = async () => { setLocked(true); return { x: 0, y: 0, width: 0, height: 0 }; };
  await assert.rejects(service.openTransientSurface(open("workspaces")), { code: "SESSION_LOCKED" });
  assert.deepEqual(sent, []);
});

test("locking closes the open panel, keeps the open dialog, and holds queued dialogs until unlocking", async () => {
  const { service, sent, setLocked } = desktop();
  await service.openTransientSurface(open("dialog", "modal"));
  const first = service.activeTransientByLane.get("modal");
  await service.openTransientSurface(open("resource_picker", "modal"));
  await service.openTransientSurface(open("quick"));
  sent.length = 0;
  setLocked(true);
  assert.deepEqual([...service.activeTransientByLane.keys()], ["modal"]);
  await service.closeTransientSurface({ requestId: first.requestId, generation: first.generation, reason: "timeout" });
  assert.equal(sent.some(([name]) => name === "transient-surface-open"), false);
  setLocked(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.activeTransientByLane.get("modal").component, "resource_picker");
});

test("on a locked screen only sound, media, power, lock and the screen reader keys act", async () => {
  const asked = [];
  const { service: windows } = desktop({ locked: true });
  const service = new DesktopShortcutService({
    log: { info() {}, warn() {}, error() {}, debug() {} }, io: { emit: (...args) => asked.push(args) },
    getService: async (name) => {
      if (name === "DesktopWindowService") return windows;
      if (name === "DesktopSessionService") return { requestAction: async (action) => { asked.push(action); return { accepted: true }; } };
      asked.push(name); return {};
    },
  }, {});
  const source = fs.readFileSync(new URL("../src/server/services/DesktopShortcutService.js", import.meta.url), "utf8");
  const actions = [...source.matchAll(/case "([a-z_]+)"/gu)].map((match) => match[1]);
  assert.ok(actions.length > 30);
  for (const action of [...actions, "dock_1", "window_menu", "something_new"].filter((name) => !allowedWhileLocked(name))) {
    assert.equal((await service.execute(action)).code, "SESSION_LOCKED", action);
  }
  assert.deepEqual(asked, []);
  await service.execute("lock");
  assert.deepEqual(asked, ["lock"]);
});

const repo = (file) => fs.readFileSync(new URL(`../../../../../${file}`, import.meta.url), "utf8");

test("the compositor holds the lock, and the lock screen starts again after every end but unlocking", async () => {
  const { screenLockProblems } = await import("../../../../../scripts/check-screen-lock.mjs");
  const shell = ["lock.rs", "session_lock.rs", "main.rs", "desktop.rs", "outputs.rs"].map((name) => `subsystems/web-runtime/shell/src/${name}`);
  const compositor = ["under-lock.hpp", "sign-layer.hpp"].map((name) => `subsystems/wayfire-remote/src/outputs/${name}`);
  const programs = ["machine_agent.py", "people_sessions.py", "remote_sessions.py"].map((name) => `mkosi.extra/usr/lib/appmage/appmage_dbus_server/${name}`)
    .concat("subsystems/web-runtime/apps/system-ui-server/src/server/desktop/LockSignal.js");
  assert.deepEqual(await screenLockProblems(async (file) => repo(file), shell, compositor, programs), []);
  const changed = (name, from, to) => screenLockProblems(async (file) => (file.endsWith(name) ? repo(file).replace(from, to) : repo(file)), shell, compositor, programs);
  assert.equal((await changed("LockedHint.js", "SetLockedHint", "Other")).length, 1, "root's service needs logind to know of the lock");
  assert.equal((await changed("DesktopWindowService.js", "new LockedHint(", "Object(")).length, 1);
  assert.equal((await changed("removable_media.py", "LockedHint", "Other")).length, 1);
  assert.equal((await changed("DesktopWindowService.js", "new LockSignal(", "Object(")).length, 1, "loginctl lock-session");
  assert.equal((await changed("LockSignal.js", 'message.member === "Lock"', 'message.member === "Unlock"')).length, 1, "only the password opens the screen");
  assert.equal((await screenLockProblems(async (file) => { if (file.endsWith("LockedHint.js")) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return repo(file); }, shell, compositor, programs)).length, 1);
  assert.equal((await changed("os-shell-lock.service", "Restart=always", "Restart=on-failure")).length, 1);
  // Without it the signed-in account is unknown after a failure, for example on waking from a long sleep.
  for (const line of ["Restart=on-failure", "RestartMode=direct"]) assert.equal((await changed("10-appmage-restart.conf", line, "")).length, 1);
  assert.equal((await changed("skel/.config/wayfire.ini", "  session-lock \\\n", "")).length, 2);
  assert.equal((await changed("main.rs", "lock::exit_status()", "session_lock::exit_status()")).length, 1);
  assert.equal((await changed("shell/src/lock.rs", "lock_mark::clear()", "Ok::<(), String>(())")).length, 1);
  assert.equal((await changed("shell/src/lock.rs", "if !done {", "if false {")).length, 1);
  // Without another picture the compositor reports a full-monitor window late, and every suspend waits 2 s.
  assert.equal((await changed("shell/src/lock.rs", "body.add_css_class(SHADE);", "")).length, 1);
  // Without the keyboard the page shows its caret and no key reaches it.
  assert.equal((await changed("shell/src/responsiveness.rs", /if had_keyboard && [^{]*\{\s*view\.grab_focus\(\);\s*\}/u, "")).length, 1);
  // A surface above the desktop takes no click while the session is locked and the lock program is away.
  assert.equal((await changed("sign-layer.hpp", "wf::under_lock::add(view->get_output(), ", "wf::scene::add_back(view->get_output()->node_for_layer(wf::scene::layer::LOCK), ")).length, 1);
  assert.equal((await changed("under-lock.hpp", "return open() ? floating_inner_node_t::find_node_at(at) : std::nullopt;", "return floating_inner_node_t::find_node_at(at);")).length, 1);
  // Whoever locks starts the lock's service.
  assert.equal((await changed("machine_agent.py", "lock_screens(people_sessions())", 'self.service.run_command(["loginctl", "lock-sessions"])')).length, 1);
  // Tab that leaves the page takes the keyboard with it.
  for (const page of ["lock/OsLockScreen.js", "login/OsLoginShell.js"]) assert.equal((await changed(page, "keepTabInside(document, root)", "null")).length, 1);
  assert.match(repo("mkosi.extra/usr/lib/systemd/user/os-shell-lock.service"), /^PartOf=graphical-session\.target$/mu);
});

test("the keys of a locked screen come from the person's wayfire.ini and are held only while it is locked", async () => {
  const keys = lockedKeys(repo("mkosi.extra/etc/skel/.config/wayfire.ini"));
  const actions = keys.map(({ action }) => action);
  for (const action of ["volume_up", "volume_down", "volume_mute", "media_play_pause", "screen_reader"]) assert.ok(actions.includes(action), action);
  assert.ok(actions.every(allowedWhileLocked));
  assert.deepEqual(keys.filter(({ repeat }) => repeat).map(({ action }) => action).sort(), ["brightness_down", "brightness_up", "volume_down", "volume_up"]);
  assert.deepEqual(lockedKeys(`[command]\nbinding_a = KEY_A\ncommand_a = os-cfg shortcut run action=launcher\n[other]\nbinding_b = KEY_B\ncommand_b = x action=volume_up\n`), []);

  // A stand-in for Wayfire's IPC socket.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "locked-keys-"));
  const file = path.join(dir, "wayfire.socket");
  const asked = [];
  const open = new Set();
  const frame = (message) => { const body = Buffer.from(JSON.stringify(message)); const head = Buffer.alloc(4); head.writeUInt32LE(body.length); return Buffer.concat([head, body]); };
  const compositor = net.createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const end = 4 + buffer.readUInt32LE(0);
        asked.push(JSON.parse(buffer.subarray(4, end)).data);
        buffer = buffer.subarray(end);
        socket.write(frame({ result: "ok", "binding-id": asked.length }));
      }
    });
  });
  await new Promise((resolve) => compositor.listen(file, resolve));
  const held = new CompositorKeys({ socketPath: async () => file });
  const pressed = [];
  try {
    await held.hold(keys.map(({ action, ...key }) => ({ ...key, press: () => pressed.push(action) })));
    assert.equal(asked.length, keys.length);
    assert.ok(asked.every((data) => data["exec-always"] === true && !("command" in data)), "reported to this connection, also while the compositor holds input back");
    assert.equal(asked[actions.indexOf("volume_up")].mode, "repeat");
    [...open][0].write(frame({ event: "command-binding", "binding-id": actions.indexOf("volume_mute") + 1 }));
    await waitFor(() => pressed.length === 1);
    assert.deepEqual(pressed, ["volume_mute"]);
    await held.hold([]);
    await waitFor(() => open.size === 0);
  } finally {
    held.drop();
    compositor.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a locked session finds the keys in the person's home, not in the service's own config folder", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "locked-home-"));
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  try {
    fs.mkdirSync(path.join(home, ".config"));
    fs.writeFileSync(path.join(home, ".config", "wayfire.ini"), repo("mkosi.extra/etc/skel/.config/wayfire.ini"));
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, "service", "config") });
    const { service } = desktop({ locked: true });
    let held = [];
    Object.assign(service, { log: { warn() {} }, lockedKeys: { hold: async (keys) => { held = keys; } } });
    service.appServer.getService = async () => null;
    await service.sessionLock.start();
    await waitFor(() => held.length);
    assert.ok(held.some(({ binding }) => /VOLUMEUP/u.test(binding)));
  } finally {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
