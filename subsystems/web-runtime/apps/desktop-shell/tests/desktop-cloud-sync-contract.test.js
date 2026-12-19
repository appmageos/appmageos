import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { CloudSyncOverlay } from "../src/client/components/overlays/CloudSyncOverlay.js";

const target = { requestId: "owned", generation: 1 };
const emptyInventory = () => ({ drives: [], policies: [], homeSyncProfiles: [], accounts: [], backups: [], tasks: [] });
const fields = { "StorageRpc.listDrives": "drives", "StorageRpc.listSyncPolicies": "policies", "StorageRpc.listHomeSync": "homeSyncProfiles", "StorageRpc.listAccounts": "accounts", "StorageRpc.listBackups": "backups", "TaskRunnerRpc.listTasks": "tasks" };
function element() {
  return { isConnected: true, dataset: {}, disabled: false, children: [], listeners: new Map(),
    append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); },
    replaceChildren() { this.children = []; }, contains(item) { return this === item || this.children.some(child => child.contains(item)); },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener(name, callback) { this.listeners.set(name, callback); }, removeEventListener(name) { this.listeners.delete(name); }, style: {} };
}
async function fixture() {
  const inventory = emptyInventory();
  const owner = new CloudSyncOverlay({ appClient: { events: { local: { on() {}, off() {} } } }, readTransientTarget: () => target, applicationContract: new ApplicationContract() });
  owner.t = key => key; owner.el = () => element(); owner.element = element(); owner.active = true;
  owner.rpc = async method => inventory[fields[method]];
  await owner.initialize();
  return { owner, inventory, contract: owner.applicationContract, close() { owner.destroy(); owner.applicationContract.destroy(); } };
}

test("production initialization owns an independent scope and registers its fields once", async () => {
  const f = await fixture();
  try {
    assert.notEqual(f.owner.config.applicationContract, f.contract);
    assert.equal(f.contract.describe().commands.length, 4);
    assert.equal(f.contract.read("desktop.cloud-sync.state").value.readiness, "error", "Cold state must serialize before any inventory has loaded");
    await f.owner.initialize();
    assert.equal(f.owner.applicationContract, f.contract);
    assert.equal(f.contract.describe().commands.length, 4);
    await f.owner.refreshData({ strict: true });
    const state = f.contract.read("desktop.cloud-sync.state").value;
    assert.equal(state.readiness, "ready"); assert.equal(state.status, "up-to-date");
    assert.equal(state.view, "activity"); assert.deepEqual(state.target, target);
  } finally { f.close(); }
});

test("inventory errors and malformed lists never become empty success and recover with a canonical refresh", async () => {
  const f = await fixture();
  try {
    await f.owner.refreshData({ strict: true });
    f.owner.rpc = async () => { throw new Error("backend unavailable"); };
    await assert.rejects(f.owner.refreshData({ strict: true }), /backend unavailable/);
    assert.equal(f.contract.read("desktop.cloud-sync.state").value.status, "unknown");
    assert.equal(f.owner.dataReady, false);
    assert.equal(await f.owner.refreshData(), false);
    f.owner.rpc = async method => method === "StorageRpc.listDrives" ? { success: false } : [];
    await assert.rejects(f.owner.refreshData({ strict: true }), { code: "STATE_UNAVAILABLE" });
    f.owner.rpc = async method => f.inventory[fields[method]];
    await f.owner.refreshData({ strict: true });
    assert.equal(f.owner.dataReady, true); assert.equal(f.owner.loadError, null);
  } finally { f.close(); }
});

test("superseded and detached refreshes cannot publish late inventory", async () => {
  const f = await fixture();
  let resolve;
  try {
    f.owner.rpc = async () => new Promise(done => { (resolve ||= []).push(done); });
    const old = f.owner.refreshData({ strict: true });
    f.owner.rpc = async method => method === "StorageRpc.listDrives" ? [{ driveId: "new", enabled: false }] : [];
    await f.owner.refreshData({ strict: true });
    resolve.forEach(done => done([{ driveId: "old" }]));
    await assert.rejects(old, { code: "STALE_TARGET" });
    assert.equal(f.owner.drives[0].driveId, "new"); assert.equal(f.owner.dataReady, true);
    resolve = null;
    f.owner.rpc = async () => new Promise(done => { (resolve ||= []).push(done); });
    const late = f.owner.refreshData({ strict: true });
    f.owner.deactivate(); resolve.forEach(done => done([]));
    await assert.rejects(late, { code: "STALE_TARGET" });
    assert.equal(f.owner.drives[0].driveId, "new"); assert.equal(f.owner.dataReady, false);
  } finally { f.close(); }
});

