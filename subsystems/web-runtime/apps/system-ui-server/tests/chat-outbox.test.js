// Chat usage.md, "Behaviour > Sending" (S1-S7). Found 2026-12-22: a failed send kept its clock and was repeated without
// end, one in doubt was shown as sent, a second press sent twice, and two files at once never went.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, rm } from "node:fs/promises";
import path from "node:path";
import { withChat, until, ANN, BEN, NOT_CONNECTED } from "./helpers/chat-service.js";
import { chatSendFailure } from "../src/server/chat/ChatOutbox.js";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";

const send = (service, conv, text, more = {}) => service.sendMessage({ conversationId: conv.id, text, ...more });

test("S1-S3: a message goes to its conversation's address, under the id it was stored with, and is then sent", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const res = await send(service, ann, "Hello");
  assert.equal(res.success, true);
  assert.deepEqual(home.wa.sent.map(({ conversationId, text, messageId }) => ({ conversationId, text, messageId })), [{ conversationId: ANN, text: "Hello", messageId: res.providerMessageId }]);
  assert.deepEqual(home.states(res.id), ["waiting", "sending", "sent"]);
  assert.deepEqual(await service.getUnsentMessages(), []);
}));

test("S4: without a connection it waits, says so, and goes once when the connection is back", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  home.wa.fail = NOT_CONNECTED;
  const res = await send(service, ann, "Later");
  assert.deepEqual([res.success, res.queued, res.outbox.status, res.reason.code], [false, true, "waiting", "OFFLINE"]);
  assert.equal(home.states(res.id).at(-1), "waiting");
  home.wa.fail = null;
  home.connected(); home.connected();
  await until(async () => (await service.getMessage(res.id)).localState === "sent", "the message to go");
  assert.equal(home.wa.sent.length, 1);
}));

test("S2: one press sends once: the same key again, two windows at the same time, a retry while it goes out", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  let open; home.wa.gate = new Promise((r) => { open = r; });
  const both = Promise.all([send(service, ann, "Once", { sendKey: "press-0001" }), send(service, ann, "Once", { sendKey: "press-0001" })]);
  const id = (await until(async () => (await service.getUnsentMessages())[0], "the message")).id;
  await until(() => home.wa.tried === 1, "the attempt");
  const retry = service.retryMessage(id);
  open();
  const [a, b] = await both; await retry;
  assert.deepEqual([a.id, a.success, b.id, b.success], [id, true, id, true]);
  const later = await send(service, ann, "Once", { sendKey: "press-0001" });
  assert.equal(later.id, id);
  assert.equal(home.wa.sent.length, 1);
  assert.equal((await service.getMessages(ann.id)).length, 1);
}));

test("S6: a break while sending leaves it in doubt; nothing repeats it, the person may, and under the same id", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  home.wa.fail = "Connection Closed";
  const res = await send(service, ann, "Hm");
  assert.deepEqual([res.success, res.outbox.status, res.reason.code], [false, "uncertain", "UNKNOWN"]);
  home.wa.fail = null;
  home.connected(); await service.outbox.flush({ now: true });
  assert.equal(home.wa.tried, 1, "it was repeated by itself");
  assert.equal((await service.retryMessage(res.id)).code, "MAY_HAVE_ARRIVED");
  assert.equal((await service.retryMessage(res.id, { sendAgain: true })).success, true);
  assert.equal(home.wa.sent[0].messageId, res.providerMessageId);
}));

test("S6: the person knows it arrived, or the service's own echo or receipt says so", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  home.wa.fail = "Connection Closed";
  const [one, two, three] = [await send(service, ann, "1"), await send(service, ann, "2"), await send(service, ann, "3")];
  assert.equal((await service.markMessageSent(one.id)).success, true);
  await service.ingestRawChat("wa_1", { providerMessageId: two.providerMessageId, providerConversationId: "998877@lid", isFromSelf: true, text: "2", timestamp: new Date().toISOString() });
  await service.handleMessageStatusUpdated("wa_1", { providerMessageId: three.providerMessageId, status: "delivered" });
  assert.deepEqual((await service.getMessages(ann.id)).map((m) => [m.localState, m.outbox]), [["sent", null], ["sent", null], ["delivered", null]]);
  assert.equal((await service.getConversations()).length, 1, "the echo under the other address opened a second conversation");
}));

