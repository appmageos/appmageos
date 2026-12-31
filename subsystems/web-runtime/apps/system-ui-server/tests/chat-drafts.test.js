// Chat usage.md, "Behaviour > Writing" (S8, S9) on the session side. Found 2026-12-22: every send emptied the draft of
// its conversation, also one the person was still writing, and a merge of two conversations dropped what waited there.
import test from "node:test";
import assert from "node:assert/strict";
import { withChat, until, ANN, NOT_CONNECTED } from "./helpers/chat-service.js";

test("S9: a draft ends with the message it became and with no other", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const { revision } = await service.saveDraft(ann.id, "half-written");
  await service.sendMessage({ conversationId: ann.id, text: "from the Assistant" });
  assert.equal((await service.getDraft(ann.id)).text, "half-written");
  await service.sendMessage({ conversationId: ann.id, text: "half-written", draftRevision: revision });
  assert.equal(await service.getDraft(ann.id), null);
  assert.equal((await service.getConversation(ann.id)).draftExists, false);
}));

test("S9: a draft another window wrote since is not written over, and a send that is not stored keeps it", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const first = await service.saveDraft(ann.id, "A");
  const second = await service.saveDraft(ann.id, "A more", null, [], first.revision);
  const late = await service.saveDraft(ann.id, "B", null, [], first.revision);
  assert.deepEqual([late.conflict, late.draft.text, late.draft.revision], [true, "A more", second.revision]);
  await service.storage.sqliteDb.exec("CREATE TRIGGER full BEFORE INSERT ON chat_outbox BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
  assert.equal((await service.sendMessage({ conversationId: ann.id, text: "A more", draftRevision: second.revision })).code, "NOT_STORED");
  assert.equal((await service.getDraft(ann.id)).text, "A more");
}));

test("S8: when two conversations of a person become one, what waits and what is half-written go along", () => withChat(async (home) => {
  let service = await home.start(); const lid = await home.chat(service, "998877@lid"), ann = await home.chat(service);
  home.wa.fail = NOT_CONNECTED;
  await service.sendMessage({ conversationId: lid.id, text: "waiting" });
  await service.saveDraft(lid.id, "there"); await service.saveDraft(ann.id, "here");
  await service._merge(ann.id, lid.id);
  assert.deepEqual(home.events.filter(([e]) => e === "chat-conversation-deleted").map(([, p]) => p), [{ conversationId: lid.id, mergedInto: ann.id }]);
  assert.equal((await service.getDraft(lid.id)).text, "here\nthere", "the old id no longer leads to the draft");
  home.wa.fail = null; home.connected();
  await until(() => home.wa.sent.length === 1, "the waiting message");
  assert.equal((await service.sendMessage({ conversationId: lid.id, text: "to the old id" })).success, true);
  assert.deepEqual(home.wa.sent.map((s) => [s.conversationId, s.text]), [[ANN, "waiting"], [ANN, "to the old id"]]);
}));

test("S9: a chat deleted on the phone stays here while something is waiting or half-written in it", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.saveDraft(ann.id, "half");
  await service.handleChatDeleted("wa_1", { jid: ANN, conversationId: ANN, id: ANN });
  assert.equal(Boolean((await service.getConversation(ann.id)).localHidden), false);
}));
