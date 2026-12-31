// Chat usage.md, "Behaviour > Search" (F1). Found 2026-12-22: every letter that isn't English was taken out of a search,
// so a Tamil, Hindi or Arabic word found nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { withChat, BEN } from "./helpers/chat-service.js";

const say = (service, id, conversationId, text, minute = 0) => service.storage.saveMessage({ id, conversationId, providerMessageId: `P-${id}`, isFromSelf: false, senderName: "Ann", sentAt: new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString() }, [{ kind: "text", textContent: text }]);

test("F1: a word is found in every script, by its start, and not by another word with the same letters", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  const texts = { en: "The trip is on Friday, don't forget", ta: "\u0ba8\u0bbe\u0bb3\u0bc8 \u0b9a\u0bc6\u0ba9\u0bcd\u0ba9\u0bc8 \u0baa\u0baf\u0ba3\u0bae\u0bcd", ta2: "\u0b9a\u0bbf\u0ba9\u0bcd\u0ba9 \u0baa\u0bc8", hi: "\u0915\u0932 \u0926\u093f\u0932\u094d\u0932\u0940 \u091c\u093e\u0928\u093e \u0939\u0948", ar: "\u0627\u0644\u0631\u062d\u0644\u0629 \u063a\u062f\u0627" };
  for (const [id, text] of Object.entries(texts)) await say(service, id, ann.id, text);
  const found = async (query) => (await service.storage.searchMessages(query)).map((m) => m.messageId);
  assert.deepEqual(await found("fri"), ["en"]);
  assert.deepEqual(await found("trip (friday) AND\""), []);
  assert.deepEqual(await found("trip, friday!"), ["en"]);
  assert.deepEqual(await found("don't"), ["en"]);
  assert.deepEqual(await found("\u0b9a\u0bc6\u0ba9\u0bcd"), ["ta"]);
  assert.deepEqual(await found("\u0926\u093f\u0932\u094d\u0932\u0940"), ["hi"]);
  assert.deepEqual(await found("\u0627\u0644\u0631\u062d\u0644\u0629"), ["ar"]);
  assert.deepEqual(await found("?!"), []);
}));

test("F1: a message of two chats that became one is found in the one that is there", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), old = await home.chat(service, BEN, "Old");
  await say(service, "m1", old.id, "blue lamp");
  await service.storage.mergeConversations(ann.id, old.id);
  const [hit] = await service.storage.searchMessages("lamp");
  assert.deepEqual([hit.conversationId, hit.conversationTitle], [ann.id, "Ann"]);
}));

test("F2: from a message on there is no gap up to the newest, and a little before it", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), other = await home.chat(service, BEN, "Ben");
  for (let i = 0; i < 40; i += 1) await say(service, `m${i}`, ann.id, `text ${i}`, i);
  await say(service, "x", other.id, "elsewhere");
  const from = async (id) => (await service.getMessages(ann.id, { fromMessageId: id })).map((m) => m.id);
  assert.deepEqual(await from("m30"), Array.from({ length: 30 }, (_, i) => `m${i + 10}`));
  assert.deepEqual(await from("x"), []);
  const most = ChatStorage.MOST_FROM_ONE; ChatStorage.MOST_FROM_ONE = 5;
  try { assert.deepEqual([(await from("m0")).length, (await from("m35")).length], [0, 25]); } finally { ChatStorage.MOST_FROM_ONE = most; }
}));