test("S6: a message being sent when the session ended is in doubt after the restart, a waiting one goes", () => withChat(async (home) => {
  let service = await home.start(); const ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben");
  home.wa.gate = new Promise(() => {});
  void send(service, ann, "Halfway").catch(() => {}); // nobody hears its answer: the session ends under it
  await until(() => home.wa.tried === 1, "the attempt");
  home.wa.gate = null; home.wa.fail = NOT_CONNECTED;
  await send(service, ben, "Waiting");
  await home.crash(service);
  home.wa.fail = null;
  service = await home.start(); home.connected();
  await until(() => home.wa.sent.length === 1, "the waiting message");
  assert.equal(home.wa.sent[0].text, "Waiting");
  assert.deepEqual((await service.getUnsentMessages()).map((m) => [m.text, m.outbox.status, m.localState]), [["Halfway", "uncertain", "uncertain"]]);
}));

for (const swallowed of [false, true]) test(`S2, S6: two messages written offline in one conversation both go after a restart, once each${swallowed ? ", also when one was stored as received" : ""}`, () => withChat(async (home) => {
  let service = await home.start(); const ann = await home.chat(service);
  home.wa.fail = NOT_CONNECTED;
  await send(service, ann, "one"); await send(service, ann, "two");
  const waiting = async () => (await service.getUnsentMessages()).map((m) => [m.text, m.outbox.status, m.localState]).sort();
  assert.deepEqual(await waiting(), [["one", "waiting", "waiting"], ["two", "waiting", "waiting"]]);
  assert.deepEqual((await service.storage.sqliteDb.all("SELECT DISTINCT local_state FROM messages")).map((m) => m.local_state), ["queued"], "what 0.3.0 reads: still on its way");
  if (swallowed) await service.storage.sqliteDb.run("UPDATE messages SET local_state = 'received' WHERE id IN (SELECT message_id FROM chat_outbox ORDER BY created_at DESC, rowid DESC LIMIT 1)");
  await home.crash(service);
  service = await home.start();
  assert.deepEqual(await waiting(), [["one", "waiting", "waiting"], ["two", "waiting", "waiting"]]);
  home.wa.fail = null; home.connected(); home.connected();
  await until(() => home.wa.sent.length === 2, "both messages");
  await service.outbox.flush({ now: true });
  assert.deepEqual(home.wa.sent.map((m) => m.text), ["one", "two"]);
  await until(async () => !(await service.getUnsentMessages()).length, "nothing left to send");
}));

test("S2: messages of one conversation keep their order; another conversation does not wait for them", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben");
  home.wa.fail = NOT_CONNECTED;
  await send(service, ann, "first"); await send(service, ann, "second");
  home.wa.fail = null;
  await send(service, ben, "other");
  await service.outbox.flush({ now: true });
  assert.deepEqual(home.wa.sent.map((s) => s.text), ["other", "first", "second"]);
}));

test("S2: a pin or a read mark that can't be made does not hold up a message", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.setConversationPinned(ann.id, true);
  assert.equal((await send(service, ann, "Go")).success, true);
}));

test("S3: a mark never goes back, and a status of another account's message changes nothing", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const res = await send(service, ann, "Hello");
  const says = async (status, account = "wa_1") => { await service.handleMessageStatusUpdated(account, { providerMessageId: res.providerMessageId, status }); return (await service.getMessage(res.id)).localState; };
  assert.equal(await says("read"), "read");
  assert.equal(await says("delivered"), "read");
  await service.ingestRawChat("wa_1", { providerMessageId: res.providerMessageId, providerConversationId: ANN, isFromSelf: true, text: "Hello", timestamp: new Date().toISOString() });
  assert.equal((await service.getMessage(res.id)).localState, "read");
  assert.equal(await says("failed"), "read");
}));

