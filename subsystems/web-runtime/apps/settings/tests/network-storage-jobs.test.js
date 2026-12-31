// The jobs of Wi-Fi, Bluetooth, Phone, Paired devices, Cloud Drives, File Sync and Backup: the control a person uses asks
// the service for exactly that job, with the right record and the administrator's approval where it needs one.
import { ownGlobals } from "./helpers/own-globals.js";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";

const socket = new EventEmitter();
ownGlobals({ window: { appClient: {}, addEventListener() {}, removeEventListener() {} }, document: { activeElement: null }, CSS: { escape: (value) => value } });
const panels = {};
for (const name of ["WifiPanel", "BluetoothPanel", "PhoneSettingsPanel", "ConnectedDevicesPanel", "CloudDrivesPanel", "SyncPanel", "BackupPanel"]) panels[name] = (await import(`../src/client/components/panels/${name}.js`)).default;
afterEach(() => { delete window.AppMageDialog; socket.removeAllListeners(); });

const ME = 1000, OTHER = 1001;
/** A shell that notes every call as [method, params, approval]; `form` answers a storage form the way the desktop does. */
function shellWith(answers = {}, { form, yes = true, ...extra } = {}) {
  const calls = [];
  const rpc = async (method, params, options) => {
    calls.push([method, params, options?.elevationToken]);
    if (method === "DesktopWindowRpc.openTransientSurface") queueMicrotask(() => socket.emit("transient-surface-result", { requestId: params.requestId, action: form ? "confirm" : "cancel", payload: { values: form } }));
    const answer = answers[method];
    if (answer instanceof Error) throw answer;
    return (typeof answer === "function" ? answer(params) : answer) ?? {};
  };
  window.appClient = { rpcClient: { call: (method, params) => rpc(method, params), socket } };
  window.AppMageDialog = { confirm: async () => yes, alert: async (text) => { calls.push(["alert", text]); } };
  return countingShell({ calls, rpc, elevationToken: "", ensureElevated: async () => "approved", confirmDialog: async () => yes, destructiveDialog: async () => yes, alertDialog: async (text) => { calls.push(["alert", text]); },
    registerAgentControl() {}, runPanelOperation: (_options, run) => run(), openPanel: (...args) => calls.push(["openPanel", ...args]), ...extra });
}
const called = (shell, method) => shell.calls.filter(([name]) => name === method).map(([, params, approval]) => (approval ? [params, approval] : [params]));
const quiet = (Panel, fields) => Object.assign(new Panel(), { container: fakeContainer(), render: async () => {} }, fields);

test("Wi-Fi: the switch, a connected network, and Forget", async () => {
  const shell = shellWith({ "SystemRpc.getWifiStatus": { available: true, enabled: true, connected: true, ssid: "Home" }, "SystemRpc.getKnownWifiNetworks": [{ ssid: "v" }] });
  const panel = new panels.WifiPanel(), container = fakeContainer();
  Object.assign(panel, { shell, container, networks: [{ ssid: "Home" }], rerender: async () => {}, refreshLink: async () => {} });
  const power = container.querySelector('[data-testid="wifi-power"]');
  await panel.bindEvents(shell, container);
  power.checked = false;
  await power.fire("change");
  assert.deepEqual(called(shell, "SystemRpc.setWifiPower"), [[{ enabled: false }]]);

  const row = container.querySelector("[data-ssid]");
  row.dataset.ssid = "Home";
  row.classList.contains = () => true;
  await row.fire("click");
  assert.equal(called(shell, "SystemRpc.disconnectWifi").length, 1);

  await panel.showSaved(shell, container);
  const forget = container.querySelector("[data-forget-ssid]");
  forget.dataset.forgetSsid = "Home";
  shell.confirmDialog = async () => false;
  await forget.fire("click");
  assert.equal(called(shell, "SystemRpc.forgetWifiNetwork").length, 0, "nothing is forgotten without a yes");
  shell.confirmDialog = async () => true;
  await forget.fire("click");
  assert.deepEqual(called(shell, "SystemRpc.forgetWifiNetwork"), [[{ ssid: "Home" }]]);
});

