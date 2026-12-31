// 2026-12-09 store proof (APP-refresh): the Assistant ran Habit Tracker's backend command
// (AppBackendRpc.runCommand) and the open window kept its old list until it was reopened.
// A state-changing backend command now moves the app's data version on, an open window waits on
// it (AppBackendRpc.waitForChanges), the SDK raises "data-changed" for changes made elsewhere, and
// the app shell reloads and redraws: every app on the shell, with no code of its own.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";

restoreGlobalsAfter(["window", "location", "matchMedia", "addEventListener", "document", "fetch"], after);

// A browser page, enough for the SDK: its app id, a visible document, and /rpc through fetch.
const rpcCalls = [];
let answer = async () => ({});
const listeners = {};
globalThis.window = globalThis;
globalThis.location = { href: "http://local-me-habittracker.app.localhost/", search: "", hostname: "local-me-habittracker.app.localhost" };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };
globalThis.document = {
  hidden: false,
  documentElement: { style: { setProperty() {} }, dataset: {} },
  addEventListener() {},
  querySelector: (sel) => (sel === 'meta[name="appmage-app-id"]' ? { content: "local.me.HabitTracker" } : null),
};
globalThis.fetch = async (url, init = {}) => {
  if (url !== "/rpc") return { ok: false, status: 404, json: async () => null };
  const { method, params, id } = JSON.parse(init.body);
  rpcCalls.push({ method, params });
  const result = await answer(method, params);
  return { ok: true, status: 200, json: async () => ({ type: "response", id, result }) };
};

// This file is a page: the SDK starts its page work (theme, lifecycle, data-version watching) when it
// loads, and keeps per-page state (app id, seen version, an open watch). Bun runs every test file in
// one process and keeps one copy of a module, so a file that loaded the SDK first, with no page
// (app-compliance), left this one a copy that never started and could still hold its watch. Load a
// copy of the SDK of this page's own, from its own folder, like a fresh page.
const SDK = new URL("../../../packages/app-sdk/src/client/", import.meta.url);
const PAGE = await mkdtemp(path.join(os.tmpdir(), "app-data-changes-sdk-"));
for (const name of ["app.js", "app-shell.js"]) await copyFile(fileURLToPath(new URL(name, SDK)), path.join(PAGE, name));
const APP_URL = pathToFileURL(path.join(PAGE, "app.js"));
if (globalThis.Bun) {
  const { mock } = await import("bun:test");
  const real = await import(fileURLToPath(APP_URL));
  mock.module("/app-sdk/app", () => real);
} else {
  register(`data:text/javascript,${encodeURIComponent(`
const APP = ${JSON.stringify(APP_URL.href)};
export async function resolve(specifier, context, next) {
  if (specifier === "/app-sdk/app") return { shortCircuit: true, url: APP };
  return next(specifier, context);
}`)}`);
}
const { appmage } = await import(APP_URL.href);
const shellSdk = await import(pathToFileURL(path.join(PAGE, "app-shell.js")).href);
const { AppDataChanges } = await import("../src/server/app-runtime/AppDataChanges.js");
const { default: AppBackendService } = await import("../src/server/services/AppBackendService.js");

// The SDK keeps its cookie fresh on an interval, as in a page. node --test runs this file in its own
// process: end it when done. Bun runs every file in one process and ends it itself; an exit here
// would stop the files after this one and report success.
after(async () => {
  await rm(PAGE, { recursive: true, force: true });
  if (!globalThis.Bun) setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref?.();
});

const until = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
};

test("data versions: a change wakes waiters; versions only grow, also across a restart", async () => {
  let clock = 1000;
  const changes = new AppDataChanges({ now: () => clock, maxWaitMs: 200 });
  assert.equal(await changes.wait("local.a.App"), 0, "no since: the current version at once");
  const waiting = changes.wait("local.a.App", 0);
  const v1 = changes.changed("local.a.App");
  assert.equal(await waiting, v1);
  assert.ok(v1 >= 1000);
  assert.equal(changes.changed("local.a.App"), v1 + 1, "two changes in the same millisecond stay ordered");
  assert.equal(await changes.wait("local.a.App", 0), v1 + 1, "already newer: answers at once");
  const started = Date.now();
  assert.equal(await changes.wait("local.a.App", v1 + 1, { timeoutMs: 60_000 }), v1 + 1, "nothing new: the current version after the bounded wait");
  assert.ok(Date.now() - started < 1000, "the wait is bounded by maxWaitMs, whatever is asked");
  assert.equal(changes.version("local.b.App"), 0, "per app");
  clock = 5000;
  const restarted = new AppDataChanges({ now: () => clock });
  assert.ok(restarted.changed("local.a.App") > v1 + 1, "after a session restart a change is newer than anything seen before");
});