test("S5: a message the service refuses says so; edited and sent again it goes as a new one, and the person is told", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const res = await send(service, ann, "Helo");
  const [event] = new WhatsAppBridgeEngine({ accountId: "t" }).messageUpdateEvents({ key: { remoteJid: ANN, id: res.providerMessageId, fromMe: true }, update: { status: 0 } });
  await service.handleMessageStatusUpdated("wa_1", event.data);
  const refused = await service.getMessage(res.id);
  assert.deepEqual([refused.localState, refused.outbox.status, refused.outbox.reason.code], ["failed", "failed", "REJECTED"]);
  await until(() => home.notices.length === 1, "the notice");
  assert.equal((await service.editMessage(res.id, "Hello")).text, "Hello");
  assert.equal((await service.retryMessage(res.id)).success, true);
  assert.deepEqual(home.wa.sent.map((s) => s.text), ["Helo", "Hello"]);
  assert.notEqual(home.wa.sent[1].messageId, home.wa.sent[0].messageId);
  assert.equal((await service.getMessages(ann.id)).length, 1);
}));

test("S5: a message taken back reaches nobody; one being sent can't be taken back or changed", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  home.wa.fail = NOT_CONNECTED;
  const res = await send(service, ann, "Oops");
  assert.equal((await service.deleteMessage(res.id)).success, true);
  home.wa.fail = null;
  let open; home.wa.gate = new Promise((r) => { open = r; });
  const going = send(service, ann, "Going");
  await until(() => home.wa.tried === 2, "the attempt");
  const [now] = await service.getUnsentMessages();
  assert.equal((await service.deleteMessage(now.id)).code, "BEING_SENT");
  assert.equal((await service.editMessage(now.id, "Changed")).code, "BEING_SENT");
  open(); await going;
  assert.deepEqual(home.wa.sent.map((s) => s.text), ["Going"]);
  assert.deepEqual((await service.getMessages(ann.id)).map((m) => m.text), ["Going"]);
}));

test("S7: several files go as several messages, in order, the text with the first", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const files = [];
  for (const name of ["a.png", "b.pdf", "c.png"]) files.push({ filePath: await home.file(name), mimeType: name.endsWith("png") ? "image/png" : "application/pdf" });
  const res = await send(service, ann, "Look", { media: files });
  assert.equal(res.success, true);
  assert.equal(res.messages.length, 3);
  assert.deepEqual(home.wa.sent.map((s) => [s.type, s.fileName, s.caption]), [["image", "a.png", "Look"], ["document", "b.pdf", ""], ["image", "c.png", ""]]);
  assert.equal(new Set(home.wa.sent.map((s) => s.messageId)).size, 3);
  assert.deepEqual((await service.getMessages(ann.id)).map((m) => [m.parts.at(-1).metadata.filename, m.localState]), [["a.png", "sent"], ["b.pdf", "sent"], ["c.png", "sent"]]);
}));

test("S7: the text of a sound, or of an answer, goes first as its own message", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await send(service, ann, "Listen", { media: [{ filePath: await home.file("a.mp3"), mimeType: "audio/mpeg" }] });
  const before = await send(service, ann, "Question?");
  await send(service, ann, "Answer", { replyToId: before.id, media: [{ filePath: await home.file("b.png"), mimeType: "image/png" }] });
  assert.deepEqual(home.wa.sent.map((s) => [s.kind, s.text ?? s.caption, s.quotedMessageId ?? null]),
    [["text", "Listen", null], ["media", "", null], ["text", "Question?", null], ["text", "Answer", before.providerMessageId], ["media", "", null]]);
}));

test("S1: a file that can't be read is named and nothing goes; the original may be gone once it was attached", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const good = { filePath: await home.file("good.png"), mimeType: "image/png" };
  const res = await send(service, ann, "Two", { media: [good, { filePath: path.join(home.dir, "gone.png"), mimeType: "image/png" }] });
  assert.deepEqual([res.success, res.code, res.values.file], [false, "FILE_UNREADABLE", "gone.png"]);
  assert.deepEqual([home.wa.tried, (await service.getMessages(ann.id)).length], [0, 0]);
  home.wa.fail = NOT_CONNECTED;
  const waiting = await send(service, ann, "One", { media: [good] });
  await rm(good.filePath);
  home.wa.fail = null;
  assert.equal((await service.retryMessage(waiting.id)).success, true);
}));

