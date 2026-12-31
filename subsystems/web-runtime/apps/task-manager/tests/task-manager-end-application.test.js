// An application can be ended from the list: its windows are asked to close, then what it left running is told to end.
import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationEnder } from "../src/client/ApplicationEnder.js";
import { TaskManagerModel } from "../src/client/TaskManagerModel.js";
import { OsTaskManagerApp } from "../src/client/components/OsTaskManagerApp.js";

const own = (more = {}) => ({ id: "executable:gimp:1000", name: "GIMP", kind: "native", pids: [500, 501], windows: [{ id: "w1", nativeIncarnation: "i1" }], ...more });
const inside = (more = {}) => ({ id: "window:org.appmage.Notes", name: "Notes", kind: "AppMage", sharedRuntime: true, windows: [{ id: "w9" }], ...more });

/** A desktop with windows and processes. `asks`: the window stays, as with unsaved work. `lingers`: processes outlive it. */
function desktop({ app, asks = false, lingers = false, stubborn = false, refuse = null }) {
  let clock = 1000;
  const world = { windows: (app.windows || []).map(item => ({ ...item })), pids: [...(app.pids || [])], closed: [], signals: [] };
  const exit = () => { world.pids = []; };
  world.rpc = async (method, params) => {
    if (method === "DesktopWindowRpc.performAction") {
      world.closed.push(params);
      if (!asks) { world.windows = world.windows.filter(item => item.id !== params.id); if (!lingers) exit(); }
      return { phase: "dispatched" };
    }
    if (method === "DesktopWindowRpc.listWindows") return world.windows;
    if (method === "SystemRpc.getSystemMetricsSnapshot") {
      clock += 1;
      return { timestamp: clock, applications: world.pids.length ? [{ id: app.id, pids: world.pids }] : [], processes: [{ pid: 77, key: "77:1", state: "S" }, ...world.pids.map(pid => ({ pid, key: `${pid}:1`, state: "S" }))] };
    }
    throw new Error(`unexpected ${method}`);
  };
  world.ender = new ApplicationEnder({
    rpc: world.rpc, now: () => clock, wait: async (ms) => { clock += ms; },
    terminate: async (item, force) => { world.signals.push([item.pid, item.key, force]); if (refuse) return { success: false, error: refuse }; if (!stubborn || force) exit(); return { success: true }; }
  });
  return world;
}

test("an app that closes by itself gets no signal", async () => {
  const world = desktop({ app: own() });
  assert.deepEqual(await world.ender.end(own()), { ended: true, state: "ended", canForce: true });
  assert.deepEqual(world.closed, [{ id: "w1", action: "close", expectedIncarnation: "i1" }]);
  assert.deepEqual(world.signals, []);
});

test("what stays behind after the last window is told to end, by its exact identity", async () => {
  const world = desktop({ app: own(), lingers: true });
  assert.equal((await world.ender.end(own())).ended, true);
  assert.deepEqual(world.signals, [[500, "500:1", false], [501, "501:1", false]], "only this app's processes");
});

test("a window that stays open (unsaved work) stops it there: nothing is killed and nothing is claimed", async () => {
  const world = desktop({ app: own(), asks: true });
  assert.deepEqual(await world.ender.end(own()), { ended: false, state: "open", canForce: true });
  assert.deepEqual(world.signals, []);
  const forced = await world.ender.end(own(), { force: true });
  assert.equal(forced.ended, true);
  assert.deepEqual(world.signals.map(([, , force]) => force), [true, true]);
});

test("a process that ignores the signal, or may not be signalled, is no success", async () => {
  assert.deepEqual(await desktop({ app: own(), lingers: true, stubborn: true }).ender.end(own()), { ended: false, state: "running", canForce: true });
  await assert.rejects(desktop({ app: own(), lingers: true, refuse: "Administrator elevation is required." }).ender.end(own()), /elevation/u);
});

