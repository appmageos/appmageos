// 2026-12-09: "Back up now" queued a job and the page kept showing "queued" and the old snapshot
// list until it was opened again. While a plan is queued or running it now redraws itself, stops
// once nothing is active, and stops for good when Settings leaves the panel.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

function fakeContainer() {
  return { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
}

ownGlobals({ window: {} });

test("Backup & Restore redraws while a backup runs, then stops", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const timers = [];
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => { const t = { fn, cleared: false }; timers.push(t); return t; };
  globalThis.clearTimeout = (t) => { if (t) t.cleared = true; };
  try {
    const states = ["queued", "running", "idle"];
    const plan = (state) => ({ backupId: "b1", label: "Home", repositoryState: "ready", state, reason: state === "idle" ? "backup-complete" : "job-dispatched", sources: [], snapshots: state === "idle" ? [{ snapshotId: "a".repeat(64), time: "2026-12-09T10:00:00Z" }] : [] });
    let call = 0;
    const shell = {
      t: (k) => k, escapeHtml: (s) => s, log: { warn() {} }, activePanelInstance: null,
      rpc: async (method) => (method === "StorageRpc.listBackups" ? [plan(states[Math.min(call++, 2)])] : method === "DesktopSessionRpc.getSessionState" ? { uid: 1000 } : []),
    };
    const panel = new BackupPanel();
    shell.activePanelInstance = panel;
    const container = fakeContainer();
    await panel.render(shell, container);
    assert.match(container.innerHTML, /backup-running/);
    assert.equal(timers.length, 1, "a queued backup schedules a redraw");
    await timers[0].fn(); await new Promise((r) => realSet(r, 0));
    assert.equal(timers.length, 2, "still running: another redraw");
    await timers[1].fn(); await new Promise((r) => realSet(r, 0));
    assert.doesNotMatch(container.innerHTML, /backup-running/);
    assert.match(container.innerHTML, /1 snapshots/);
    assert.equal(timers.length, 2, "nothing active: no further redraw");
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
  }
});

test("leaving the panel stops the redraw and it never draws over the next panel", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const timers = [];
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => { const t = { fn, cleared: false }; timers.push(t); return t; };
  globalThis.clearTimeout = (t) => { if (t) t.cleared = true; };
  try {
    const shell = {
      t: (k) => k, escapeHtml: (s) => s, log: { warn() {} }, activePanelInstance: null,
      rpc: async (method) => (method === "StorageRpc.listBackups" ? [{ backupId: "b1", label: "Home", repositoryState: "ready", state: "running", sources: [], snapshots: [] }] : []),
    };
    const panel = new BackupPanel();
    shell.activePanelInstance = panel;
    const container = fakeContainer();
    await panel.render(shell, container);
    shell.activePanelInstance = { other: true };
    container.innerHTML = "OTHER PANEL";
    await timers[0].fn(); await new Promise((r) => realSet(r, 0));
    assert.equal(container.innerHTML, "OTHER PANEL");
    panel.destroy();
    assert.equal(timers.at(-1).cleared, true);
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
  }
});

// 2026-12-09: the card named the person's own home by login name ("demo:/"). Their own home
// reads "Home folder"; another user's still shows whose it is.
test("the person's own home reads Home folder, another user's names the user", async () => {
  const { default: BackupPanel } = await import("../src/client/components/panels/BackupPanel.js");
  const panel = new BackupPanel();
  panel.shell = { t: (k) => k };
  panel.me = 1000;
  panel.users = [{ uid: 1000, username: "demo-owner" }, { uid: 1001, username: "meera" }];
  assert.equal(panel.sourceLabel({ classId: "user-home", assignedUid: 1000 }), "Home folder");
  assert.equal(panel.sourceLabel({ classId: "user-home", assignedUid: 1000, relativePath: "Documents" }), "Home folder/Documents");
  assert.equal(panel.sourceLabel({ classId: "user-home", assignedUid: 1001 }), "meera:/");
});

// 2026-12-09: Backup's Browse and Cloud Drives' Open launched "org.appmage.FileManager", which is
// not an app ("Application not found"), so neither opened Files.
test("Browse and Open launch Files by its real id, at the folder", async () => {
  const fs = await import("node:fs");
  for (const file of ["BackupPanel.js", "CloudDrivesPanel.js"]) {
    const source = fs.readFileSync(new URL(`../src/client/components/panels/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /org\.appmage\.FileManager/, file);
    assert.match(source, /launchApp",\{id:"org\.appmage\.Files",filePath:/, file);
  }
});