test("S1: when the message can't be stored nothing is sent, also when only the outbox part fails", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.storage.sqliteDb.exec("CREATE TRIGGER full BEFORE INSERT ON chat_outbox BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
  const res = await send(service, ann, "Never");
  assert.deepEqual([res.success, res.code], [false, "NOT_STORED"]);
  assert.deepEqual([home.wa.tried, (await service.getMessages(ann.id)).length], [0, 0]);
  await service.storage.sqliteDb.exec("DROP TRIGGER full;");
  await chmod(service.blobStore.blobsDir, 0o500);
  const file = await send(service, ann, "File", { media: [{ filePath: await home.file("x.png", "x-content"), mimeType: "image/png" }] });
  await chmod(service.blobStore.blobsDir, 0o700);
  if (process.getuid() !== 0) assert.equal(file.code, "NOT_STORED");
}));

test("sends left by an earlier version are not repeated by themselves", () => withChat(async (home) => {
  let service = await home.start(); const ann = await home.chat(service), db = service.storage.sqliteDb;
  const old = async (id, state, attempts, error, localState, parts = [{ kind: "text", textContent: id }]) => {
    const now = new Date().toISOString();
    await service.storage.saveMessage({ id, conversationId: ann.id, providerMessageId: `P-${id}`, isFromSelf: true, localState, sentAt: now }, parts);
    await db.run("INSERT INTO chat_outbox (id, conversation_id, source_id, message_id, provider_send_id, payload_json, state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'wa_1', ?, ?, '{}', ?, ?, ?, ?)", [`o-${id}`, ann.id, id, `P-${id}`, state === "completed" ? "sent" : "queued", id, now, now]);
    await db.run("INSERT INTO chat_mutations (id, conversation_id, message_id, operation, payload_json, state, attempt_count, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, ?, 'send', '{}', ?, ?, ?, ?, ?, ?)", [`m-${id}`, ann.id, id, state, attempts, now, error, now, now]);
  };
  await old("never", "pending", 0, null, "sending");
  await old("offline", "retry", 3, NOT_CONNECTED, "failed");
  await old("broken", "retry", 1, "Connection Closed", "failed");
  await old("halfway", "processing", 1, null, "sending");
  await old("done", "completed", 1, null, "read");
  await old("files", "retry", 9, "WhatsApp multi-attachment sends are not implemented safely", "failed", [{ kind: "image", blobId: "a" }, { kind: "image", blobId: "b" }]);
  await home.crash(service);
  service = await home.start();
  await service.outbox.flush({ now: true });
  const after = Object.fromEntries((await service.getMessages(ann.id)).map((m) => [m.id, m.outbox ? [m.outbox.status, m.outbox.reason.code] : m.localState]));
  assert.deepEqual(after, { never: ["failed", "EARLIER_VERSION"], offline: ["failed", "EARLIER_VERSION"], broken: ["uncertain", "UNKNOWN"], halfway: ["uncertain", "UNKNOWN"], done: "read", files: ["failed", "EARLIER_FILES"] });
  assert.equal(home.wa.tried, 0);
}));

test("a full resync keeps what only exists here: unsent messages and half-written ones", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben"), other = await home.chat(service, "15550003333@s.whatsapp.net", "Cy");
  await send(service, ann, "old");
  await send(service, other, "synced");
  home.wa.fail = NOT_CONNECTED;
  await send(service, ann, "not sent yet");
  await service.saveDraft(ben.id, "half a");
  await service.resyncSourceFromStart("wa_1");
  assert.deepEqual((await service.getMessages(ann.id)).map((m) => m.text), ["not sent yet"]);
  assert.equal((await service.getDraft(ben.id)).text, "half a");
  assert.equal(await service.getConversation(other.id), null);
}));

test("what an error of the bridge means", () => {
  const status = (message) => chatSendFailure(new Error(message)).status;
  assert.deepEqual([NOT_CONNECTED, "Cannot reach WhatsApp daemon for method sendMessage", "Connection Closed", "Timed Out", "anything else"].map(status), ["waiting", "waiting", "uncertain", "uncertain", "uncertain"]);
  assert.equal(status("Media file not found: /x"), "failed");
});
