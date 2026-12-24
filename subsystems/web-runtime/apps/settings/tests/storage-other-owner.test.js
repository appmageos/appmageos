// A drive, sync or backup that names another person's storage account says so in words
// (Root1 store.py OTHER_OWNER), never with the raw code.
import test from "node:test";
import assert from "node:assert/strict";
import SyncPanel from "../src/client/components/panels/SyncPanel.js";
import BackupPanel from "../src/client/components/panels/BackupPanel.js";
import CloudDrivesPanel from "../src/client/components/panels/CloudDrivesPanel.js";

const shell = { t: (key) => `[${key}]`, escapeHtml: (text) => text.replaceAll("<", "&lt;") };
const cards = {
  sync: [SyncPanel, { policyId: "p", label: "P", state: "idle", sourceKind: "shared-data", relativePath: "x" }],
  backup: [BackupPanel, { backupId: "b", label: "B", state: "idle", repositoryState: "ready", sources: [] }],
  drive: [CloudDrivesPanel, { driveId: "d", label: "D", serviceState: "failed", assignedUids: [1000], ownerUid: 1000 }],
};

for (const [name, [Panel, record]] of Object.entries(cards)) {
  test(`${name}: another person's storage account is explained`, () => {
    const card = (reason) => Object.assign(new Panel(), { shell }).card({ ...record, reason });
    assert.match(card("account-other-owner"), /\[This can't run: its storage account belongs to another person\./u);
    assert.doesNotMatch(card("account-other-owner"), /account-other-owner/u);
    assert.doesNotMatch(card("<idle"), /another person|<idle/u);
  });
}

test("a backup that could not read some files says so", () => {
  const [Panel, record] = cards.backup;
  const html = Object.assign(new Panel(), { shell }).card({ ...record, reason: "backup-complete-unreadable" });
  assert.match(html, /\[Backed up, but some files could not be read and are not in the backup\.\]/u);
});