test("Bluetooth: the switch, pair, connect, disconnect, forget and the end of a search", async (t) => {
  const devices = [{ address: "AA", name: "Mouse", paired: true }];
  const shell = shellWith({ "SystemRpc.getBluetoothStatus": { available: true, enabled: false }, "SystemRpc.getBluetoothDevices": devices });
  const panel = new panels.BluetoothPanel(), container = fakeContainer();
  t.after(() => clearTimeout(panel.refreshTimer));
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  const power = container.querySelector('[data-testid="bluetooth-power"]');
  power.checked = true;
  await power.listeners.change[0]({ target: power });
  assert.deepEqual(called(shell, "SystemRpc.setBluetoothPower"), [[{ enabled: true }]]);
  for (const [action, method] of [["pair", "pairBluetoothDevice"], ["connect", "connectBluetoothDevice"], ["disconnect", "disconnectBluetoothDevice"]]) {
    await panel.runAction(shell, container, action, "AA");
    assert.deepEqual(called(shell, `SystemRpc.${method}`), [[{ address: "AA" }]]);
  }
  await panel.forget(shell, container, "AA");
  assert.deepEqual(called(shell, "SystemRpc.removeBluetoothDevice"), [[{ address: "AA" }]]);

  // Leaving the page ends the search.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  container.isConnected = false;
  panel.scheduleRefresh(shell, container);
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(called(shell, "SystemRpc.stopBluetoothDiscovery").length, 1);
});

test("Phone: the default line, and a line's settings with and without the Assistant", async () => {
  const account = { id: "sip-1", providerId: "sip-voip", label: "Office", config: {}, agentAccess: { enabled: true, services: ["other", "voip"] } };
  const shell = shellWith({ "AccountRpc.listAccounts": [account], "VoipRpc.listAccounts": [], "AccountRpc.getDefaults": {} });
  const panel = new panels.PhoneSettingsPanel(), container = fakeContainer();
  await panel.render(shell, container);
  const line = container.querySelector('[name="defaultVoipAccount"]');
  Object.assign(line, { checked: true, value: "sip-1" });
  await line.onchange();
  assert.deepEqual(called(shell, "AccountRpc.setDefault"), [[{ service: "voip", accountId: "sip-1" }]]);

  container.querySelector('[name="callerIdNumber"]').value = "12125551234";
  await panel.saveAccount("sip-1");
  assert.equal(called(shell, "AccountRpc.updateAccount").length, 0, "a number without + is not sent");
  container.querySelector('[name="callerIdNumber"]').value = "+12125551234";
  container.querySelector('[name="ringTimeoutSeconds"]').value = "45";
  container.querySelector('[name="agentIncomingPolicy"]').value = "agent-if-unanswered";
  container.querySelector('[name="agentAccess"]').checked = true;
  await panel.saveAccount("sip-1");
  const [[saved]] = called(shell, "AccountRpc.updateAccount");
  assert.equal(saved.accountId, "sip-1");
  assert.deepEqual(saved.agentAccess, { enabled: true, services: ["other", "voip"] });
  assert.partialDeepStrictEqual(saved.config, { callerIdNumber: "+12125551234", ringTimeoutSeconds: 45, agentIncomingPolicy: "agent-if-unanswered", agentReceiveCalls: false });
});

test("Phone: taking calls away from the Assistant leaves its other services of the account", async () => {
  const account = { id: "sip-1", providerId: "sip-voip", config: {}, agentAccess: { enabled: true, services: ["other", "voip"] } };
  const shell = shellWith({ "AccountRpc.listAccounts": [account], "VoipRpc.listAccounts": [], "AccountRpc.getDefaults": {} });
  const panel = new panels.PhoneSettingsPanel(), container = fakeContainer();
  await panel.render(shell, container);
  container.querySelector('[name="agentAccess"]').checked = false;
  await panel.saveAccount("sip-1");
  assert.deepEqual(called(shell, "AccountRpc.updateAccount")[0][0].agentAccess, { enabled: true, services: ["other"] });
  // Access that was off as a whole: allowing calls allows calls only.
  account.agentAccess = { enabled: false, services: ["other"] };
  await panel.render(shell, container);
  container.querySelector('[name="agentAccess"]').checked = true;
  await panel.saveAccount("sip-1");
  assert.deepEqual(called(shell, "AccountRpc.updateAccount")[1][0].agentAccess, { enabled: true, services: ["voip"] });
});

const accounts = [{ accountId: "a", label: "Cloud", health: "usable" }];
const drive = (extra) => ({ driveId: "d", label: "D", accountId: "a", mountPath: "/home/me/Cloud/D", serviceState: "active", enabled: true, assignmentMode: "selected", assignedUids: [ME], ownerUid: ME, ...extra });

