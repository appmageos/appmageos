// Spec: settings-app.md, "Saving settings and concurrent writers", point 6: an action that asked for the unlock goes on in its own
// opening of the page, and the open page shows its result, whatever happened to the page meanwhile. The real frame and the real pages
// that ask for an administrator; only the server and the elements are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer } from "./helpers/panel-harness.js";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";

ownGlobals({ window: {}, FormData: class { get() { return null; } } });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done, what) => { for (let i = 0; i < 300; i += 1) { if (await done()) return; await tick(5); } assert.fail(`never happened: ${what}`); };

/** Each page: its file, the button and what it is about, the request that changes something, and how the list looks before and after. */
const PAGES = {
  users: { file: "UsersPanel.js", button: ".btn-user-privilege", data: { user: "dee" }, change: "SystemRpc.updateUserPrivileges",
    lists: (done) => ({ "SystemRpc.listUsersWithDetails": users(done) }), before: /Make administrator/u, after: /data-user="dee"[^>]*>Make standard user/u },
  printers: { file: "PrintersPanel.js", button: "[data-remove-printer]", data: { removePrinter: "Office" }, change: "SystemRpc.removePrinter",
    lists: (done) => ({ "SystemRpc.getPrinters": done ? [] : [{ name: "Office", state: "idle" }], "SystemRpc.discoverPrinters": [], "OSElevationRpc.getStatus": { canAttemptElevation: true } }),
    before: /data-remove-printer="Office"/u, gone: true },
  subsystems: { file: "SubsystemsPanel.js", button: "[data-subsystem-toggle]", data: { subsystemToggle: "waydroid" }, event: "change", target: { checked: true }, change: "SubsystemRpc.setEnabled",
    lists: (done) => ({ "SubsystemRpc.list": subsystems(done), "TaskRunnerRpc.listTasks": [] }),
    before: /data-subsystem-toggle="waydroid"(?![^>]*checked)/u, after: /data-subsystem-toggle="waydroid"[^>]*checked/u },
  "storage-analyzer": { file: "StorageAnalyzerPanel.js", part: "#storage-caches-body", button: ".btn-erase-kept", data: { target: "kept-1" }, change: "DiskRpc.eraseKeptAccount",
    lists: (done) => ({ "DiskRpc.getCaches": { uid: 1000, own: { totalBytes: 0, items: [] }, accounts: [] }, "DiskRpc.listKeptAccounts": { canErase: true, accounts: done ? [] : [{ target: "kept-1", username: "old", createdAt: 1, bytes: 5 }] } }),
    before: /data-target="kept-1"/u, gone: true },
};
const users = (done) => [{ username: "ana", uid: 1000, isAdmin: true, realName: "Ana" }, { username: "dee", uid: 1001, isAdmin: done, realName: "Dee" }];
const subsystems = (done) => [{ id: "waydroid", name: "Android", installed: true, enabled: done, active: done, status: "installed" }];

async function open(id) {
  const page = PAGES[id], state = { done: false, changes: 0, asks: [], hold: null, statuses: [] };
  const root = { content: null, querySelector: (selector) => (selector === ".settings-content" ? root.content : null), querySelectorAll: () => [] };
  const element = () => Object.assign(fakeContainer(), { cloneNode: element, replaceWith(next) { this.isConnected = false; if (root.content === this) root.content = next; } });
  root.content = element();
  const call = async (method) => {
    if (method === page.change) { state.changes += 1; await state.hold; state.done = true; return { data: "erased", success: true }; }
    if (method === "OSConfigurationRpc.getSettings") return {};
    const lists = page.lists(state.done);
    return structuredClone(method in lists ? lists[method] : {});
  };
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, {
    appClient: { rpcClient: { call } }, config: {}, activeTab: id, settings: {}, elevationToken: null, _settingsRevisions: new Map(), _settingsLoadId: 0,
    panelsMetadata: [{ id, fileName: page.file, label: id }, { id: "next", fileName: "../../../../tests/helpers/plain-page.js" }],
    log: { warn() {}, info() {}, error() {} }, t: (key, p) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => p?.[name]), element: root, drawSidebar() {}, refreshAvailability: async () => {},
    showStatus: (text) => state.statuses.push(text), confirmDialog: async () => true, destructiveDialog: async () => true, alertDialog: async () => {}, pageSize: () => 1,
    requestElevationForApp: () => new Promise((resolve) => { state.asks.push(resolve); }),
  });
  const go = (tab) => { shell.activeTab = tab; return shell.loadTabSettings(root); };
  await go(id);
  assert.equal(shell.panelLoadState.phase, "ready", `${id} opens`);
  // The list as it is on the page: Storage renews that part of itself alone, the others draw the whole page.
  const seen = () => (page.part && root.content.querySelector(page.part).innerHTML) || root.content.innerHTML;
  assert.match(seen(), page.before, `${id} shows the state before`);
  const press = () => {
    const el = root.content.querySelector(page.button), event = page.event || "click", target = Object.assign(el, page.target);
    Object.assign(el.dataset, page.data);
    return el.fire(event, { currentTarget: target });
  };
  const holdChange = () => { let release; state.hold = new Promise((resolve) => { release = () => { state.hold = null; resolve(); }; }); return release; };
  const approve = () => state.asks.shift()("ADMIN");
  const shows = () => (page.gone ? !page.before.test(seen()) : page.after.test(seen()));
  return { shell, root, state, go, press, approve, holdChange, seen, shows };
}

