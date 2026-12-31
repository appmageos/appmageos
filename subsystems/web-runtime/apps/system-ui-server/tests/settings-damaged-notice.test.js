// A backup or sync whose settings were damaged no longer runs: its owner is told once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { notifySettingsDamaged } from "../src/server/desktop/SettingsDamagedNotice.js";

test("each damaged plan is told once, and other failed jobs are not", async () => {
  const tasks = [
    { id: "a", type: "storage.settings-damaged", metadata: { what: "backup-policies" } },
    { id: "b", type: "storage.settings-damaged", metadata: { what: "home-sync" } },
    { id: "c", type: "storage.backup.run", metadata: {} },
  ];
  const dismissed = new Set();
  const jobs = { listTasks: async () => tasks.filter(task => !dismissed.has(task.id)), addDismissed: async ids => ids.forEach(id => dismissed.add(id)) };
  const added = [];
  const run = () => notifySettingsDamaged({ appServer: { getService: async () => jobs }, notifications: { addNotification: async n => added.push(n) },
    translate: async () => key => `<${key}>` });
  await run();
  await run();
  assert.deepEqual(added.map(n => [n.id, n.target.tab]), [["settings-damaged-a", "backup"], ["settings-damaged-b", "sync"]]);
  assert.match(added[0].text, /^<.*backup/u);
  assert.deepEqual([...dismissed], ["a", "b"]);
});

test("a notice that could not be shown is tried again at the next sign-in", async () => {
  let dismissed = 0;
  const jobs = { listTasks: async () => [{ id: "a", type: "storage.settings-damaged", metadata: { what: "drives" } }], addDismissed: async () => { dismissed += 1; } };
  await notifySettingsDamaged({ appServer: { getService: async () => jobs }, notifications: { addNotification: async () => { throw new Error("x"); } }, translate: async () => key => key });
  assert.equal(dismissed, 0);
});
