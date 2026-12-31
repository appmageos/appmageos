// Chat usage.md D8, L2, E1: a change of a chat or message that can't be made is refused with a reason and changes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { withChat, BEN } from "./helpers/chat-service.js";

async function two(home) {
  const service = await home.start(), ann = await home.chat(service), ben = await home.chat(service, BEN, "Ben"), told = [];
  service.mutationEngine.enqueueMutation = async (id, operation) => { told.push([id, operation]); return {}; };
  const add = (id, isFromSelf, parts, conv = ann) => service.storage.saveMessage({ id, conversationId: conv.id, providerMessageId: `P-${id}`, isFromSelf, localState: "sent", sentAt: new Date().toISOString() }, parts);
  await add("theirs", false, [{ kind: "text", textContent: "their words" }]);
  await add("mine", true, [{ kind: "text", textContent: "my words" }]);
  return { service, ann, ben, told, add };
}

test("only one's own message can be edited, and not to nothing", () => withChat(async (home) => {
  const { service, told } = await two(home);
  assert.equal((await service.editMessage("theirs", "other words")).code, "NOT_YOURS");
  assert.equal((await service.getMessage("theirs")).text, "their words");
  assert.equal((await service.editMessage("mine", "  ")).code, "EMPTY");
  assert.equal((await service.editMessage("none", "x")).code, "NOT_FOUND");
  assert.equal((await service.getMessage("mine")).text, "my words");
  assert.deepEqual(told, []);
  assert.equal((await service.editMessage("mine", "new words")).text, "new words");
  await service.deleteMessage("mine");
  assert.equal((await service.editMessage("mine", "again")).code, "DELETED");
}));

test("a message is pinned only in its own chat", () => withChat(async (home) => {
  const { service, ann, ben, told } = await two(home);
  assert.equal((await service.pinMessage(ben.id, "theirs")).code, "NOT_FOUND");
  assert.deepEqual(await service.getPinnedMessages(ben.id), []);
  assert.deepEqual(told, []);
  assert.equal((await service.pinMessage(ann.id, "theirs")).success, true);
  assert.deepEqual((await service.getPinnedMessages(ann.id)).map((p) => p.messageId), ["theirs"]);
  assert.equal((await service.unpinMessage(ann.id, "theirs")).success, true);
  await service.deleteMessage("mine");
  assert.equal((await service.pinMessage(ann.id, "mine")).code, "DELETED");
  assert.deepEqual(await service.getPinnedMessages(ann.id), []);
}));

test("an id of a chat that became part of another one names that other one", () => withChat(async (home) => {
  const { service, ann, ben } = await two(home);
  await service.storage.mergeConversations(ann.id, ben.id);
  assert.equal((await service.getConversation(ben.id)).id, ann.id);
  assert.equal((await service.getConversation(ann.id)).id, ann.id);
}));

test("a chat that is not here is refused and nothing is sent about it", () => withChat(async (home) => {
  const { service, told } = await two(home);
  for (const [name, ...more] of [["setConversationPinned", true], ["setConversationArchived", true], ["setConversationBlocked", true], ["markConversationRead"], ["unpinMessage", "theirs"]]) {
    const answer = await service[name]("no-such-chat", ...more);
    assert.deepEqual([name, answer.success, answer.code], [name, false, "NOT_FOUND"]);
  }
  assert.deepEqual(told, []);
}));

test("reacting needs a message that others have, and only a reaction that is there is taken back", () => withChat(async (home) => {
  const { service, told } = await two(home);
  assert.equal((await service.addReaction("none", "👍")).code, "NOT_FOUND");
  assert.equal((await service.removeReaction("theirs", "👍")).code, "NOT_FOUND");
  assert.deepEqual(told, []);
  assert.equal((await service.addReaction("theirs", "👍")).success, true);
  assert.equal((await service.removeReaction("theirs", "👍")).success, true);
  assert.deepEqual((await service.getMessage("theirs")).reactions, []);
}));

test("a caption is there once, and an edit changes that one", () => withChat(async (home) => {
  const { service, ann, add } = await two(home);
  const got = await service.ingestRawChat("wa_1", { providerConversationId: ann.providerConversationId, providerMessageId: "PIC", text: "the sea", mediaType: "image", senderId: ann.providerConversationId, timestamp: new Date().toISOString() });
  const words = async (id) => (await service.getMessage(id)).parts.map((p) => [p.kind, p.textContent]);
  assert.deepEqual(await words(got.id), [["text", "the sea"], ["image", null]]);
  // As older versions stored it, and as one with the caption only at the photo.
  await add("old", true, [{ kind: "text", textContent: "a hill" }, { kind: "image", textContent: "a hill" }]);
  assert.deepEqual(await words("old"), [["text", "a hill"], ["image", null]]);
  await service.editMessage("old", "a mountain");
  assert.deepEqual(await words("old"), [["text", "a mountain"], ["image", null]]);
  await add("photo", true, [{ kind: "image", textContent: "a lake" }]);
  await service.editMessage("photo", "a river");
  assert.deepEqual(await words("photo"), [["image", "a river"]]);
  await add("bill", true, [{ kind: "document", textContent: "the bill", metadata: { originalFilename: "december.pdf" } }]);
  assert.equal((await service.searchChat("december")).length, 1);
  await service.editMessage("bill", "the last bill");
  assert.equal((await service.searchChat("december")).length, 1, "still found by its file name");
}));

test("archive, pin and block hold here and are told to the account; a group can't be blocked", () => withChat(async (home) => {
  const { service, ann, told } = await two(home);
  for (const [name, field, operation] of [["setConversationArchived", "isArchived", "archive"], ["setConversationPinned", "isPinned", "pin"], ["setConversationBlocked", "isBlocked", "block"]]) for (const on of [true, false]) {
    told.length = 0;
    await service[name](ann.id, on);
    assert.equal(Boolean((await service.getConversation(ann.id))[field]), on, `${name} ${on}`);
    assert.equal(told.length, 1, operation);
  }
  const group = await service.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: "120363000000000009@g.us", kind: "group", title: "Family" });
  assert.equal((await service.setConversationBlocked(group.id, true)).code, "NOT_DIRECT");
}));
