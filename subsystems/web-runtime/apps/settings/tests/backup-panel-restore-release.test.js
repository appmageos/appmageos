// A restore that never reaches the person's files isn't a restore. After a clean scan
// Backup & Restore offers "Put restored files back" (a new Restored folder) and "Replace
// originals", both human-only. On the old code a plain home restore showed nothing at all (the
// panel only looked at Box-home restores) and a clean scan only pointed at Machines.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });

const restoreId = "11111111-2222-4333-8444-555555555555";
function shellFor(metadata, calls = []) {
  const plan = { backupId: "b1", label: "Home", repositoryState: "ready", state: "idle", reason: "restore-staged",
    sources: [{ classId: "user-home", assignedUid: 1000 }], snapshots: [] };
  return {
    t: (k) => k, escapeHtml: (s) => s, log: { warn() {} }, activePanelInstance: null, elevationToken: "tok",
    showStatus() {}, ensureElevated: async () => "admin",
    rpc: async (method, payload) => {
      calls.push([method, payload]);
      if (method === "StorageRpc.listBackups") return [plan];
      if (method === "DesktopSessionRpc.getSessionState") return { uid: 1000 };
      if (method === "TaskRunnerRpc.listTasks") return [{ id: restoreId, systemJob: true, type: "storage.backup.restore-stage", status: "completed",
        metadata: { backupId: "b1", boxHomes: [], stagedEntries: 3, ...metadata } }];
      return [];
    },
  };
}
const container = () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] });

test("a home restore is offered for scanning, then put back with human-only controls", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const pending = container(); await new BackupPanel().render(shellFor({ securityState: "pending-scan" }), pending);
  assert.match(pending.innerHTML, /data-action="scan"/);

  const clean = container(); await new BackupPanel().render(shellFor({ securityState: "clean" }), clean);
  const buttons = clean.innerHTML.match(/<button[^>]*data-action="release"[^>]*>/g) || [];
  assert.equal(buttons.length, 2);
  assert.ok(buttons.every((b) => b.includes("data-human-only")));
  assert.match(buttons.join(""), /data-mode="folder"/);
  assert.match(buttons.join(""), /data-mode="replace"/);

  const done = container(); await new BackupPanel().render(shellFor({ securityState: "clean", releasedAt: 1, releasedTo: [{ folder: "Restored 2026-12-16" }] }), done);
  assert.doesNotMatch(done.innerHTML, /data-action="release"/);
  assert.match(done.innerHTML, /Restored 2026-12-16/);
});

test("putting files back asks first and sends the chosen mode", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const calls = []; const shell = shellFor({ securityState: "clean" }, calls);
  const panel = new BackupPanel(); await panel.render(shell, container());
  let asked = null;
  globalThis.window.AppMageDialog = { confirm: async (text, options) => { asked = options; return true; } };
  await panel.action("b1", "release", "replace", { disabled: false });
  assert.equal(asked.isDestructive, true);
  assert.deepEqual(calls.find(([m]) => m === "StorageRpc.releaseBackupRestore")[1], { restoreId, mode: "replace" });
  globalThis.window.AppMageDialog = { confirm: async () => false };
  calls.length = 0;
  await panel.action("b1", "release", "folder", { disabled: false });
  assert.equal(calls.some(([m]) => m === "StorageRpc.releaseBackupRestore"), false, "cancelled: nothing sent");
});

test("a refusal by the computer is shown in the person's language, and an unknown account is asked for an administrator", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const shell = shellFor({ securityState: "clean" }); const shown = []; const tokens = [];
  const answer = shell.rpc;
  shell.showStatus = (text, tone) => shown.push([text, tone]);
  shell.rpc = async (method, payload, options) => {
    if (method === "DesktopSessionRpc.getSessionState") throw new Error("not ready");
    if (method !== "StorageRpc.releaseBackupRestore") return answer(method, payload);
    tokens.push(options.elevationToken);
    throw new Error("Storage operation failed: org.appmage.Root1.Error.NotAuthorized: Only an administrator of this computer can do this.");
  };
  const panel = new BackupPanel(); await panel.render(shell, container());
  globalThis.window.AppMageDialog = { confirm: async () => true };
  await panel.action("b1", "release", "folder", { disabled: false });
  assert.deepEqual(tokens, ["admin"]);
  assert.deepEqual(shown, [["Your account can't make this change. Ask an administrator of this computer to sign in and do it.", "error"]]);
});

test("scanning and putting back need an administrator only when the plan holds more than the person's own data", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const own = [{ classId: "user-home", assignedUid: 1000 }, { classId: "box-home", assignedUid: 1000, boxId: restoreId }];
  for (const [sources, token] of [[own, "tok"], [[...own, { classId: "shared-data", relativePath: "team" }], "admin"],
    [[{ classId: "box-home", assignedUid: 1001, boxId: restoreId }], "admin"]]) {
    const shell = shellFor({ securityState: "pending-scan" }); const answer = shell.rpc; const tokens = [];
    shell.rpc = async (method, payload, options) => {
      if (method === "SecurityRpc.scanRestore") { tokens.push(options.elevationToken); return {}; }
      const result = await answer(method, payload);
      return method === "StorageRpc.listBackups" ? [{ ...result[0], sources }] : result;
    };
    const panel = new BackupPanel(); await panel.render(shell, container());
    await panel.action("b1", "scan", undefined, { disabled: false });
    assert.deepEqual(tokens, [token]);
  }
});

test("a scan of restored files that ended without a result says so, beside the button to scan again", async () => {
  const shell = shellFor({ securityState: "pending-scan" }), answer = shell.rpc;
  shell.rpc = async (method, payload) => (method === "TaskRunnerRpc.listTasks"
    ? [...await answer(method, payload), { id: "s1", systemJob: true, type: "security.scan-restore", status: "failed", metadata: { restoreId } }] : answer(method, payload));
  const { default: Panel } = await import("../src/client/components/panels/BackupPanel.js"), box = container(), panel = new Panel();
  await panel.render(shell, box);
  assert.match(box.innerHTML, /Not everything could be checked/u);
  assert.match(box.innerHTML, /data-action="scan"/u);
});
