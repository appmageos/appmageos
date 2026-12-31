// What App Center knows is shown where the person looks: results in the open dialog, installed apps before the update check
// is over, and how many apps match when not all are listed. docs/usage.md.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";
import { StoreDetailsSection } from "../src/client/StoreViews.js";

const fill = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
const later = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setTimeout(resolve, 5));

/** A window with a grid and a status line; `dialog.open` puts an App Center dialog over them. */
function build(t) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const grid = { innerHTML: "", setAttribute() {}, removeAttribute() {}, querySelector: () => null, querySelectorAll: () => [] };
  const line = () => ({ textContent: "", tones: {}, setAttribute() {}, classList: { toggle(name, on) { this.owner.tones[name] = Boolean(on); } } });
  const make = () => { const el = line(); el.classList.owner = el; return el; };
  const status = make(), dialog = { open: false, line: null };
  const panel = { querySelector: selector => (selector === ".ac-modal-status" ? dialog.line : null), insertBefore: el => { dialog.line = el; } };
  app.el = () => make();
  app.workspaceHost = { querySelectorAll: () => [], querySelector: selector => (selector === ".ac-grid" ? grid : selector === ".ac-status" ? status : selector === ".ac-modal-backdrop" && dialog.open ? { querySelector: () => panel } : null) };
  app.t = fill;
  app.titlebar = { sync() {}, destroy() {} };
  app.wireCatalogDetails = app.wireCatalogActions = app.wireFeaturedCarousel = () => {};
  Object.assign(app, { state: { providers: [], appTypes: [] } });
  return { app, grid, status, dialog };
}

test("the outcome of an action is said in the open dialog, not behind it", async t => {
  const { app, status, dialog } = build(t);
  dialog.open = true;
  app.applicationContract = { destroy() {}, execute: async () => { throw Object.assign(new Error("Not possible now"), { code: "CONTROL_NOT_ACTIONABLE" }); } };
  await app.runCommandNow("appcenter.app.change", {});
  assert.ok(dialog.line.textContent);
  assert.equal(dialog.line.tones.error, true);
  assert.equal(status.textContent, "");
  dialog.open = false;
  app.tell("Applied successfully.");
  assert.equal(status.textContent, "Applied successfully.");
});

test("a review's result is said in the store details", async t => {
  const said = [], handlers = {};
  const form = { text: { value: "" }, addEventListener: (type, run) => { handlers[type] = run; } };
  const section = { querySelector: selector => (selector === ".ac-store-review-form" ? form : null), querySelectorAll: () => [] };
  const saved = globalThis.FormData;
  globalThis.FormData = class { get() { return "5"; } };
  t.after(() => { globalThis.FormData = saved; });
  new StoreDetailsSection({ t: fill, escape: String, rpc: async () => ({ ok: true }), tell: text => said.push(text), setStatus: () => said.push("behind") }).wire({ querySelector: () => section }, { id: "a.b.c" });
  await handlers.submit({ preventDefault() {}, currentTarget: form });
  assert.deepEqual(said, ["Review posted."]);
});

const paint = { id: "org.example.Paint", provider: "flatpak", name: "Paint", installed: true };
const notes = { id: "org.example.Notes", provider: "flatpak", name: "Notes", installed: true };

test("Library shows what is installed while the sources are still asked for updates", async t => {
  const { app, grid } = build(t);
  app.view = "manage";
  let updates = later();
  app.rpc = method => (method === "AppCenterRpc.listUpdates" ? updates.promise : Promise.resolve([paint, notes]));
  await Promise.race([app.loadApps(), turn()]);
  assert.match(grid.innerHTML, /Paint/);
  assert.match(grid.innerHTML, /Checking for updates…/);
  assert.doesNotMatch(grid.innerHTML, /up to date/);
  assert.equal(app.busy, false, "another view or filter does not wait for the check");
  updates.resolve({ apps: [{ ...paint, updateAvailable: true }], unchecked: [] });
  await turn();
  assert.doesNotMatch(grid.innerHTML, /Checking for updates/);
  assert.deepEqual([app.apps.updates.map(a => a.name), app.apps.installed.map(a => a.name)], [["Paint"], ["Notes"]]);

  updates = later();
  await app.loadApps();
  assert.deepEqual(app.apps.updates.map(a => a.name), ["Paint"], "a known update stays while it is looked up again");
  updates.reject(new Error("socket hang up"));
  await turn();
  assert.match(grid.innerHTML, /Updates could not be checked for: All sources\./);
  assert.match(grid.innerHTML, /Notes/);
  assert.doesNotMatch(grid.innerHTML, /socket hang up|up to date/);
});

