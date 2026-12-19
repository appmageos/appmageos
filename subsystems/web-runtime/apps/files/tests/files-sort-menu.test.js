import test from "node:test";
import assert from "node:assert/strict";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";

// The Sort Options menu is this app's own transient surface and its outcome is the closed result of that handle (the same
// pattern as the tab context menu in the shell base). Real OsFileManagerApp.showSortMenu and its sort helpers on a small stand-in.
globalThis.window ??= {};
globalThis.location = { search: "?windowInstanceId=files-window-1" };

function harness({ sortBy = "name", sortOrder = "asc", open, executor } = {}) {
  const runs = [], opened = [];
  let release;
  const closed = new Promise(resolve => { release = resolve; });
  const app = Object.create(OsFileManagerApp.prototype);
  Object.assign(app, {
    destroyed: false, activeTabId: "tab-1", t: text => text, config: { appId: "org.appmage.Files" }, log: { warn() {} },
    btnSort: { getBoundingClientRect: () => ({ left: 120, bottom: 44 }) },
    browser: { sortBy, sortOrder },
    transients: { open: open || (async options => { opened.push(options); return { requestId: "r1", generation: 4, closed }; }) },
    // the real run() wraps execute(): a refusal becomes a logged null, never an unhandled rejection
    execute(id, input) { runs.push([id, input]); return executor ? executor(id, input) : Promise.resolve({ ok: true }); }
  });
  return { app, runs, opened, release };
}
const event = { preventDefault() {}, stopPropagation() {} };

test("the sort menu opens as this app's own interactive context_menu transient and keeps its items", async () => {
  const h = harness();
  const pending = h.app.showSortMenu(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.opened.length, 1);
  const options = h.opened[0];
  assert.equal(options.component, "context_menu");
  assert.equal(options.lane, "interactive");
  assert.deepEqual(options.source, { appId: "org.appmage.Files", windowInstanceId: "files-window-1", coordinateSpace: "window" });
  assert.deepEqual(options.anchor, { x: 120, y: 44, width: 0, height: 0 });
  assert.equal(options.props.type, "sort");
  assert.deepEqual(options.props.items.map(item => item.action ?? item.type), ["sort_name", "sort_size", "sort_type", "sort_date", "separator", "sort_reverse"]);
  assert.ok(options.props.items.every(item => !("_fn" in item)), "no function crosses the bridge");
  h.release({ reason: "dismissed" });
  await pending;
});

test("an action result of this menu runs the existing files.sort.set executor once; Reverse Order flips", async () => {
  const h = harness();
  const pending = h.app.showSortMenu(event);
  await new Promise(resolve => setImmediate(resolve));
  h.release({ reason: "action", action: "sort_size" });
  await pending;
  assert.deepEqual(h.runs, [["files.sort.set", { by: "size", order: "asc" }]]);
  const reverse = harness({ sortBy: "date", sortOrder: "asc" });
  const second = reverse.app.showSortMenu(event);
  await new Promise(resolve => setImmediate(resolve));
  reverse.release({ reason: "action", action: "sort_reverse" });
  await second;
  assert.deepEqual(reverse.runs, [["files.sort.set", { by: "date", order: "desc" }]]);
});

test("a dismissed or replaced menu, another tab, a destroyed app, another window or an unknown action run nothing", async () => {
  for (const [label, prepare, result] of [
    ["dismissed", () => {}, { reason: "dismissed" }],
    ["replaced", () => {}, { reason: "replaced" }],
    ["unknown action", () => {}, { reason: "action", action: "sort_nonsense" }],
    ["another tab", app => { app.activeTabId = "tab-2"; }, { reason: "action", action: "sort_size" }],
    ["destroyed", app => { app.destroyed = true; }, { reason: "action", action: "sort_size" }],
    ["another window", () => { globalThis.location = { search: "?windowInstanceId=files-window-2" }; }, { reason: "action", action: "sort_size" }]
  ]) {
    globalThis.location = { search: "?windowInstanceId=files-window-1" };
    const h = harness();
    const pending = h.app.showSortMenu(event);
    await new Promise(resolve => setImmediate(resolve));
    prepare(h.app);
    h.release(result);
    await pending;
    assert.deepEqual(h.runs, [], label);
  }
  globalThis.location = { search: "?windowInstanceId=files-window-1" };
});

test("a menu that cannot be opened runs nothing and does not throw", async () => {
  const h = harness({ open: async () => { throw Object.assign(new Error("no host"), { code: "TRANSIENT_HOST_UNAVAILABLE" }); } });
  await h.app.showSortMenu(event);
  assert.deepEqual(h.runs, []);
});

test("showSortMenu settles with the sort executor, and a refused sort neither rejects nor changes state", async () => {
  // settles only after the executor does
  let finish;
  const slow = harness({ executor: () => new Promise(resolve => { finish = resolve; }) });
  let settled = false;
  const pending = slow.app.showSortMenu(event).then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  slow.release({ reason: "action", action: "sort_type" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "not settled right after dispatch");
  finish({ ok: true, sort: "type" });
  assert.deepEqual(await pending, { ok: true, sort: "type" });
  // a rejecting executor is handled by run(): resolves null, records the error, state is untouched
  const refused = harness({ executor: () => Promise.reject(Object.assign(new Error("refused"), { code: "CONTROL_NOT_ACTIONABLE" })) });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const promise = refused.app.showSortMenu(event);
    await new Promise(resolve => setImmediate(resolve));
    refused.release({ reason: "action", action: "sort_size" });
    assert.equal(await promise, null, "no false success");
    await new Promise(resolve => setImmediate(resolve));
  } finally { process.off("unhandledRejection", onUnhandled); }
  assert.deepEqual(unhandled, []);
  assert.equal(refused.app.lastCommandError?.code, "CONTROL_NOT_ACTIONABLE");
  assert.deepEqual([refused.app.browser.sortBy, refused.app.browser.sortOrder], ["name", "asc"], "the sort state is untouched");
});
