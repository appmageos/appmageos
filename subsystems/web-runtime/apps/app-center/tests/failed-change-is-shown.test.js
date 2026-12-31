// A failed install, update or removal is said in App Center: on the app's card or row, in its details and in the status line,
// in the person's words. It used to turn back into the button it came from without a word.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import TaskRunnerService from "../../system-ui-server/src/server/services/TaskRunnerService.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";
import { AppProvider } from "../../system-ui-server/src/server/services/app-center/AppProvider.js";

const RAW = "flatpak: error: Unable to load summary from remote (404)";
const failed = (extra = {}) => ({ id: "t1", type: "app-install", appId: "org.example.Paint", providerId: "flatpak", status: "failed", endTime: 2000, error: RAW, message: RAW, ...extra });
const paint = { id: "org.example.Paint", provider: "flatpak", name: "Paint", capabilities: { install: true } };

function build(t, tasks = []) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const statuses = [];
  Object.assign(app, { taskWatchStartedAt: 1000, activeTasks: tasks, state: { providers: [], appTypes: [] }, view: "discover", apps: [paint] });
  app.t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
  app.setStatus = (text, tone) => statuses.push([text, tone]);
  app.visibleApp = (provider, id) => (id === paint.id ? paint : null);
  app.renderQueue = app.patchTaskPresentations = () => {};
  app.loadApps = async () => {};
  app.workspaceHost = { querySelector: () => null };
  return { app, statuses };
}

test("the card and the Library row say that it failed, without the service's raw text", (t) => {
  const { app } = build(t, [failed()]);
  for (const manage of [false, true]) {
    const html = app.catalogActions(paint, manage);
    assert.match(html, /role="alert".*It couldn&#39;t be installed\./);
    assert.doesNotMatch(html, /flatpak: error|404/);
  }
  assert.match(app.catalogActions(paint), /data-installed="false"/, "and Install is there to try again");
});

test("each kind of change and each known reason has its own words", (t) => {
  const { app } = build(t);
  const text = (type, problemCode) => app.taskProblemText(failed({ type, metadata: { problemCode } }));
  assert.match(text("app-uninstall"), /^It couldn't be removed\./);
  assert.match(text("app-update", "PERMISSIONS_ADDED"), /^It couldn't be updated\. The new version asks for more permissions/);
  assert.match(text("app-update", "UPDATE_UNDONE"), /version you had is still in place/);
  assert.match(text("app-update", "UPDATE_NOT_UNDONE"), /doesn't start either/);
  assert.match(text("app-install", "BOX_DISK_FULL"), /free disk space/);
  assert.match(text("app-install", "STORE_UNREACHABLE"), /store can't be reached/);
  assert.doesNotMatch(text("app-install", "E_ODD"), /E_ODD/);
});

test("the status line says it once, and only for a change that failed while the window was open", async (t) => {
  const { app, statuses } = build(t);
  app.rpc = async () => [failed()];
  await app.reconcileTaskRunner();
  await app.reconcileTaskRunner();
  assert.deepEqual(statuses.filter(([text]) => text).map(([text, tone]) => [text.startsWith("Paint: It couldn't be installed."), tone]), [[true, true]]);
  const old = build(t, [failed({ endTime: 10 })]);
  assert.doesNotMatch(old.app.catalogActions(paint), /role="alert"/);
});

test("a change that was cut off by a log out or restart is named the next time, while it still isn't done", (t) => {
  const cutOff = (type, extra = {}) => failed({ type, endTime: Date.now() - 1000, metadata: { problemCode: "INTERRUPTED" }, ...extra });
  const shown = (task, record) => {
    const { app } = build(t, [task]);
    app.taskWatchStartedAt = Date.now();
    app.visibleApp = () => ({ ...paint, ...record });
    return app.taskProblem(paint);
  };
  assert.match(shown(cutOff("app-install"), {}), /Installing it was interrupted/);
  assert.match(shown(cutOff("app-update"), { installed: true, updateAvailable: true }), /The version you had still works/);
  assert.match(shown(cutOff("app-uninstall"), { installed: true }), /Remove it again/);
  assert.doesNotMatch(shown(cutOff("subsystem-update", { providerId: "flatpak" }), { installed: true, updateAvailable: true }), /RAW|flatpak: error/);
  // Done after all, or long ago.
  assert.equal(shown(cutOff("app-install"), { installed: true }), "");
  assert.equal(shown(cutOff("app-update"), { installed: true, updateAvailable: false }), "");
  assert.equal(shown(cutOff("app-uninstall"), {}), "");
  assert.equal(shown(cutOff("app-install", { endTime: Date.now() - 8 * 86_400_000 }), {}), "");
});

test("the service marks what a session's end cut off, and keeps the rest of the record", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cut-off-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, "jobs.json");
  await writeFile(statePath, JSON.stringify([
    { id: "a", type: "app-update", status: "running", startTime: 5, metadata: { totalBytes: 9 }, appId: "x", providerId: "store" },
    { id: "b", type: "app-install", status: "completed", startTime: 5, endTime: Date.now(), metadata: {} }
  ]));
  const service = new TaskRunnerService({ getService: async () => ({}) }, { statePath });
  await service.initialize();
  assert.deepEqual(service.getTask("a").metadata, { totalBytes: 9, problemCode: "INTERRUPTED" });
  assert.equal(service.getTask("a").status, "failed");
  assert.equal(service.getTask("b").metadata.problemCode, undefined);
});

test("trying again, or a later success, takes the message away", (t) => {
  const { app } = build(t, [failed(), failed({ id: "t2", status: "running", endTime: undefined, startTime: 3000 })]);
  assert.doesNotMatch(app.catalogActions(paint), /role="alert"/);
  app.activeTasks[1] = failed({ id: "t2", status: "completed", endTime: 4000 });
  assert.doesNotMatch(app.catalogActions(paint), /role="alert"/);
});

test("open details show the failure and take it away again", (t) => {
  const { app } = build(t, [failed()]);
  const part = () => ({ style: {}, innerHTML: "", dataset: {} });
  const parts = { ".ac-details-action": { ...part(), dataset: { id: paint.id, provider: "flatpak" } }, ".ac-details-progress-container": part(), ".ac-details-problem": part() };
  app.workspaceHost = { querySelector: () => ({ querySelector: (selector) => parts[selector] }) };
  app.updateDetailModal(app.activeTasks[0]);
  assert.match(parts[".ac-details-problem"].innerHTML, /It couldn&#39;t be installed/);
  app.activeTasks = [failed({ status: "running" })];
  app.updateDetailModal(app.activeTasks[0]);
  assert.equal(parts[".ac-details-problem"].innerHTML, "");
});

test("the job record carries the reason's code in its metadata, where an earlier version can read it", async () => {
  class Source extends AppProvider { static definition = { id: "flatpak" }; }
  const task = {};
  let run;
  const runner = { createTask: () => task, updateTask() {}, broadcastTasks() {} };
  const source = new Source({ appServer: { getService: async () => runner }, enqueueOperation: (_task, _runner, operation) => { run = operation(); } });
  await source.task("update", paint.id, async () => { throw Object.assign(new Error("more"), { code: "PERMISSIONS_ADDED" }); });
  await run;
  assert.equal(task.status, "failed");
  assert.equal(task.metadata.problemCode, "PERMISSIONS_ADDED");
});