test("pause/resume verifies each kind by canonical ID and preserves normal permission errors", async () => {
  const f = await fixture();
  try {
    for (const [kind, field, idKey, rpc] of [["drive", "drives", "driveId", "StorageRpc.setDriveEnabled"], ["policy", "policies", "policyId", "StorageRpc.setSyncPolicyEnabled"], ["home-sync", "homeSyncProfiles", "homeSyncId", "StorageRpc.setHomeSyncEnabled"]]) {
      f.inventory[field] = [{ [idKey]: "owned", enabled: true }];
      f.owner.rpc = async (method, input) => {
        if (method === rpc) { assert.equal(input[idKey], "owned"); f.inventory[field][0].enabled = input.enabled; return { success: true }; }
        return f.inventory[fields[method]];
      };
      await f.owner.refreshData({ strict: true });
      const result = await f.contract.execute("desktop.cloud-sync.enabled.set", { target, kind, id: "owned", expectedEnabled: true, enabled: false });
      assert.equal(result.verification.passed, true); assert.equal(f.inventory[field][0].enabled, false);
    }
    f.owner.rpc = async (method) => { if (method === "StorageRpc.setDriveEnabled") throw new Error("permission denied"); return f.inventory[fields[method]]; };
    await assert.rejects(f.contract.execute("desktop.cloud-sync.enabled.set", { target, kind: "drive", id: "owned", expectedEnabled: false, enabled: true }), /permission denied/);
  } finally { f.close(); }
});

test("missing, duplicated, changed, replaced and unverified records fail instead of retargeting", async () => {
  const f = await fixture(); let mutations = 0;
  const input = { target, kind: "drive", id: "owned", expectedEnabled: true, enabled: false };
  try {
    f.owner.rpc = async method => { if (method === "StorageRpc.setDriveEnabled") { mutations++; return { success: true }; } return f.inventory[fields[method]]; };
    await f.owner.refreshData({ strict: true });
    await assert.rejects(f.contract.execute("desktop.cloud-sync.enabled.set", input), { code: "TARGET_NOT_FOUND" });
    f.inventory.drives = [{ driveId: "owned" }, { driveId: "owned" }];
    await assert.rejects(f.contract.execute("desktop.cloud-sync.enabled.set", input), { code: "AMBIGUOUS_TARGET" });
    f.inventory.drives = [{ driveId: "owned", enabled: false }];
    await assert.rejects(f.contract.execute("desktop.cloud-sync.enabled.set", input), { code: "STALE_TARGET" });
    assert.equal(mutations, 0);
    f.inventory.drives[0].enabled = true;
    await assert.rejects(f.contract.execute("desktop.cloud-sync.enabled.set", input), { code: "VERIFICATION_FAILED" });
    assert.equal(mutations, 1);
    f.owner.config.readTransientTarget = () => ({ ...target, generation: 2 });
    await assert.rejects(f.contract.execute("desktop.cloud-sync.view.select", { target, view: "accounts" }), { code: "STALE_TARGET" });
  } finally { f.close(); }
});

