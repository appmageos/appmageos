// App Center had no Cancel: a long or wrong download could only be stopped from the Tasks panel.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const paint = { id: "org.example.Paint", provider: "flatpak", name: "Paint", capabilities: { install: true } };
const task = (extra = {}) => ({ id: "t1", type: "app-install", appId: paint.id, providerId: "flatpak", status: "running", phase: "download", progress: 10, startTime: 5, cancellable: true, metadata: {}, ...extra });

function build(t, tasks) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  app.t = text => text;
  Object.assign(app, { activeTasks: tasks, state: { providers: [], appTypes: [] }, apps: [paint] });
  return app;
}

test("Cancel shows on the card, in the row and in the queue, only while the task can be stopped", t => {
  const app = build(t, [task()]);
  for (const manage of [false, true]) assert.match(app.catalogActions(paint, manage), /class="ac-task-cancel" data-task="t1"/);
  const body = { classList: { add() {} }, innerHTML: "" };
  app.renderQueuePopover(body);
  assert.match(body.innerHTML, /ac-task-cancel/);
  app.activeTasks = [task({ phase: "install", cancellable: false })];
  assert.doesNotMatch(app.catalogActions(paint), /ac-task-cancel/);
});

test("the command asks the task service, and refuses what can't be stopped", async t => {
  const app = build(t, [task()]);
  const calls = [];
  app.model.live = () => app;
  app.scheduleTaskReconciliation = () => {};
  app.rpc = async (...call) => { calls.push(call); return { success: true }; };
  assert.deepEqual(await app.model.cancelTask({ id: "t1" }), { id: "t1", cancelled: true });
  assert.deepEqual(calls, [["TaskRunnerRpc.cancelTask", { id: "t1" }]]);
  app.rpc = async () => ({ success: false });
  await assert.rejects(app.model.cancelTask({ id: "t1" }), { code: "CONTROL_NOT_ACTIONABLE" });
  app.activeTasks = [task({ cancellable: false })];
  await assert.rejects(app.model.cancelTask({ id: "t1" }), { code: "CONTROL_NOT_ACTIONABLE" });
  await assert.rejects(app.model.cancelTask({ id: "t2" }), { code: "TARGET_NOT_FOUND" });
});

test("progress moves without replacing the button under the pointer", t => {
  const app = build(t, [task()]);
  const parts = { span: { textContent: "" }, progress: { attrs: {}, setAttribute(name, value) { this.attrs[name] = value; }, removeAttribute(name) { delete this.attrs[name]; } }, ".ac-task-cancel": {} };
  const box = { dataset: { task: "t1" }, querySelector: selector => parts[selector] };
  let redrawn = 0;
  const host = { querySelector: () => box, querySelectorAll: () => [], set innerHTML(_html) { redrawn += 1; } };
  app.showTaskProgress(host, task({ progress: 42 }));
  assert.equal(redrawn, 0);
  assert.match(parts.span.textContent, /42%/);
  assert.equal(parts.progress.attrs.value, 42);
  app.showTaskProgress(host, task({ cancellable: false }));
  assert.equal(redrawn, 1, "the button goes when it can't be cancelled any more");
});
