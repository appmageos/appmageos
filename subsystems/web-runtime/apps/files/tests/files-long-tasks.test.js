// FILES-4: the window follows a copy for as long as it takes; nothing calls a running copy a failure.
import test from "node:test";
import assert from "node:assert/strict";
import { FileTaskTracker } from "../src/client/FileTaskTracker.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { FileStatusBar } from "../src/client/components/FileStatusBar.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

const fill = (key, values) => String(key).replace(/\{(\w+)\}/gu, (m, k) => (values && k in values ? String(values[k]) : m));
function socket() {
  const handlers = new Map();
  return { on: (name, fn) => handlers.set(name, fn), off: name => handlers.delete(name), emit: (name, value) => handlers.get(name)?.(value), handlers };
}
const task = (over = {}) => ({ id: "task-0001", type: "copy", status: "running", progress: 10, startTime: 1, metadata: { count: 3 }, ...over });

test("a copy that outlasts every command wait is followed to its real end", async () => {
  let list = [task()];
  const events = socket();
  const tracker = new FileTaskTracker({ rpc: async () => list, socket: events, pollMs: 20 });
  let ended = null;
  const waiting = tracker.waitFor("task-0001").then(value => { ended = value; });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(ended, null, "still running is not an end");
  events.emit("task-progress", task({ progress: 80 }));
  assert.equal(tracker.active[0].progress, 80);
  events.emit("task-progress", task({ status: "completed", progress: 100 }));
  await waiting;
  assert.equal(ended.status, "completed");
  assert.deepEqual(tracker.active, []);
  tracker.stop();
  assert.equal(events.handlers.size, 0);
});

test("a lost event is covered by reading again, and a task the session no longer knows ends the wait", async () => {
  let list = [task()];
  const tracker = new FileTaskTracker({ rpc: async () => list, socket: socket(), pollMs: 10 });
  const first = tracker.waitFor("task-0001");
  list = [task({ status: "failed" })];
  assert.equal((await first).status, "failed");
  const second = tracker.waitFor("task-gone");
  assert.equal(await second, null);
  tracker.stop();
});

test("a window that opens later shows the copy that is already going on, and closing it does not stop the copy", async () => {
  const called = [];
  const tracker = new FileTaskTracker({ rpc: async method => { called.push(method); return [task(), task({ id: "old-1", status: "failed" }), { id: "app-1", type: "app-install", status: "running" }]; }, socket: socket() });
  await tracker.start();
  assert.deepEqual(tracker.active.map(item => item.id), ["task-0001"]);
  assert.equal(tracker.last, null, "an old failure is not shown as news");
  tracker.stop();
  assert.deepEqual([...new Set(called)], ["TaskRunnerRpc.listTasks"], "nothing was cancelled");
});

test("a paste of 300 items is one background task, so closing the window loses nothing", async () => {
  const sent = [];
  const files = Array.from({ length: 300 }, (_, i) => ({ name: `f${i}`, path: `/src/f${i}`, isDir: false, size: 20 * 1024 * 1024 }));
  let listings = 0;
  const model = new FilesModel({ app: { browser: {}, sidebar: {}, breadcrumbs: {}, rpc: async (method, params) => {
    if (method === "FileManagerRpc.listDirectory") { listings++; return { files: params.directoryPath === "/src" ? files : [], readOnly: false }; }
    sent.push([method, params]); return { taskId: "task-0001" };
  } } });
  const started = await model.transfer({ paths: files.map(item => item.path), targetDirectory: "/stick" });
  assert.equal(started.taskId, "task-0001");
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1].sourcePaths.length, 300);
  assert.ok(listings <= 2, "each folder is read once");
});

test("the window tells the person only when the copy really failed, with counts and a reason", async () => {
  const app = Object.create(OsFileManagerApp.prototype);
  const reports = [];
  let finish;
  Object.assign(app, { destroyed: false, refreshWorkspace: async () => {}, browser: { reportFailure: async (title, error) => { reports.push([title, error.task.id]); } } });
  Object.defineProperty(app, "log", { value: { warn() {} } });
  app.model = Object.assign(Object.create(FilesModel.prototype), { transfer: async () => ({ taskId: "task-0001" }) });
  app.fileTasks = { waitFor: () => new Promise(resolve => { finish = resolve; }) };
  const started = await app.startFileTask("transfer", {}, "Paste failed");
  assert.equal(started.taskId, "task-0001");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(reports, [], "a running copy is not a failure");
  finish(task({ status: "failed", metadata: { results: [{ source: "a", state: "failed", code: "ENOSPC" }] } }));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(reports, [["Paste failed", "task-0001"]]);
});

test("the status bar shows progress and a Cancel button that runs the command", () => {
  const element = (tag, className, text) => ({ tag, className, textContent: text || "", style: {}, attributes: {}, children: [], listeners: {}, append(...items) { this.children.push(...items); }, setAttribute(k, v) { this.attributes[k] = v; }, addEventListener(k, fn) { this.listeners[k] = fn; } });
  const ran = [];
  const bar = Object.create(FileStatusBar.prototype);
  Object.assign(bar, { el: element, t: fill, tasks: [task({ progress: 42, speed: "3.0 MB/s", cancellable: true }), task({ id: "b" })], lastTask: null, app: { run: (...args) => { ran.push(args); return Promise.resolve(); } } });
  const [text, progress, cancel] = bar.renderTask().children;
  assert.equal(text.textContent, "Copying 3 items · 42% · 3.0 MB/s · 1 more");
  assert.equal(progress.attributes["aria-valuenow"], "42");
  cancel.listeners.click();
  assert.deepEqual(ran, [["files.task.cancel", { taskId: "task-0001" }]]);
  bar.tasks = [];
  bar.lastTask = task({ status: "cancelled", metadata: { outcome: { total: 3, done: 1, failed: 0, cancelled: 2, first: null } } });
  assert.equal(bar.renderTask().textContent, "Cancelled. 1 of 3 items were copied.");
});

test("a copy to a cloud drive ends the wait, and stays in the bar until its upload is done", async () => {
  const events = socket(), done = (uploading) => task({ status: "completed", metadata: { count: 3, outcome: { total: 3, done: 3, failed: 0, uploading } } });
  let list = [task()];
  const tracker = new FileTaskTracker({ rpc: async () => list, socket: events, pollMs: 1000, showResultMs: 1 });
  const text = () => { const bar = Object.create(FileStatusBar.prototype); Object.assign(bar, { tasks: tracker.active, lastTask: tracker.last, uploading: tracker.uploading, t: fill, el: (_tag, _class, textContent) => ({ textContent, setAttribute() {} }) }); return bar.renderTask()?.textContent ?? null; };
  const ended = tracker.waitFor("task-0001");
  await new Promise(resolve => setTimeout(resolve, 5)); // the first list has been read
  list = [done(1)];
  events.emit("task-progress", done(1));
  assert.equal((await ended).status, "completed", "nobody waits for the upload");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(text(), "Copied, still uploading");
  events.emit("task-progress", done(0));
  assert.equal(text(), "Items copied: 3");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(text(), null);
  // A window that opens later shows it too.
  const later = new FileTaskTracker({ rpc: async () => [done(2)], socket: socket(), pollMs: 1000 });
  await later.start();
  assert.equal(later.uploading.length, 1);
  tracker.stop(); later.stop();
});