test("actual human tabs and pause buttons use the shared executor without rerender binding growth", async () => {
  const f = await fixture();
  try {
    f.inventory.drives = [{ driveId: "owned", enabled: true, label: '<img src=x onerror="bad">' }];
    f.owner.rpc = async (method, input) => {
      if (method === "StorageRpc.setDriveEnabled") { f.inventory.drives[0].enabled = input.enabled; return { success: true }; }
      return f.inventory[fields[method]];
    };
    await f.owner.refreshData({ strict: true });
    for (let i = 0; i < 100; i++) f.owner.renderContent();
    assert.equal(f.owner._commandBindings.size, 5);
    const tabs = f.owner.element.children[1];
    const volumes = tabs.children.find(item => item.dataset.cloudSyncView === "volumes");
    volumes.listeners.get("click")({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.owner.activeTab, "volumes"); assert.equal(volumes.listeners.has("click"), false);
    assert.equal(f.owner._commandBindings.size, 6);
    const card = f.owner.element.children[2].children[0];
    assert.ok(card.innerHTML.includes("&lt;img")); assert.equal(card.innerHTML.includes("<img"), false);
    card.children[0].listeners.get("click")({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.owner.drives[0].enabled, false); assert.equal(f.owner._commandBindings.size, 6);
  } finally { f.close(); }
});

test("application links use registry identity, native incarnation readback and exact popup dismissal", async () => {
  const f = await fixture();
  try {
    let closed = 0;
    f.owner.config.requestClose = async value => { assert.equal(value.requestId, target.requestId); assert.equal(value.generation, target.generation); closed++; };
    for (const [destination, appId] of [["files", "org.appmage.Files"], ["storage", "org.appmage.Settings"], ["sync", "org.appmage.Settings"]]) {
      f.owner.rpc = async (method, input) => {
        if (method === "DesktopAppRegistryRpc.launchApp") {
          assert.equal(input.id, appId);
          if (destination === "files") assert.equal(input.filePath, "~/Documents");
          return { success: true, windowInstanceId: "owned-window" };
        }
        if (method === "DesktopWindowRpc.listWindows") return [{ appId, windowInstanceId: "owned-window", id: "native-id", nativeIncarnation: "native-generation" }];
        throw new Error(`Unexpected RPC ${method}`);
      };
      const result = await f.contract.execute("desktop.cloud-sync.application.open", { target, destination });
      assert.equal(result.verification.passed, true);
      assert.equal(result.verification.evidence.scope, "exact-native-window-not-app-readiness");
    }
    assert.equal(closed, 3);
  } finally { f.close(); }
});

test("actual application button shares execution and shows launch failure without global dismissal", async () => {
  const f = await fixture();
  try {
    await f.owner.refreshData({ strict: true });
    let closed = 0;
    f.owner.config.requestClose = async () => { closed++; };
    f.owner.rpc = async method => {
      if (method === "DesktopAppRegistryRpc.launchApp") throw Object.assign(new Error("owned fixture launch denied"), { code: "PERMISSION_DENIED" });
      return f.inventory[fields[method]];
    };
    f.owner.renderContent();
    const footer = f.owner.element.children.find(node => node.children.length === 2 && node.children.every(child => child.dataset.command === "desktop.cloud-sync.application.open"));
    assert.ok(footer, "mounted footer buttons bind the real command");
    footer.children[0].listeners.get("click")({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.owner.applicationLaunchError.code, "PERMISSION_DENIED");
    assert.equal(f.contract.read("desktop.cloud-sync.state").value.launchError, "PERMISSION_DENIED");
    assert.equal(closed, 0);
    assert.equal(f.owner._commandBindings.size, 5, "error rerender retires old bindings");
    f.owner.config.readTransientTarget = () => ({ ...target, generation: 2 });
    f.owner.showApplicationLaunchError(new Error("late old request"), target);
    assert.equal(f.owner.applicationLaunchError.code, "PERMISSION_DENIED", "late errors cannot overwrite a new popup generation");
  } finally { f.close(); }
});

test("ambiguous or replaced native application windows are never silently retargeted", async () => {
  const f = await fixture();
  try {
    let closed = 0;
    f.owner.config.requestClose = async () => { closed++; };
    const win = { appId: "org.appmage.Files", windowInstanceId: "owned-window", id: "native-id", nativeIncarnation: "one" };
    f.owner.rpc = async method => method === "DesktopAppRegistryRpc.launchApp" ? { success: true, windowInstanceId: win.windowInstanceId } : [win, win];
    await assert.rejects(f.contract.execute("desktop.cloud-sync.application.open", { target, destination: "files" }), { code: "AMBIGUOUS_TARGET" });
    assert.equal(closed, 0);
    let reads = 0;
    f.owner.rpc = async method => method === "DesktopAppRegistryRpc.launchApp" ? { success: true, windowInstanceId: win.windowInstanceId } : [{ ...win, nativeIncarnation: ++reads === 1 ? "one" : "replacement" }];
    await assert.rejects(f.contract.execute("desktop.cloud-sync.application.open", { target, destination: "files" }), { code: "STALE_TARGET" });
  } finally { f.close(); }
});

test("state projections bound records and omit credentials, while recent files cap at twenty", async () => {
  const f = await fixture();
  try {
    f.inventory.drives = Array.from({ length: 150 }, (_, i) => ({ driveId: `owned-${i}`, credentials: "secret" }));
    f.inventory.policies = [{ policyId: "policy", recentFiles: Array.from({ length: 100 }, (_, i) => ({ name: `file-${i}`, timestamp: i })) }];
    await f.owner.refreshData({ strict: true });
    const state = f.contract.read("desktop.cloud-sync.state").value;
    assert.equal(state.records[0].total, 150); assert.equal(state.records[0].items.length, 100); assert.equal(state.records[0].truncated, true);
    assert.equal(JSON.stringify(state).includes("secret"), false); assert.equal(f.owner.recentFiles.length, 20);
  } finally { f.close(); }
});

test("backend events coalesce canonical refreshes and stop on deactivation", async () => {
  const f = await fixture(); const handlers = new Map(); let reads = 0;
  f.owner.appClient.socket = { on: (name, handler) => handlers.set(name, handler), off: name => handlers.delete(name) };
  try {
    f.owner.setupSocketListeners();
    f.owner.refreshData = async () => { reads++; };
    for (let i = 0; i < 100; i++) handlers.get("task-progress")({ channel: "sync" });
    await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(reads, 1);
    handlers.get("storage-sync-policies-changed")(); f.owner.deactivate();
    await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(reads, 1);
    f.owner.destroy(); assert.equal(handlers.size, 0);
  } finally { f.close(); }
});

test("an observed terminal task cannot reappear as syncing from an older ledger snapshot", async () => {
  const f = await fixture(); const handlers = new Map();
  f.owner.appClient.socket = { on: (name, handler) => handlers.set(name, handler), off: name => handlers.delete(name) };
  try {
    f.owner.setupSocketListeners();
    handlers.get("task-progress")({ id: "owned-sync", channel: "sync", status: "completed" });
    f.inventory.tasks = [{ id: "owned-sync", channel: "sync", status: "running" }];
    await f.owner.refreshData({ strict: true });
    assert.equal(f.owner.syncState.status, "up-to-date");
    f.inventory.tasks = [{ id: "owned-new", channel: "sync", status: "running" }];
    await f.owner.refreshData({ strict: true });
    assert.equal(f.owner.syncState.status, "syncing");
  } finally { f.close(); }
});