test("an app inside the desktop only has its windows closed", async () => {
  const world = desktop({ app: inside() });
  assert.deepEqual(await world.ender.end(inside()), { ended: true, state: "ended", canForce: false });
  await assert.rejects(world.ender.end(inside(), { force: true }), error => error.code === "CONTROL_NOT_ACTIONABLE");
  assert.deepEqual(world.signals, []);
});

test("the desktop, its services and Boxes can't be ended", () => {
  const parts = [{ id: "appmage-desktop:1000", kind: "system", pids: [10] }, { id: "pipewire.service", kind: "native", pids: [11] }, { id: "wayland-wm@wayfire.service", kind: "native", pids: [12] },
    { id: "init.scope", kind: "native", pids: [13] }, { id: "android:1000", kind: "android", pids: [14] }, { id: "libpod-abc", kind: "container", pids: [15] }];
  for (const part of parts) assert.equal(ApplicationEnder.canEnd(part), false, part.id);
  for (const app of [own(), inside(), { id: "flatpak:org.gimp.GIMP", kind: "flatpak", pids: [20] }, { id: "app-gimp-12.scope", kind: "native", pids: [21] }]) assert.equal(ApplicationEnder.canEnd(app), true, app.id);
  // A window matched to a service's group is closed, but the service is not signalled.
  assert.equal(ApplicationEnder.ownsProcesses({ id: "pipewire.service", kind: "native", pids: [11], windows: [{ id: "w" }] }), false);
});

test("the command refuses unknown apps, system parts and force without the person's yes", async () => {
  const applications = [own(), { id: "appmage-services:1000", name: "AppMage Services", kind: "system", pids: [9] }];
  const model = new TaskManagerModel({ app: { pages: {}, root: {}, mergedApplications: () => applications, snapshot: {} } });
  await assert.rejects(model.endApplication({ applicationId: "ghost" }), error => error.code === "TARGET_NOT_FOUND");
  await assert.rejects(model.endApplication({ applicationId: "appmage-services:1000" }), error => error.code === "CONTROL_NOT_ACTIONABLE");
  await assert.rejects(model.endApplication({ applicationId: own().id, force: true }), /confirmForce/u);
  assert.deepEqual(model.list("applications").rows.map(row => row.canEnd), [true, false]);
});

function inspector(item, results) {
  const said = { calls: [], asked: [], alerts: [] };
  const app = Object.assign(Object.create(OsTaskManagerApp.prototype), {
    selected: { kind: "applications", key: item.id }, mergedApplications: () => [item], updateInspector() {},
    runCommand: async (id, input) => { said.calls.push([id, input]); const result = results.shift(); return result && { result }; },
    destructiveDialog: async (text) => { said.asked.push(text); return said.answer !== false; }, alertDialog: async (text) => { said.alerts.push(text); }
  });
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  return { app, said };
}

test("the End app button: force is asked first, and an app that stays open is said", async () => {
  const forced = inspector(own(), [{ ended: false, state: "open", canForce: true }, { ended: true, state: "ended", canForce: true }]);
  await forced.app.performAction("end-app");
  assert.deepEqual(forced.said.calls.map(([id, input]) => [id, input.force === true]), [["task-manager.application.end", false], ["task-manager.application.end", true]]);
  assert.match(forced.said.asked[0], /GIMP is still open.*Unsaved work is lost/u);
  assert.deepEqual(forced.said.alerts, []);

  const kept = inspector(own(), [{ ended: false, state: "open", canForce: true }]);
  kept.said.answer = false;
  await kept.app.performAction("end-app");
  assert.equal(kept.said.calls.length, 1, "no answer, no force");

  const shared = inspector(inside(), [{ ended: false, state: "open", canForce: false }]);
  await shared.app.performAction("end-app");
  assert.deepEqual(shared.said.asked, []);
  assert.match(shared.said.alerts[0], /Notes is still open/u);

  const failed = inspector(own(), [null]);
  await failed.app.performAction("end-app");
  assert.match(failed.said.alerts[0], /could not be ended/u);
});
