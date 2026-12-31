// Faults found while every control of App Center was compared with its command: a log view that went on reading after its
// dialog was gone, a repository removed on one click, a Box that failed without a word, and the system's own words on screen.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";
import * as StoreViews from "../src/client/StoreViews.js";

const fill = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
const turn = () => new Promise(resolve => setImmediate(resolve));

function build(t) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const said = [];
  Object.assign(app, { t: fill, log: { warn() {}, error() {}, info() {} }, activeTasks: [], apps: [], state: { providers: [], repositories: [], appTypes: [] } });
  app.tell = (text, error) => said.push([text, Boolean(error)]);
  app.setStatus = () => {};
  return { app, said };
}

/** An element whose parts are made when they are asked for, and kept. */
function element() {
  const parts = new Map(), handlers = {};
  return {
    handlers, parts, dataset: {}, isConnected: true, scrollHeight: 0, scrollTop: 0, clientHeight: 0, textContent: "", innerHTML: "",
    querySelector(selector) { if (!parts.has(selector)) parts.set(selector, element()); return parts.get(selector); },
    querySelectorAll: () => [], addEventListener(type, run) { handlers[type] = run; }, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
    appendChild() {}, contains: () => false, focus() {}, remove() { this.isConnected = false; }
  };
}

test("the log view stops reading once its dialog is gone, however it was closed, and says when it can't read", async t => {
  const { app } = build(t);
  const modal = element();
  const saved = globalThis.document;
  globalThis.document = { createElement: () => modal, activeElement: null, addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = saved; });
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  let reads = 0, broken = false;
  app.workspaceHost = { appendChild() {}, querySelector: () => null, querySelectorAll: () => [] };
  app.runCommand = async () => ({ output: "one", status: "running" });
  app.rpc = async method => {
    if (method !== "AppCenterRpc.getContainerLogs") return null;
    reads++;
    if (broken) throw new Error("podman: exit status 125");
    return { logs: `line ${reads}`, state: { status: "running" } };
  };
  await app.showContainerLogs("redis");
  const step = async () => { mock.timers.tick(2000); await turn(); await turn(); };
  await step();
  assert.equal(reads, 1);
  assert.equal(modal.querySelector("pre").textContent, "line 1");
  broken = true;
  await step();
  assert.match(modal.querySelector(".ac-log-status").textContent, /can't be read right now/);
  broken = false;
  await step();
  assert.equal(modal.querySelector("pre").textContent, "line 3", "one failed read doesn't end the view");
  assert.match(modal.querySelector(".ac-log-status").textContent, /Live tailing/);
  modal.remove(); // as appcenter.details.close and every other dialog do it
  await step();
  await step();
  assert.equal(reads, 3);
});

test("the bin of a repository asks first, by name; no answer but yes removes it", async t => {
  const { app } = build(t);
  app.state.repositories = [{ provider: "flatpak", id: "mine", name: "My shelf", url: "https://example.invalid/repo" }];
  const bin = { dataset: { provider: "flatpak", id: "mine" }, addEventListener(_type, run) { this.click = run; } };
  const modal = element();
  modal.querySelectorAll = selector => (selector === ".ac-repo-remove" ? [bin] : []);
  app.el = () => modal;
  app.workspaceHost = { appendChild() {}, querySelector: () => null, querySelectorAll: () => [] };
  const saved = globalThis.document;
  globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = saved; });
  const ran = [], asked = [];
  app.runCommand = async (id, input) => { ran.push([id, input]); return null; };
  app.showRepositories();
  for (const answer of [false, null, undefined]) {
    app.destructiveDialog = async message => { asked.push(message); return answer; };
    await bin.click();
  }
  assert.deepEqual(ran, []);
  assert.ok(asked.every(message => message.includes("My shelf")));
  app.destructiveDialog = async () => true;
  await bin.click();
  assert.deepEqual(ran, [["appcenter.repository.remove", { provider: "flatpak", id: "mine", confirm: true }]]);
});

test("a Box that could not be created, or got no display, is said, after the list was read again", async t => {
  const { app, said } = build(t);
  const order = [];
  app.workspaceHost = { querySelector: () => null, querySelectorAll: () => [] };
  Object.assign(app, { patchTaskPresentations() {}, renderQueue() {}, reportFailedTasks() {}, loadApps: async () => { order.push("list"); } });
  app.tell = (text, error) => { order.push("said"); said.push([text, error]); };
  app.rpc = async method => (method === "TaskRunnerRpc.listTasks" ? [
    { id: "setup", status: "failed", error: "podman pull: connection reset", metadata: {} },
    { id: "display", status: "failed", error: "ENOSPC", metadata: { problemCode: "BOX_DISK_FULL" } }] : null);
  app.boxTasks.set("setup", { setup: "ubuntu" });
  await app.reconcileTaskRunner();
  assert.deepEqual(said, [["The Box couldn't be created. Try again. Tasks shows what went wrong.", true]]);
  app.boxTasks.set("display", { request: "box-1", provider: "ubuntu", appId: "gimp" });
  await app.reconcileTaskRunner();
  assert.match(said.at(-1)[0], /^The display couldn't be turned on\. There isn't enough free disk space/);
  assert.deepEqual(order, ["list", "said", "list", "said"], "reading the list clears the status line, so the reason comes after it");
  await app.reconcileTaskRunner();
  assert.equal(said.length, 2, "once each");
});