test("an update check that ends after the person has gone elsewhere changes nothing", async t => {
  const { app, grid } = build(t);
  app.view = "manage";
  const updates = later();
  app.rpc = method => (method === "AppCenterRpc.listUpdates" ? updates.promise : Promise.resolve([paint]));
  await Promise.race([app.loadApps(), turn()]);
  app.view = "discover"; app.apps = []; grid.innerHTML = "discover";
  updates.resolve({ apps: [], unchecked: [] });
  await turn();
  assert.equal(grid.innerHTML, "discover");
  assert.deepEqual(app.apps, []);
});

test("Discover says how many match when it does not list them all", async t => {
  const { app, grid } = build(t);
  app.view = "discover";
  let asked;
  app.rpc = async (_method, params) => { asked = params; return { apps: [paint], total: 731, providerErrors: [] }; };
  await app.loadApps();
  assert.equal(asked.limit, 500);
  assert.match(grid.innerHTML, /Showing 1 of 731\./);
  app.rpc = async () => ({ apps: [paint], total: 1, providerErrors: [] });
  await app.loadApps();
  assert.doesNotMatch(grid.innerHTML, /Showing/);
});

test("Update all starts every update it may, and says what is left", async t => {
  const { app, grid, status } = build(t);
  app.view = "manage";
  app.state = { providers: [{ id: "flatpak" }, { id: "oci" }, { id: "arch", transactionPlan: true }, { id: "system-apps", scope: "system" }], appTypes: [] };
  const update = (id, provider = "flatpak") => ({ id, provider, name: id, installed: true, updateAvailable: true });
  const updates = [update("a"), update("b", "oci"), update("broken"), update("tree", "arch"), update("locked", "system-apps")];
  const asked = [];
  app.rpc = async (method, params) => {
    if (method === "AppCenterRpc.listUpdates") return { apps: updates, unchecked: [] };
    if (method === "AppCenterRpc.listInstalled") return updates;
    assert.equal(method, "AppCenterRpc.update");
    asked.push(params.appId);
    if (params.appId === "broken") throw new Error("exit code 1");
    return { taskId: `task-${params.appId}` };
  };
  await app.loadApps();
  await turn();
  assert.match(grid.innerHTML, /ac-update-all/);
  Object.defineProperty(app.model, "ready", { get: () => true });
  app.withLiveSpaceConfirm = run => run(false);
  app.trackSubmittedTask = () => {};
  app.ensureElevated = async () => { throw new Error("cancelled"); };
  app.runCommand = (id, input) => { assert.equal(id, "appcenter.updates.install"); return app.model.updateAll(input); };
  const result = await app.humanUpdateAll();
  assert.deepEqual(asked, ["a", "b", "broken"]);
  assert.deepEqual([result.started.map(x => x.taskId), result.review.map(x => x.id), result.locked.map(x => x.id), result.failed.map(x => x.id)], [["task-a", "task-b"], ["tree"], ["locked"], ["broken"]]);
  assert.equal(status.textContent, "Apps being updated: 2. Need your review: 1. Update them one by one. Need administrator mode: 1. Could not be started: 1. Try them one by one.");
  await assert.rejects(app.model.updateAll({}), { code: "CONTROL_NOT_ACTIONABLE" });

  app.manageQuery = "a";
  app.renderApps();
  assert.doesNotMatch(grid.innerHTML, /ac-update-all/, "a search hides apps that Update all would change");
});