test("Cloud Drives: open, refresh, turn off, remove; a shared drive asks for the administrator", async () => {
  for (const [record, approval] of [[drive(), ""], [drive({ assignedUids: [ME, OTHER] }), "approved"]]) {
    const shell = shellWith({ "StorageRpc.waitingUploads": { files: 0 } });
    const panel = quiet(panels.CloudDrivesPanel, { shell, me: ME, accounts, drives: [record] });
    for (const action of ["open", "refresh", "toggle", "remove"]) await panel.action("d", action, fakeElement());
    const with_ = (params) => (approval ? [[params, approval]] : [[params]]);
    assert.deepEqual(called(shell, "DesktopAppRegistryRpc.launchApp"), [[{ id: "org.appmage.Files", filePath: record.mountPath }]]);
    assert.deepEqual(called(shell, "StorageRpc.refreshDrive"), [[{ driveId: "d" }]]);
    assert.deepEqual(called(shell, "StorageRpc.setDriveEnabled"), with_({ driveId: "d", enabled: false }));
    assert.deepEqual(called(shell, "StorageRpc.removeDrive"), with_({ driveId: "d" }));
  }
});

test("Cloud Drives: with files still to upload, removing needs the person's own answer", async () => {
  for (const yes of [false, true]) {
    let asked;
    const shell = shellWith({ "StorageRpc.waitingUploads": { files: 3 } }, { destructiveDialog: async (_text, options) => { asked = options; return yes; } });
    await quiet(panels.CloudDrivesPanel, { shell, me: ME, accounts, drives: [drive()] }).action("d", "remove", fakeElement());
    assert.equal(asked.humanOnly, true);
    assert.equal(called(shell, "StorageRpc.removeDrive").length, 0);
    assert.equal(called(shell, "StorageRpc.removeDriveAnyway").length, yes ? 1 : 0);
  }
});

const settle = async (shell, method) => { for (let n = 0; n < 50 && !called(shell, method).length; n += 1) await new Promise((done) => setTimeout(done, 1)); return called(shell, method); };

test("Cloud Drives: a new drive only for me needs no administrator, one for others does; access is changed the same way", async () => {
  const users = [{ uid: ME, username: "me" }, { uid: OTHER, username: "other" }];
  let shell = shellWith({}, { form: { label: "Photos", accountId: "a", scope: "me", cacheMode: "writes", assignedUids: [] } });
  quiet(panels.CloudDrivesPanel, { shell, me: ME, accounts, users }).editor();
  assert.deepEqual(await settle(shell, "StorageRpc.createDrive"), [[{ label: "Photos", accountId: "a", assignmentMode: "selected", assignedUids: [ME], cacheMode: "writes", enabled: true }]]);

  shell = shellWith({}, { form: { scope: "selected", assignedUids: [ME, OTHER] } });
  quiet(panels.CloudDrivesPanel, { shell, me: ME, accounts, users, drives: [drive()] }).editor(drive());
  assert.deepEqual(await settle(shell, "StorageRpc.setDriveAssignments"), [[{ driveId: "d", assignmentMode: "selected", assignedUids: [ME, OTHER] }, "approved"]]);
});

const policy = (extra) => ({ policyId: "p", label: "P", accountId: "a", sourceKind: "user-home", assignedUid: ME, relativePath: "", state: "idle", enabled: true, ...extra });

test("File Sync: sync now, turn off, repair and remove", async () => {
  const shell = shellWith();
  const panel = quiet(panels.SyncPanel, { shell, me: ME, accounts, policies: [policy()] });
  for (const action of ["run", "toggle", "initialize", "remove"]) await panel.action("p", action, fakeElement());
  assert.deepEqual(called(shell, "StorageRpc.runSyncPolicy"), [[{ policyId: "p" }]]);
  assert.deepEqual(called(shell, "StorageRpc.setSyncPolicyEnabled"), [[{ policyId: "p", enabled: false }]]);
  assert.deepEqual(called(shell, "StorageRpc.initializeSyncPolicy"), [[{ policyId: "p" }]]);
  assert.deepEqual(called(shell, "StorageRpc.removeSyncPolicy"), [[{ policyId: "p" }]]);
  const shared = shellWith();
  await quiet(panels.SyncPanel, { shell: shared, me: ME, accounts, policies: [policy({ sourceKind: "shared-data", assignedUid: null })] }).action("p", "run", fakeElement());
  assert.deepEqual(called(shared, "StorageRpc.runSyncPolicy"), [[{ policyId: "p" }, "approved"]]);
});