// What happens to the page while its action is under way. Each order ends with the page open; `opened` is how often it was opened.
const ORDERS = {
  "unlock, change": { opened: 1, run: async ({ approve }) => { approve(); } },
  "unlock, leave, reopen, change stored late": { opened: 3, run: async ({ approve, go, state }, id, release) => {
    approve(); await until(() => state.changes === 1, "the change is sent"); await go("next"); await go(id); release();
  } },
  "leave, unlock, reopen": { opened: 3, run: async ({ approve, go }, id) => { await go("next"); approve(); await go(id); } },
  "leave, reopen, unlock": { opened: 3, run: async ({ approve, go }, id) => { await go("next"); await go(id); approve(); } },
  "unlock, lock again, change stored late": { opened: 2, run: async ({ approve, shell, state }, _id, release) => {
    approve(); await until(() => state.changes === 1, "the change is sent"); await shell.toggleAdmin(); release();
  } },
  "unlock in the title bar while the action waits for its own": { opened: 2, run: async ({ approve, shell, state }) => {
    const bar = shell.toggleAdmin(); await until(() => state.asks.length === 2, "both ask"); approve(); approve(); await bar;
  } },
};
for (const id of Object.keys(PAGES)) for (const [order, { opened, run }] of Object.entries(ORDERS)) test(`${id}: ${order}: the page shows the change`, async () => {
  const o = await open(id), release = /late/u.test(order) ? o.holdChange() : () => {};
  const work = o.press();
  await until(() => o.state.asks.length === 1, "it asks for an administrator");
  await run(o, id, release);
  await work;
  await until(o.shows, "the page shows the change");
  await tick(60);
  assert.ok(o.shows(), "and goes on showing it");
  assert.equal(o.state.changes, 1);
  assert.equal(o.shell._settingsLoadId, opened);
  assert.equal(o.shell.activeTab, id);
  assert.equal(o.root.content.inert, false);
});

test("a page left for another one: its action is finished and the open page stays as it is", async () => {
  const o = await open("printers"), work = o.press();
  await until(() => o.state.asks.length === 1, "it asks");
  await o.go("next");
  const page = o.shell.activePanelInstance, before = o.root.content.innerHTML;
  o.approve();
  await work;
  await tick(60);
  assert.equal(o.state.done, true);
  assert.equal(o.shell.activePanelInstance, page);
  assert.equal(o.root.content.innerHTML, before);
  assert.equal(o.shell._settingsLoadId, 2);
});

test("a page that shows its lock opens when Settings is unlocked, and again when it is locked", async () => {
  const o = await open("printers"), phase = () => o.shell.panelLoadState.phase;
  o.shell.panelsMetadata[0].adminOnly = true;
  await o.go("printers");
  assert.equal(phase(), "locked");
  const unlocking = o.shell.ensureElevated();
  o.approve();
  await unlocking;
  await until(() => phase() === "ready", "it opens");
  await o.shell.toggleAdmin();
  assert.equal(phase(), "locked");
});

test("an unlock that is refused changes nothing", async () => {
  const o = await open("printers"), work = o.press();
  await until(() => o.state.asks.length === 1, "it asks");
  o.state.asks.shift()(null);
  await work;
  await tick(60);
  assert.deepEqual([o.state.changes, o.shell._settingsLoadId, o.shows()], [0, 1, false]);
});
