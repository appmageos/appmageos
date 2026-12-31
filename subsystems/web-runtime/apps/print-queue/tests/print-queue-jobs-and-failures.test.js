// docs/usage.md: jobs say how they stand, the list updates itself, and what fails is said.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PrintQueueModel } from "../src/client/PrintQueueModel.js";
import { OsPrintQueueApp } from "../src/client/components/OsPrintQueueApp.js";
import { destroyPrintQueueComponent, printQueueComponent } from "./helpers/print-queue-component-fixture.js";

const JOBS = [{ id: "office-2-12", printer: "office-2", owner: "ada", queueState: "not-completed" }, { id: "office-2-9", printer: "office-2", owner: "ada", queueState: "completed" }];

function shown(model) {
  const texts = [], buttons = [];
  const node = (_tag, _cls, text) => { if (text) texts.push(text); return { dataset: {}, style: {}, setAttribute() {}, append() {}, replaceChildren() {}, addEventListener(_type, run) { this.press = run; }, set innerHTML(html) { texts.push(html); } }; };
  const app = Object.assign(Object.create(OsPrintQueueApp.prototype), { model, root: node(), el: node, releaseCommandBindings() {}, log: { warn() {} },
    button: (_class, label, binding) => { const made = Object.assign(node(), { label, binding }); buttons.push(made); return made; } });
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  const draw = () => { texts.length = 0; buttons.length = 0; app.renderContent(); return { text: texts.join(" | "), labels: buttons.map(item => `${item.label}:${item.binding.input?.id || item.binding.input?.printer || ""}`) }; };
  return { app, buttons, draw };
}

test("a waiting job can be cancelled, a finished one printed again; both name the printer and how they stand", () => {
  const model = new PrintQueueModel({ printers: [{ name: "office-2", status: "ready" }], jobs: JOBS });
  const { draw } = shown(model);
  const { text, labels } = draw();
  assert.deepEqual(labels, ["Pause:office-2", "Cancel:office-2-12", "Print again:office-2-9"]);
  assert.match(text, /Job 12.*Waiting to print · office-2 · ada.*Finished or cancelled.*Job 9/u);
  model.setPrinters([{ name: "office-2", status: "paused" }]);
  assert.match(draw().text, /Waiting: the printer is paused/u);
});

test("without a printer there is a way to add one", async () => {
  const asked = [];
  const { app, buttons, draw } = shown(new PrintQueueModel({}));
  app.rpc = async (method, params) => { asked.push([method, params.tab]); };
  assert.ok(draw().labels.includes("Add a printer:"));
  await buttons.find(item => item.label === "Add a printer").binding();
  assert.deepEqual(asked, [["DesktopAppRegistryRpc.launchApp", "printers"]]);
});

