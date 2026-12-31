// What is written in a conversation and not sent yet is kept with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { AssistantDrafts } from "../src/server/ai/memory/AssistantDrafts.js";

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-drafts-"));
function open(dir = folder()) {
  const store = new SqliteThreadStore(dir);
  return { dir, store, drafts: new AssistantDrafts({ store }) };
}
const listed = async (store) => (await store.listThreadPage({})).threads.map((t) => [t.threadId, t.draft]);

test("text and files are there after a restart, and a chat that was never sent is listed", async () => {
  const { dir, drafts } = open();
  const saved = await drafts.save({ threadId: "t1", text: "Dear all,", files: ["/home/u/plan.pdf"], revision: 0 });
  const again = open(dir);
  assert.deepEqual(await again.drafts.get("t1"), { text: "Dear all,", files: ["/home/u/plan.pdf"], held: [], revision: saved.revision });
  assert.deepEqual(await listed(again.store), [["t1", "Dear all,"]]);
  await again.drafts.save({ threadId: "t1", text: "", files: [], revision: saved.revision });
  assert.deepEqual(await listed(again.store), [], "nothing written and nothing sent: no conversation");
});

test("emptying the box of a conversation with messages keeps the conversation; deleting it deletes what was written", async () => {
  const { store, drafts } = open();
  await store.append("t1", [{ role: "user", content: "Hello" }]);
  const { revision } = await drafts.save({ threadId: "t1", text: "More", revision: 0 });
  await drafts.save({ threadId: "t1", text: "  ", revision });
  assert.deepEqual(await listed(store), [["t1", null]]);
  await drafts.save({ threadId: "t1", text: "More", revision: 0 });
  await store.deleteThread("t1");
  assert.equal((await drafts.get("t1")).text, "");
});

test("a save made from an older draft changes nothing and gets the stored one", async () => {
  const { drafts } = open();
  const first = await drafts.save({ threadId: "t1", text: "One", revision: 0 });
  const second = await drafts.save({ threadId: "t1", text: "One two", revision: first.revision });
  assert.ok(second.revision > first.revision);
  const late = await drafts.save({ threadId: "t1", text: "One three", revision: first.revision });
  assert.equal(late.conflict, true);
  assert.equal(late.draft.text, "One two");
  assert.equal((await drafts.get("t1")).text, "One two");
});

test("a message on its way is kept until the server has it", async () => {
  const { store, drafts } = open();
  const held = [{ messageId: "m-stored-1", text: "Stored", at: 1 }, { messageId: "m-waiting", text: "Waiting", at: 1 }, { messageId: "m-steered", text: "Joined the turn", at: 1 }, { messageId: "m-lost-01", text: "Lost", at: 1 }];
  await drafts.save({ threadId: "t1", text: "", held, revision: 0 });
  await store.append("t1", [{ role: "user", content: "Stored", messageId: "m-stored-1" }, { role: "user", content: "Joined the turn", steered: true }]);
  await store.inboxAdd("t1", { kind: "user", payload: { text: "Waiting", options: { messageId: "m-waiting" } } });
  const now = await drafts.get("t1");
  assert.deepEqual(now.held.map((m) => m.text), ["Lost"]);
  const saved = await drafts.save({ threadId: "t1", text: "", held, revision: now.revision });
  assert.deepEqual(saved.arrived, ["m-stored-1", "m-waiting", "m-steered"]);
  assert.equal(saved.preview, "Lost");
});

test("the same words sent earlier don't count as this message having arrived", async () => {
  const { store, drafts } = open();
  await store.append("t1", [{ role: "user", content: "yes", messageId: "m-earlier" }]);
  const saved = await drafts.save({ threadId: "t1", text: "", held: [{ messageId: "m-now-0001", text: "yes", at: Date.now() + 1000 }], revision: 0 });
  assert.deepEqual(saved.arrived, []);
});

test("a stated password is not stored in plain text", async () => {
  const { dir, store, drafts } = open();
  await drafts.save({ threadId: "t1", text: "my wifi password is Tr0ub4dor&3", files: [], held: [{ messageId: "m-held-001", text: "the password is Tr0ub4dor&3" }], revision: 0 });
  await store.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (const file of fs.readdirSync(path.join(dir, "ai-agent"))) assert.equal(fs.readFileSync(path.join(dir, "ai-agent", file)).includes("Tr0ub4dor"), false, file);
});
