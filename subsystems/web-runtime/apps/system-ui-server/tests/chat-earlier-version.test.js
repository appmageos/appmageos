// The update from 0.3.0, and 0.3.0 started again on the changed database (Chat usage.md, Behaviour > After an update).
// 0.3.0 sends what is in chat_mutations with operation 'send' by itself, and shows a message's state from
// messages.local_state, where every word it doesn't know reads "Sent".
import test from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import path from "node:path";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { keptCopyPath } from "../src/server/database/changeOnce.js";
import { withChat, until, NOT_CONNECTED, ANN, BEN } from "./helpers/chat-service.js";

const SENT_BY_030 = "SELECT COUNT(*) AS n FROM chat_mutations WHERE operation = 'send' AND state IN ('pending', 'retry', 'processing', 'sending')";
const send = (service, conversationId, text) => service.sendMessage({ conversationId, text, sendKey: text });
const states = async (db) => Object.fromEntries((await db.all("SELECT p.text_content AS t, o.state AS s FROM chat_outbox o JOIN message_parts p ON p.message_id = o.message_id")).map((r) => [r.t, r.s]));

/** What 0.3.0 writes when a person sends something in it. */
async function sentBy030(db, conversationId, text, { state = "completed", at = new Date().toISOString() } = {}) {
  const id = `old-${text}`, local = state === "completed" ? "sent" : "sending";
  await db.batch([
    { type: "run", sql: "INSERT INTO messages (id, conversation_id, provider_message_id, is_from_self, local_state, sent_at, received_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)", params: [id, conversationId, `P-${text}`, local, at, at, at, at] },
    { type: "run", sql: "INSERT INTO message_parts (id, message_id, ordinal, kind, text_content) VALUES (?, ?, 0, 'text', ?)", params: [`part-${text}`, id, text] },
    { type: "run", sql: "INSERT INTO chat_outbox (id, conversation_id, source_id, message_id, payload_json, state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'wa_1', ?, '{}', ?, ?, ?, ?)", params: [`o-${text}`, conversationId, id, state === "completed" ? "sent" : "queued", id, at, at] },
    { type: "run", sql: "INSERT INTO chat_mutations (id, conversation_id, message_id, operation, payload_json, state, attempt_count, last_error, created_at, updated_at) VALUES (?, ?, ?, 'send', '{}', ?, 1, ?, ?, ?)", params: [`x-${text}`, conversationId, id, state, state === "retry" ? NOT_CONNECTED : null, at, at] }
  ]);
}

/** The database as 0.3.0 leaves it: without this version's columns and number. */
const as030 = (db) => db.exec(`DROP INDEX IF EXISTS idx_outbox_message; PRAGMA user_version = 0;
  ALTER TABLE conversations DROP COLUMN merged_into; ALTER TABLE chat_drafts DROP COLUMN revision;
  ALTER TABLE chat_outbox DROP COLUMN attempt_id; ALTER TABLE chat_outbox DROP COLUMN error_code; ALTER TABLE chat_outbox DROP COLUMN error_detail;`);

test("U1: waiting, failed and perhaps arrived messages give 0.3.0 nothing to send, and it doesn't show them as sent", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben");
  home.wa.fail = NOT_CONNECTED; await send(service, ann.id, "waits");
  home.wa.fail = "socket closed"; home.connected();
  await send(service, ben.id, "perhaps");
  const db = service.storage.sqliteDb;
  await until(async () => (await states(db)).perhaps === "uncertain", "the attempt to end");
  assert.equal((await db.get(SENT_BY_030)).n, 0);
  const shown = await db.all("SELECT DISTINCT local_state AS s FROM messages");
  assert.ok(shown.every(({ s }) => ["queued", "sending", "failed"].includes(s)), JSON.stringify(shown));
  const [message] = await service.storage.getMessages(ben.id, { limit: 5 });
  assert.equal(message.localState, "uncertain", "this version still knows the exact state");
}));

test("U2: 0.3.0 ran in between: nothing is sent twice, and what waited there asks the person first", () => withChat(async (home) => {
  let service = await home.start();
  const ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben");
  home.wa.fail = NOT_CONNECTED;
  await send(service, ann.id, "A waits"); await send(service, ann.id, "A echoed"); await send(service, ben.id, "B waits");
  const db = service.storage.sqliteDb;
  await new Promise((r) => setTimeout(r, 20));
  await db.run("UPDATE messages SET local_state = 'delivered' WHERE id IN (SELECT message_id FROM message_parts WHERE text_content = 'A echoed')");
  await sentBy030(db, ann.id, "typed in 030"); await sentBy030(db, ann.id, "stuck in 030", { state: "retry" });
  await home.crash(service); home.wa.fail = null;
  service = await home.start(); home.connected();
  await until(() => home.wa.sent.length, "Ben's message");
  await service.outbox.settle(200);
  assert.deepEqual(home.wa.sent.map((m) => m.text), ["B waits"]);
  assert.deepEqual(await states(service.storage.sqliteDb), { "A waits": "failed", "stuck in 030": "failed" });
}));

test("U3: the update keeps one whole copy from before, and happens completely or not at all", () => withChat(async (home) => {
  let service = await home.start();
  const ann = await home.chat(service);
  await sentBy030(service.storage.sqliteDb, ann.id, "stuck", { state: "retry" });
  await service.storage.saveDraft(ann.id, "half written", null, []);
  await as030(service.storage.sqliteDb);
  await home.crash(service);
  const full = new ChatStorage({ baseDir: home.dir, changeOptions: { freeBytes: async () => 0 } });
  const waits = (error) => error.code === "WAITS_TO_OPEN" && error.details.reason === "NO_SPACE" && /^Chat is waiting for free space\./u.test(error.message);
  await assert.rejects(full.init(), waits);
  await assert.rejects(full.init(), waits, "asked again it tries again");
  full.sqliteDb.changeOptions = {};
  await full.init();
  assert.equal((await full.getDraft(ann.id)).text, "half written");
  assert.deepEqual(await states(full.sqliteDb), { stuck: "failed" });
  assert.equal((await full.sqliteDb.get(SENT_BY_030)).n, 0);
  await full.sqliteDb.close();
  const copy = keptCopyPath(path.join(home.dir, "chat.db"));
  assert.equal((await stat(copy)).mode & 0o777, 0o600);
}));

test("U4: joining two conversations of one person happens completely or not at all", () => withChat(async (home) => {
  const service = await home.start(), db = service.storage.sqliteDb;
  const ann = await home.chat(service), dead = await home.chat(service, "dead", "Ann");
  await sentBy030(db, dead.id, "in the old one"); await service.storage.saveDraft(dead.id, "half", null, []);
  const batch = db.batch;
  db.batch = async (steps) => batch.call(db, [...steps, { type: "run", sql: "INSERT INTO no_such_table VALUES (1)", params: [] }]);
  await assert.rejects(service.storage.mergeConversations(ann.id, dead.id));
  db.batch = batch;
  assert.equal((await service.storage.getMessages(dead.id, { limit: 5 })).length, 1);
  assert.equal((await service.storage.getDraft(dead.id)).text, "half");
  await service.storage.mergeConversations(ann.id, dead.id);
  assert.equal((await service.storage.getMessages(ann.id, { limit: 5 })).length, 1);
  assert.equal((await service.storage.getDraft(ann.id)).text, "half");
}));