test("a cancel that fails is said until the next try", () => {
  const { buttons, draw, app } = shown(new PrintQueueModel({ jobs: JOBS }));
  draw();
  const cancel = buttons.find(item => item.label === "Cancel");
  cancel.binding.onError(Object.assign(new Error("cancel-job: client-error"), { code: "FAILED" }));
  const { text } = draw();
  assert.match(text, /The print job couldn't be cancelled/u);
  assert.doesNotMatch(text, /client-error/u);
  cancel.press();
  assert.doesNotMatch(draw().text, /couldn't be cancelled/u);
  buttons.find(item => item.label === "Cancel").binding.onError(Object.assign(new Error("closed"), { code: "ADMIN_REQUIRED" }));
  assert.equal(app.actionError, null, "the person said no: nothing failed");
});

test("an open window asks again by itself and redraws only what changed", async () => {
  let drawn = 0, asked = 0, jobs = JOBS;
  const model = new PrintQueueModel({ delegate: { onRender: () => { drawn += 1; }, onRefresh: async () => { asked += 1; return { printers: [{ name: "office-2" }], jobs }; } } });
  const app = Object.assign(Object.create(OsPrintQueueApp.prototype), { model });
  await app.poll();
  const first = drawn;
  await app.poll(); await app.poll();
  assert.deepEqual([asked, drawn], [3, first], "nothing changed, nothing drawn");
  jobs = [];
  await app.poll();
  assert.ok(drawn > first);
  model.lastRefreshError = "PRINT_SYSTEM_UNAVAILABLE";
  assert.equal(app.poll(), null, "the model asks at its own pace then");
  model.destroy();
});

const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };
const asking = (jobs, more = {}) => ({ onRefresh: async () => ({ jobs: jobs() }), ...more });

test("as in the window, only a job that hasn't ended is cancelled and only an ended one printed again", async () => {
  const asked = [];
  const model = new PrintQueueModel({ jobs: JOBS, delegate: asking(() => JOBS, { onCancelJob: async id => { asked.push(id); }, onRetryJob: async id => { asked.push(id); } }) });
  await assert.rejects(model.cancelJob("office-2-9"), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(model.retryJob("office-2-12"), code("CONTROL_NOT_ACTIONABLE"));
  assert.deepEqual(asked, [], "the print system isn't even asked");
});

test("a job that went to the printer first isn't said to be cancelled; one printed again tells how it stands", async () => {
  const ended = state => () => [{ id: "office-2-12", printer: "office-2", queueState: "completed", state }];
  const cancel = state => new PrintQueueModel({ jobs: JOBS, delegate: asking(ended(state), { onCancelJob: async () => {} }) }).cancelJob("office-2-12");
  await assert.rejects(cancel("finished"), code("VERIFICATION_FAILED"));
  assert.deepEqual(await cancel("cancelled"), { id: "office-2-12", cancelled: true });
  const again = state => new PrintQueueModel({ jobs: ended("cancelled")(), delegate: asking(ended(state), { onRetryJob: async () => {} }) }).retryJob("office-2-12");
  assert.deepEqual(await again("finished"), { id: "office-2-12", retried: true, state: "finished" }, "a short job has ended again already");
  await assert.rejects(again("cancelled"), code("VERIFICATION_FAILED"));
});

test("a change that can't be read back isn't said to have failed", async () => {
  const model = new PrintQueueModel({ jobs: JOBS, printers: [{ name: "office-2", status: "ready" }],
    delegate: { onCancelJob: async () => {}, onPausePrinter: async () => {}, onRefresh: async () => { throw Object.assign(new Error("gone"), { code: "PRINT_SYSTEM_UNAVAILABLE" }); } } });
  const { buttons, draw } = shown(model);
  draw();
  const cancel = buttons.find(item => item.label === "Cancel");
  for (const change of [() => model.pausePrinter("office-2"), () => model.cancelJob("office-2-12")]) {
    const error = await change().then(() => null, reason => reason);
    code("VERIFICATION_FAILED")(error);
    assert.match(error.message, /isn't known whether it happened/u);
    cancel.binding.onError(error);
  }
  assert.match(draw().text, /isn't answering/u);
  assert.doesNotMatch(draw().text, /couldn't be/u);
  model.destroy();
});

test("the time an administrator needs for the password is no failure; what fails after it is told", async () => {
  let answer, paused = false;
  const model = new PrintQueueModel({ printers: [{ name: "office-2", status: "ready" }], delegate: {
    onPausePrinter: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }), onRefresh: async () => ({ printers: [{ name: "office-2", status: paused ? "paused" : "ready" }] }) } });
  const app = printQueueComponent(model), settle = () => new Promise(resolve => setImmediate(resolve));
  Object.assign(app, { approvalWaitMs: 5, renderContent() {} });
  app.t = text => text;
  try {
    const outcome = await app.applicationContract.execute("print-queue.printer.pause", { printer: "office-2" });
    assert.equal(outcome.result.finished, false);
    assert.equal(outcome.verification.pending, true, "not told as done");
    assert.equal(app.actionError ?? null, null);
    paused = true; answer.resolve(); await settle();
    assert.equal(model.printers[0].isPaused, true);
    await app.applicationContract.execute("print-queue.printer.pause", { printer: "office-2" });
    answer.reject(Object.assign(new Error("no"), { code: "ADMIN_REQUIRED" })); await settle();
    assert.equal(app.actionError ?? null, null, "a closed question is no failure");
    await app.applicationContract.execute("print-queue.printer.pause", { printer: "office-2" });
    answer.reject(Object.assign(new Error("raw"), { code: "PRINTER_CHANGE_FAILED" })); await settle();
    assert.equal(app.actionError, "The printer couldn't be paused. Try again.");
  } finally { destroyPrintQueueComponent(app); }
});

test("while an administrator is still asked, the same change can't be started again", async () => {
  const asked = [];
  let model;
  const ended = [{ id: "office-2-9", printer: "office-2", queueState: "completed", state: "finished" }, { id: "office-2-8", printer: "office-2", queueState: "completed", state: "finished" }];
  model = new PrintQueueModel({ jobs: ended, delegate: asking(() => ended, { onRetryJob: id => new Promise((resolve, reject) => asked.push({ id, resolve, reject })) }) });
  const first = model.retryJob("office-2-9");
  await assert.rejects(model.retryJob("office-2-9"), code("COMMAND_BUSY"));
  const other = model.retryJob("office-2-8");
  assert.deepEqual(asked.map(item => item.id), ["office-2-9", "office-2-8"], "another job isn't held up");
  asked[0].resolve(); asked[1].reject(new Error("closed"));
  await first; await assert.rejects(other);
  const again = model.retryJob("office-2-8");
  asked[2].resolve(); await again;
  const { buttons, draw, app } = shown(model);
  draw();
  buttons.find(item => item.label === "Print again").binding.onError(Object.assign(new Error("open"), { code: "COMMAND_BUSY" }));
  assert.equal(app.actionError ?? null, null, "the question is still open: nothing failed");
});

test("half an answer of the print system is no list", async () => {
  const app = printQueueComponent(undefined), answers = { "SystemRpc.getPrinters": [{ name: "office-2", status: "ready" }], "SystemRpc.getPrintJobSnapshot": { jobs: JOBS, queries: { notCompleted: { ok: true }, completed: { ok: true } } } };
  app.rpc = async method => answers[method];
  try {
    await app.model.refresh();
    answers["SystemRpc.getPrintJobSnapshot"] = { jobs: [JOBS[1]], queries: { notCompleted: { ok: false }, completed: { ok: true } } };
    await assert.rejects(app.model.refresh());
    const { jobs, error } = app.model.getJobs();
    assert.equal(jobs.length, 2, "the job that still has to print isn't gone");
    assert.ok(error);
  } finally { destroyPrintQueueComponent(app); }
});

test("Settings that don't open are told", async () => {
  for (const rpc of [async () => ({ success: false }), async () => { throw new Error("gone"); }]) {
    const { app, draw } = shown(new PrintQueueModel({}));
    app.rpc = rpc;
    await app.openPrinterSettings();
    assert.match(draw().text, /Couldn't open Settings/u);
  }
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const script = await readFile(new URL("../../../../../scripts/test/print-queue-live-contract.mjs", import.meta.url), "utf8");
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  for (const job of jobs) assert.ok(script.includes(`"${job}"`), job);
});
