// Nothing opens over the lock screen (test VM, 2026-12-18: Super+W showed the open windows above it).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import DesktopShortcutService from "../src/server/services/DesktopShortcutService.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { SessionLock, allowedWhileLocked } from "../src/server/desktop/SessionLock.js";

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

test("a lock screen that crashes locks again; unlocking doesn't", () => {
  const unit = fs.readFileSync(new URL("../../../../../mkosi.extra/usr/lib/systemd/user/os-shell-lock.service", import.meta.url), "utf8");
  assert.match(unit, /^Restart=on-failure$/mu);
  assert.match(unit, /^PartOf=graphical-session\.target$/mu);
  assert.match(unit, /^StartLimitIntervalSec=0$/mu);
});