test("a state-changing backend command moves the app's data version on; a read does not", async () => {
  const emitted = [];
  const service = new AppBackendService({ io: { emit: (event, data) => emitted.push([event, data]) }, getService: async () => null });
  const risks = { "add-habit": "local-write", "list-habits": "read", "clear-habits": "destructive" };
  service.host = { call: async (_app, command) => ({ result: { ok: true }, timing: { ms: 1 }, risk: risks[command] }) };
  const read = await service.runCommand({ appId: "local.me.HabitTracker", command: "list-habits", input: {} });
  assert.equal(read.dataVersion, 0);
  const waiting = service.waitForChanges({ appId: "local.me.HabitTracker", since: 0 });
  const wrote = await service.runCommand({ appId: "local.me.HabitTracker", command: "add-habit", input: { name: "Read" } });
  assert.ok(wrote.dataVersion > 0, "the write reports the new version (its own window skips it)");
  assert.equal(await waiting, wrote.dataVersion, "an open window waiting on it wakes");
  assert.deepEqual(emitted.at(-1), ["app-data-changed", { appId: "local.me.HabitTracker", version: wrote.dataVersion, command: "add-habit" }]);
  const cleared = await service.runCommand({ appId: "local.me.HabitTracker", command: "clear-habits", input: {} });
  assert.ok(cleared.dataVersion > wrote.dataVersion);
  assert.equal(emitted.length, 2, "the read emitted nothing");
});

test("the SDK raises data-changed for changes made elsewhere, not for the window's own command", async () => {
  let version = 0;
  const wakers = [];
  answer = async (method, params) => {
    if (method === "AppBackendRpc.waitForChanges") {
      assert.equal(params.appId, "local.me.HabitTracker");
      if (params.since === undefined || version > params.since) return { ok: true, version };
      return new Promise((resolve) => wakers.push(() => resolve({ ok: true, version })));
    }
    if (method === "AppBackendRpc.runCommand") { version += 1; for (const w of wakers.splice(0)) w(); return { ok: true, result: { saved: true }, dataVersion: version }; }
    return {};
  };
  const seen = [];
  const off = appmage.on("data-changed", (event) => seen.push(event.version));
  await until(() => rpcCalls.filter((c) => c.method === "AppBackendRpc.waitForChanges").length >= 2);

  // The Assistant's command (another caller): the waiting window hears of it.
  version += 1;
  for (const w of wakers.splice(0)) w();
  await until(() => seen.length === 1);
  assert.deepEqual(seen, [1]);

  // The window's own command: it redraws itself, so no event.
  await appmage.backend.call("add-habit", { name: "Walk" });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [1]);
  off();
  version += 1;
  for (const w of wakers.splice(0)) w();
});

test("the app shell reloads and redraws when its data changed elsewhere", async () => {
  class Habits extends shellSdk.AppShell {
    loads = 0;
    async load() { this.loads += 1; }
  }
  const shell = new Habits();
  shell.registerCapabilities();
  let version = 10;
  const wakers = [];
  answer = async (method, params) => {
    if (method === "AppBackendRpc.waitForChanges") {
      if (params.since === undefined || version > params.since) return { ok: true, version };
      return new Promise((resolve) => wakers.push(() => resolve({ ok: true, version })));
    }
    return {};
  };
  const before = rpcCalls.length;
  // Once the window waits from the current version, a change elsewhere reloads it once.
  await until(() => rpcCalls.slice(before).some((c) => c.method === "AppBackendRpc.waitForChanges" && c.params.since === version) && wakers.length);
  await new Promise((r) => setTimeout(r, 20));
  const base = shell.loads;
  version += 1;
  for (const w of wakers.splice(0)) w();
  await until(() => shell.loads === base + 1);
  shell.disconnectedCallback();
  version += 1;
  for (const w of wakers.splice(0)) w();
});

test("the app shell tells the session about unsaved work, once per change, and takes it back", async () => {
  class Notes extends shellSdk.AppShell {
    items = [];
    unsavedWork() { return this.items; }
  }
  const shell = new Notes();
  let failing = false;
  answer = async (method) => { if (failing && method === "SessionEndRpc.appUnsaved") return { ok: false, code: "DOWN", error: "down" }; return {}; };
  const told = () => rpcCalls.filter((c) => c.method === "SessionEndRpc.appUnsaved").map((c) => c.params);
  shell.unsavedWorkChanged();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(told().length, 0, "nothing unsaved: nothing said");
  shell.items = [{ id: "1", title: "Shopping" }, { id: "2", title: "Trip" }];
  shell.unsavedWorkChanged(); shell.unsavedWorkChanged();
  await until(() => told().length === 1);
  assert.equal(told()[0].appId, "local.me.HabitTracker");
  assert.equal(told()[0].label, "Shopping, Trip");
  shell.items = [];
  shell.unsavedWorkChanged();
  await until(() => told().length === 2);
  assert.equal(told()[1].label, undefined);
  assert.equal(told()[1].windowId, told()[0].windowId);
  // A session that does not answer never stops the window; the next change is still told.
  failing = true;
  shell.items = [{ id: "1", title: "Again" }]; shell.unsavedWorkChanged();
  await until(() => told().length === 3);
  failing = false;
  shell.disconnectedCallback();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(told().slice(3).every((p) => p.label === undefined), "a window that is gone is not named");
});