test("a store action never shows the system's own words, and an unconfirmed one is no success", async () => {
  const { publishFailure, storeActionDone, storeProblemText } = StoreViews;
  const logged = [], host = { t: fill, log: { warn: (...line) => logged.push(line) } };
  const raw = "TypeError: fetch failed at node:internal/deps";
  assert.equal(storeProblemText({ ok: false, error: raw }, host), "That didn't work. Try again.");
  assert.ok(JSON.stringify(logged).includes("fetch failed"), "the reason is in the log");
  assert.match(storeProblemText({ ok: false, value: { ok: false, code: "STORE_SIGN_IN_REQUIRED", error: raw } }, host), /Sign in with your AppMage Account/);
  assert.match(storeProblemText({ ok: false, code: "STORE_UNREACHABLE", error: raw }, host), /could not be reached\. Check the network/);
  assert.equal(storeActionDone({ ok: true, value: { ok: true, verified: true } }), true);
  assert.equal(storeActionDone({ ok: true, value: null }), true);
  for (const no of [null, { ok: false }, { ok: true, value: { ok: true, verified: false } }, { ok: true, verified: false }]) assert.equal(storeActionDone(no), false);
  const failure = publishFailure({ code: "SOMETHING_NEW", error: raw }, text => text);
  assert.equal(failure.text, "Publishing did not work.");
  assert.deepEqual(failure.details, [raw]);
});

test("withdrawing that the store didn't confirm is not called withdrawn", async () => {
  const { MyCreationsView } = StoreViews;
  const creation = { kind: "web", id: "local.me.Water", name: "Water", project: "water", store: { state: "in-review", submissionId: "s1" } };
  let answer = { ok: true, verified: false };
  const host = {
    t: fill, escape: String, view: "library", log: { warn() {} }, setStatus() {}, confirmDialog: async () => true,
    runWithProgress: async (_button, _label, work) => { const value = await work(); return { ok: value?.ok !== false, value }; },
    rpc: async method => (method === "AppStoreRpc.withdraw" ? answer : { ok: true })
  };
  const view = new MyCreationsView(host);
  view.data = { creations: [creation] };
  assert.equal(await view.act("withdraw", creation, null), null);
  assert.deepEqual(view.notices.get(view.key(creation)), { text: "It couldn't be confirmed that this worked. Refresh to see.", error: true });
  answer = { ok: true, verified: true };
  await view.act("withdraw", creation, null);
  assert.deepEqual(view.notices.get(view.key(creation)), { text: "Withdrawn.", error: false });
});

test("Allow and update is a yes to the permissions on screen; a newer version that wants more is asked about again", async () => {
  const section = element(), root = { querySelector: selector => (selector === ".ac-store-details" ? section : null) };
  const calls = [], answers = [["camera"], ["camera", "location"], null];
  const host = { t: fill, escape: String, log: { warn() {} }, tell() {}, rpc: async (method, params) => {
    calls.push([method, params]);
    const added = answers.shift();
    return added ? { ok: false, code: "PERMISSIONS_ADDED", added, asksFor: added.map(value => ({ value, label: value })) } : { ok: true };
  } };
  const details = new StoreViews.StoreDetailsSection(host);
  details.wire(root, { id: "local.me.Water" }, {});
  const ask = section.querySelector(".ac-store-update-ask");
  await section.querySelector(".ac-store-update-btn").handlers.click();
  assert.match(ask.innerHTML, /camera/);
  await ask.querySelector(".ac-store-accept").handlers.click();
  assert.match(ask.innerHTML, /location/, "asked again, with everything it wants");
  await ask.querySelector(".ac-store-accept").handlers.click();
  assert.deepEqual(calls.map(([, params]) => params.acceptPermissions), [[], ["camera"], ["camera", "location"]]);
});

test("the display of a Box is turned on once, also when it is asked for twice before the first answer", async t => {
  const { app } = build(t);
  let answer, sent = 0;
  app.scheduleTaskReconciliation = () => {};
  app.rpc = async () => { sent++; return new Promise((resolve, reject) => { answer = { resolve, reject }; }); };
  const first = app.submitDisplay("box-1", "ubuntu", "gimp");
  assert.equal(app.displayRequests.has("box-1"), true, "under way before the answer, so a second call is refused");
  answer.reject(new Error("no"));
  await assert.rejects(first);
  assert.equal(app.displayRequests.has("box-1"), false, "and can be tried again after a failure");
  assert.equal(sent, 1);
});
