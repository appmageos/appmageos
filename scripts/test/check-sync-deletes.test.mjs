import test from "node:test";
import assert from "node:assert/strict";
import { checkSource, checkTree } from "../check-sync-deletes.mjs";

const found = (name, text) => checkSource(name, text).length;

test("deleting what a list doesn't have, or what an unfound account had, needs the guard", () => {
  assert.equal(found("calendar/X.js", "for (const row of rows) if (!ids.has(row.id)) await this.deleteEvent(row.id);"), 1);
  assert.equal(found("services/UnifiedChatService.js", "if (!activeIds.has(s.accountId)) {\n  await this.storage.purgeSource(s.id);\n}"), 1);
  assert.equal(found("services/UnifiedContactsService.js", "if (!acc) {\n  staleSources.push(s.id);\n}"), 1);
  assert.equal(found("contacts/X.js", "rows.filter((id) => !listed.includes(id)).forEach((id) => this.removeRecord(id));"), 1);
});

test("with the guard, outside the synced services, or without deleting there is nothing to say", () => {
  const deletes = "if (!ids.has(row.id)) this.deleteEvent(row.id);";
  assert.equal(found("calendar/X.js", `import { SyncLossGuard } from "../helpers/sync-loss-guard.js";\n${deletes}`), 0);
  assert.equal(found("services/PowerService.js", deletes), 0);
  assert.equal(found("calendar/X.js", "if (!seen.has(id)) seen.add(id);"), 0);
  assert.equal(found("mail/X.js", "if (!this.running.has(id)) this.running.set(id, run().finally(() => this.running.delete(id)));"), 0);
  assert.equal(found("mail/X.js", "if (!folders.has(id)) continue;\nops.push(`DELETE FROM mail_message_folders`);"), 0);
  assert.equal(found("calendar/X.js", `// ${deletes}`), 0);
});

test("the repository keeps the rule", async () => assert.deepEqual(await checkTree(), []));

test("the sync between computers: nobody reads missing as deleted", () => {
  const code = 'await engine.sync("bookmarks", mirror, items, { missing: "deleted" });';
  assert.match(checkSource("sync/NewKind.js", code)[0], /missing record as a deleted one/u);
  assert.equal(found("services/AccountSyncService.js", code), 1);
  assert.deepEqual(checkSource("sync/NewKind.js", `// ${code}`), []);
});
