// Chat usage.md, "Behaviour > Sending" S11: a change that never arrives. Found 2026-12-22: "delete for everyone" was
// shown as done and tried for ever while the others still saw the message, and it held every later change back.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { withChat, until, NOT_CONNECTED } from "./helpers/chat-service.js";

async function sentMessage(home) {
  const service = await home.start(), ann = await home.chat(service);
  service.mutationEngine.retryMs = 1;
  await service.storage.saveMessage({ id: "m1", conversationId: ann.id, providerMessageId: "P1", isFromSelf: true, localState: "sent", sentAt: new Date().toISOString() }, [{ kind: "text", textContent: "hello" }]);
  return { service, ann };
}

test("S11: a delete the chat service keeps refusing shows the message again and tells the person; what comes after goes on", () => withChat(async (home) => {
  const { service, ann } = await sentMessage(home), edits = [];
  Object.assign(home.wa.manager, { deleteMessage: async () => { throw new Error("not allowed"); }, editMessage: async (_id, p) => { edits.push(p.text); } });
  assert.ok((await service.deleteMessage("m1")).deletedAt);
  await service.storage.saveMessage({ id: "m2", conversationId: ann.id, providerMessageId: "P2", isFromSelf: true, localState: "sent", sentAt: new Date().toISOString() }, [{ kind: "text", textContent: "bye" }]);
  await service.editMessage("m2", "bye now");
  await until(() => home.notices.length, "the notice");
  assert.equal((await service.getMessage("m1")).deletedAt, null);
  assert.match(home.notices[0].body, /could not be deleted for everyone/u);
  await until(() => edits.length, "the change after it");
  assert.equal(home.notices.length, 1);
}));

test("S11: without a connection it waits and is not given up", () => withChat(async (home) => {
  const { service } = await sentMessage(home); let tries = 0;
  home.wa.manager.deleteMessage = async () => { tries += 1; if (tries < 11) throw new Error(NOT_CONNECTED); };
  service.mutationEngine.retryMs = 0.01;
  await service.deleteMessage("m1");
  await until(() => tries === 11, "the delete to go");
  assert.ok((await service.getMessage("m1")).deletedAt);
  assert.equal(home.notices.length, 0);
}));

test("C2: one person has one reaction on a message, also after choosing another one", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.storage.saveMessage({ id: "r1", conversationId: ann.id, providerMessageId: "PR1", isFromSelf: false }, [{ kind: "text", textContent: "hi" }]);
  for (const [who, reaction] of [["me", "👍"], ["me", "👍"], ["me", "❤️"], ["ann", "👍"]]) await service.storage.addReaction({ messageId: "r1", identityId: who, reaction });
  assert.deepEqual((await service.storage.getMessage("r1")).reactions.map((r) => [r.identityId, r.reaction]).sort(), [["ann", "👍"], ["me", "❤️"]]);
}));

test("S7: a file sent as an answer is not shown as carrying the quote WhatsApp leaves out", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.storage.saveMessage({ id: "q1", conversationId: ann.id, providerMessageId: "PQ1", isFromSelf: false }, [{ kind: "text", textContent: "which one?" }]);
  await service.sendMessage({ conversationId: ann.id, media: [{ filePath: await home.file("a.txt"), filename: "a.txt" }], replyToId: "q1" });
  assert.deepEqual((await service.getMessages(ann.id)).filter((m) => m.isFromSelf).map((m) => m.replyToMessageId), [null]);
}));

test("S7: a file named by its path is the one that goes, as it was when Send was pressed, whatever else is given", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  service.toVoiceNote = async (bytes) => bytes;
  const other = await service.saveVoiceNote({ data: Buffer.from("another file").toString("base64") });
  const named = await home.file("named.txt", "approved");
  home.wa.fail = NOT_CONNECTED;
  await service.sendMessage({ conversationId: ann.id, media: [{ filePath: named, filename: "named.txt", blobId: other.file.blobId }] });
  await writeFile(named, "swapped");
  home.wa.fail = null; home.connected();
  await until(() => home.wa.sent.length === 1);
  assert.notEqual(home.wa.sent[0].filePath, named);
  assert.equal(await readFile(home.wa.sent[0].filePath, "utf8"), "approved");
}));