test("File Sync: a new set of the whole home takes the content folders and nothing else", async () => {
  const shell = shellWith({}, { form: { label: "My files", accountId: "a", users: [], homeFolders: "", sharedFolders: "", ignoreRules: "Downloads/large.iso", mode: "two-way" } });
  quiet(panels.SyncPanel, { shell, me: ME, accounts }).createDialog();
  const [[{ policies }]] = await settle(shell, "StorageRpc.createSyncPolicies");
  assert.equal(policies.length, 1);
  assert.partialDeepStrictEqual(policies[0], { sourceKind: "user-home", assignedUid: ME, relativePath: "", remotePrefix: "sync/users/1000", mode: "two-way", accountId: "a", enabled: true });
  const rules = policies[0].ignoreRules;
  assert.equal(rules.at(-1), "- **");
  assert.ok(rules.indexOf("- Downloads/large.iso") < rules.indexOf("+ /Downloads/**"), "an exclusion comes before the folder it is in");
});

const plan = (extra) => ({ backupId: "b", label: "B", accountId: "a", enabled: true, state: "idle", repositoryState: "ready", repositoryId: "r", sources: [{ classId: "user-home", assignedUid: ME }], ...extra });

test("Backup: every button of a plan asks for its own job", async () => {
  const shell = shellWith({ "StorageRpc.openBackupBrowser": { browsePath: "/run/backup/b" } });
  const panel = quiet(panels.BackupPanel, { shell, me: ME, accounts, plans: [plan()] });
  for (const [action, method, params, extra] of [["toggle", "setBackupEnabled", { backupId: "b", enabled: false }], ["initialize", "initializeBackup", { backupId: "b" }], ["run", "runBackup", { backupId: "b" }],
    ["refresh", "refreshBackupSnapshots", { backupId: "b" }], ["check", "checkBackup", { backupId: "b" }], ["maintain", "maintainBackup", { backupId: "b" }],
    ["restore", "stageBackupRestore", { backupId: "b", snapshotId: "s1" }, "s1"], ["browse", "openBackupBrowser", { backupId: "b" }], ["remove", "removeBackup", { backupId: "b" }]]) {
    await panel.action("b", action, extra, fakeElement());
    assert.deepEqual(called(shell, `StorageRpc.${method}`), [[params]], action);
  }
  assert.deepEqual(called(shell, "DesktopAppRegistryRpc.launchApp"), [[{ id: "org.appmage.Files", filePath: "/run/backup/b" }]]);
  panel.plans = [plan({ browseState: "active" })];
  await panel.action("b", "browse", undefined, fakeElement());
  assert.deepEqual(called(shell, "StorageRpc.closeBackupBrowser"), [[{ backupId: "b" }]]);
});

test("Backup: a plan with system data asks for the administrator", async () => {
  const shell = shellWith();
  await quiet(panels.BackupPanel, { shell, me: ME, accounts, plans: [plan({ sources: [{ classId: "machine-config" }] })] }).action("b", "run", undefined, fakeElement());
  assert.deepEqual(called(shell, "StorageRpc.runBackup"), [[{ backupId: "b" }, "approved"]]);
});

test("Backup: a new plan protects the whole home, leaves out caches and offers a recovery key", async () => {
  const shell = shellWith({ "StorageRpc.createBackup": { backup: plan() } }, { form: { label: "My backup", accountId: "a", schedule: "daily" } });
  const keys = [], panel = quiet(panels.BackupPanel, { shell, me: ME, accounts, createRecoveryKey: async (made) => { keys.push(made.backupId); } });
  await panel.createDialog();
  const [[made]] = await settle(shell, "StorageRpc.createBackup");
  assert.partialDeepStrictEqual(made, { label: "My backup", accountId: "a", schedule: "daily", retention: "standard", allowMetered: false, enabled: true });
  assert.deepEqual(made.sources, [{ classId: "user-home", assignedUid: ME }]);
  assert.ok(made.ignoreRules.includes(".cache/**"));
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(keys, ["b"]);
});
