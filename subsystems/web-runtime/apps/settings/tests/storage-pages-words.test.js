// Cloud Drives, File Sync, Backup and Phone: codes and other programs' messages never reach the person, a declined question
// leaves the page usable, and the form has no time limit.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";

ownGlobals({ window: globalThis });
const { default: CloudDrivesPanel } = await import("../src/client/components/panels/CloudDrivesPanel.js");
const { default: SyncPanel } = await import("../src/client/components/panels/SyncPanel.js");
const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
const { default: PhoneSettingsPanel } = await import("../src/client/components/panels/PhoneSettingsPanel.js");
const { openStorageDialog } = await import("../src/client/components/panels/StorageDataUi.js");

const fill = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values?.[name] ?? "");
const shellWith = (answers = {}) => {
  const calls = [];
  return countingShell({ calls, t: fill, elevationToken: "approved", ensureElevated: async () => "approved", openPanel() {},
    rpc: async (method, params) => { calls.push(method); const answer = answers[method]; if (answer instanceof Error) throw answer; return answer ?? {}; } });
};
const drive = { driveId: "d", label: "D", serviceState: "inactive", assignedUids: [1000], ownerUid: 1000, enabled: false };
const policy = { policyId: "p", label: "P", state: "needs-initialization", mode: "upload-replica", reason: "sentinel-not-established", sourceKind: "user-home", assignedUid: 1000, relativePath: "" };
const plan = { backupId: "b", label: "B", state: "idle", repositoryState: "needs-initialization", reason: "repository-not-initialized", schedule: { mode: "daily", time: "02:00" }, retention: "standard", sources: [] };
const panelOf = (Panel, list, record, shell) => Object.assign(new Panel(), { shell, me: 1000, [list]: [record], container: fakeContainer(), render: async () => {} });

test("no card shows a code of the storage service", () => {
  const shell = shellWith();
  const cards = [
    panelOf(CloudDrivesPanel, "drives", drive, shell).card(drive), panelOf(SyncPanel, "policies", policy, shell).card(policy), panelOf(BackupPanel, "plans", plan, shell).card(plan),
    panelOf(SyncPanel, "policies", policy, shell).card({ ...policy, state: "suspended", reason: "a-code-nobody-named" }),
    panelOf(BackupPanel, "plans", plan, shell).card({ ...plan, repositoryState: "ready", reason: "worker-failed", schedule: { mode: "interval", every: 6, unit: "hours" } }),
  ];
  for (const html of cards) assert.doesNotMatch(html.replace(/<[^>]*>/gu, " "), /inactive|needs-initialization|upload-replica|sentinel|not-initialized|a-code|worker-failed|standard retention|Daily at/u);
  assert.match(cards[2], /Every day at 02:00/u);
  assert.match(cards[4], /Hours between backups: 6.*The last run failed\. Details are in Tasks\./su);
});

test("a question answered with no leaves the button usable", async () => {
  window.AppMageDialog = { confirm: async () => false };
  for (const [Panel, list, record, id, action] of [[CloudDrivesPanel, "drives", drive, "d", "remove"], [SyncPanel, "policies", policy, "p", "remove"], [SyncPanel, "policies", policy, "p", "initialize"], [BackupPanel, "plans", plan, "b", "remove"]]) {
    const shell = shellWith({ "StorageRpc.waitingUploads": { files: 0 } }), button = fakeElement();
    const panel = panelOf(Panel, list, record, shell);
    await (Panel === BackupPanel ? panel.action(id, action, undefined, button) : panel.action(id, action, button));
    assert.equal(button.disabled, false, `${Panel.id} ${action}`);
    assert.ok(!shell.calls.some((method) => /remove|initialize/iu.test(method)));
  }
  delete window.AppMageDialog;
});

test("a refusal is told in our words, never in the service's", async () => {
  for (const [Panel, list, record, id, action, method] of [[CloudDrivesPanel, "drives", drive, "d", "toggle", "StorageRpc.setDriveEnabled"], [SyncPanel, "policies", policy, "p", "toggle", "StorageRpc.setSyncPolicyEnabled"], [BackupPanel, "plans", plan, "b", "run", "StorageRpc.runBackup"]]) {
    const shell = shellWith({ [method]: new Error("org.freedesktop.DBus.Python.ValueError: invalid record") }), button = fakeElement();
    const panel = panelOf(Panel, list, record, shell);
    await (Panel === BackupPanel ? panel.action(id, action, undefined, button) : panel.action(id, action, button));
    assert.deepEqual(shell.statuses, [{ text: "That didn't work. Try again.", type: "error" }]);
  }
});

test("Cloud Drives: uploads that couldn't be counted are not shown as none", async () => {
  const shell = shellWith({ "StorageRpc.listDrives": [drive], "StorageRpc.listAccounts": [], "OSConfigurationRpc.getLoginUserRecords": [], "StorageRpc.waitingUploads": new Error("timeout") });
  const panel = Object.assign(new CloudDrivesPanel(), { shell });
  await panel.load();
  assert.match(panel.card(panel.drives[0]), /Whether files wait to be uploaded couldn't be checked\./u);
});

test("the storage form has no time limit, tells a failure in words and never throws", async () => {
  const socket = new EventEmitter(), alerts = [], released = [];
  window.AppMageDialog = { alert: async (text, options) => alerts.push([text, options.title]) };
  window.__appmageReleaseModalBlocker = () => released.push(1);
  let opened;
  const shell = { appClient: { socket }, rpc: async (_method, params) => { opened = params; } };
  const panel = { t: fill, log: { warn() {} } };
  const open = () => openStorageDialog({ title: "T", body: "", shell, panel, onSubmit: async () => { throw new Error("rclone: exit 7"); } });
  let form = open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.deadlineMs, undefined);
  socket.emit("transient-surface-result", { requestId: opened.requestId, action: "confirm", payload: { values: {} } });
  assert.equal(await form, null);
  assert.deepEqual(alerts, [["That didn't work. Try again.", "Not saved"]]);
  form = open();
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("disconnect");
  assert.equal(await form, null);
  assert.equal(released.length, 2, "Settings is usable again");
  assert.equal(socket.listenerCount("transient-surface-result"), 0);
  delete window.AppMageDialog; delete window.__appmageReleaseModalBlocker;
});

test("Phone: a line's state is said in words, and one that wasn't read isn't 'not running'", async () => {
  const account = { id: "s", providerId: "sip-voip", label: "Work", username: "1001" };
  const answers = { "AccountRpc.listAccounts": [account], "AccountRpc.getDefaults": {}, "VoipRpc.listAccounts": [{ accountId: "s", state: "AUTH_REQUIRED", reason: "401 Unauthorized" }] };
  const page = async (changed) => { const container = fakeContainer(); await new PhoneSettingsPanel().render(shellWith({ ...answers, ...changed }), container); return container.innerHTML; };
  const known = await page();
  assert.match(known, /Sign-in needed/u);
  assert.doesNotMatch(known, /AUTH_REQUIRED|401/u);
  const unread = await page({ "VoipRpc.listAccounts": new Error("down") });
  assert.match(unread, /Its state couldn't be read/u);
  assert.doesNotMatch(unread, /Not running|NOT RUNNING/u);
});
