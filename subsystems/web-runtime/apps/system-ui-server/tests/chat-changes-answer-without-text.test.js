// Only the methods for reading give what is written in a chat, and those say so.
// Every method of ChatRpc is called here, over a real store in which each text that somebody wrote is marked. A method
// that is new has no call below, and the test fails until it has one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CHAT_OUTBOX_REASONS } from "../src/server/chat/ChatOutbox.js";
import { withoutContent } from "../src/server/chat/WithoutContent.js";
import ChatRpc from "../src/server/rpc/ChatRpc.js";
import { ANN, withChat } from "./helpers/chat-service.js";

const MARK = "written-in-the-chat", GROUP = "120363000000000009@g.us";
const methods = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).sources.rpc.methods.filter((m) => m.id.startsWith("ChatRpc."));
const READING = methods.filter((m) => m.private).map((m) => m.id.slice(8));

/** A new chat with a message of the other person, one of one's own, one that waits and a draft: all marked. */
async function written(chat, home, n) {
  const address = `1202555${String(110 + n).padStart(4, "0")}@s.whatsapp.net`;
  const file = path.join(home.dir, `f${n}.txt`);
  await writeFile(file, `${MARK} ${n}`);
  const theirs = await chat.ingestRawChat("wa_1", { providerMessageId: `T${n}`, providerConversationId: address, conversationId: address, senderId: address, senderName: "Ann", text: `${MARK} theirs`, isFromSelf: false, timestamp: new Date().toISOString(),
    mediaType: "document", fileName: `${MARK}.txt`, mimetype: "text/plain", fileSize: 3 });
  const conv = await chat.getConversation(theirs.conversationId);
  const mine = await chat.sendMessage({ conversationId: conv.id, text: `${MARK} mine` });
  await chat.saveDraft(conv.id, `${MARK} draft`, theirs.id, [], 0);
  return { conversationId: conv.id, theirs: theirs.id, mine: mine.id, file, phone: `+${address.split("@")[0]}` };
}
const group = async (chat) => (await chat.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: GROUP, kind: "group", title: "Walk" })).id;
const unsent = async (chat, home, c, error) => { home.wa.fail = error; const { id } = await chat.sendMessage({ conversationId: c.conversationId, text: `${MARK} waits` }); home.wa.fail = null; return id; };

/** For every method the input of a call that does its work. */
const CALLS = {
  getSources: () => ({}), getConversations: () => ({}), getConversation: (c) => c, getMessages: (c) => c, getUnsentMessages: () => ({}), getPinnedMessages: (c) => c, getDraft: (c) => c, getGroupMembers: (c) => c,
  searchChat: () => ({ query: MARK }), resolveConversationName: (c) => c,
  answerDeletedChats: () => ({ sourceId: "wa_1", remove: false }), requestConversationBackfill: (c) => c, requestOlderHistory: (c) => ({ ...c, oldestProviderMessageId: "T1", oldestSentAt: new Date().toISOString() }),
  repairConversationMetadata: () => ({ sourceId: "wa_1" }), requestFreshHistorySync: () => ({ sourceId: "wa_1" }), resyncSourceFromStart: () => ({ sourceId: "wa_1" }),
  saveVoiceNote: () => ({ data: "" }), keepVoicePiece: (c) => ({ recordingId: "11111111-1111-4111-8111-111111111111", conversationId: c.conversationId, from: 0, durationMs: 1, data: "AAAA" }), discardVoiceNote: () => ({ recordingId: "11111111-1111-4111-8111-111111111111" }),
  sendMessage: (c) => ({ conversationId: c.conversationId, text: "hi", replyToId: c.theirs }), quickReply: (c) => ({ conversationId: c.conversationId, text: "hi" }), messageContact: (c) => ({ phone: c.phone, sourceId: "wa_1", text: "hi" }),
  retryMessage: async (c, chat, home) => ({ messageId: await unsent(chat, home, c, "Timed out"), sendAgain: true }), markMessageSent: async (c, chat, home) => ({ messageId: await unsent(chat, home, c, "Timed out") }),
  requestMessageMedia: (c, chat, home) => { home.wa.media = async () => ({ filePath: c.file, mimeType: "text/plain", fileName: `${MARK}.txt`, size: 3 }); return { messageId: c.theirs }; }, requestConversationAvatar: (c) => c,
  editMessage: (c) => ({ messageId: c.mine, newText: "better" }), deleteMessage: (c) => ({ messageId: c.mine }), addReaction: (c) => ({ messageId: c.theirs, reaction: "❤️" }), removeReaction: (c) => ({ messageId: c.theirs, reaction: "❤️" }),
  pinMessage: (c) => ({ conversationId: c.conversationId, messageId: c.theirs }), unpinMessage: (c) => ({ conversationId: c.conversationId, messageId: c.theirs }),
  markConversationRead: (c) => c, markConversationUnread: (c) => c, setConversationPinned: (c) => ({ ...c, isPinned: true }), setConversationArchived: (c) => ({ ...c, isArchived: true }), setConversationMuted: (c) => ({ ...c, isMuted: true }), setConversationBlocked: (c) => ({ ...c, isBlocked: true }),
  clearConversation: (c) => c, deleteConversation: (c) => c, createDirectConversation: (c) => ({ phone: c.phone, sourceId: "wa_1" }),
  saveDraft: (c) => ({ conversationId: c.conversationId, text: "another", revision: 0 }), sendPresence: (c) => ({ conversationId: c.conversationId, presence: "composing" }), verifyContact: (c) => ({ phone: c.phone }),
  createGroup: (c) => ({ title: "Walk", participants: [c.phone], sourceId: "wa_1" }), addGroupMembers: async (c, chat) => ({ conversationId: await group(chat), phones: [c.phone] }), removeGroupMember: async (c, chat) => ({ conversationId: await group(chat), memberId: ANN, name: "Ann" }), leaveGroup: async (c, chat) => ({ conversationId: await group(chat) }),
};

// A new name here: does it hold what somebody wrote? If not, it goes into the list of WithoutContent.js.
const HELD_BACK = ["attachments", "capabilities", "lastMessagePreview", "metadata", "reactions", "replyTo", "senderName", "text", "textContent", "topic"];

test("every method that changes something answers without what is written in the chat; the reading ones say what they read", { timeout: 60_000 }, () => withChat(async (home) => {
  assert.deepEqual(Object.keys(CALLS).sort(), methods.map((m) => m.id.slice(8)).sort());
  const chat = await home.start(), rpc = new ChatRpc({ appServer: chat.appServer });
  rpc.service = async () => chat;
  chat.outbox.answerMs = 300;
  const bridge = home.wa.manager._bridges.get("wa_1");
  Object.assign(home.wa.manager, { getChats: async () => [], ensureBridge: async () => bridge });
  home.wa.onMembers = (method, { participants }) => (method === "groupParticipantsUpdate" ? participants.map((jid) => ({ jid, status: "200" })) : { id: GROUP, subject: "Walk", members: [{ id: ANN, phone: "+15550001111", name: "Ann", admin: false, isSelf: false }, { id: "15550003333@s.whatsapp.net", phone: "+15550003333", name: "Me", admin: true, isSelf: true }] });
  // What the service said before the text was taken out: every field that is held back is one of the known ones.
  const held = new Set(), compare = (all, out) => { if (all && typeof all === "object") for (const [field, value] of Object.entries(all)) if (Object.hasOwn(out ?? {}, field)) compare(value, out[field]); else held.add(field); };
  let said = null;
  rpc.service = async () => new Proxy(chat, { get: (target, name) => (typeof target[name] === "function" ? async (...given) => { said = await target[name](...given); return said; } : target[name]) });
  const gave = [], reads = [], failed = [];
  let n = 0;
  for (const [name, input] of Object.entries(CALLS)) {
    const c = await written(chat, home, ++n);
    const params = await input(c, chat, home);
    const answer = await rpc[name](params).catch((error) => { failed.push(`${name}: ${error.message}`); return null; });
    if (!READING.includes(name) && name !== "getSources") compare(said, answer);
    if (JSON.stringify(answer ?? null).includes(MARK)) (READING.includes(name) ? reads : gave).push(name);
  }
  assert.deepEqual(gave, []);
  assert.deepEqual(failed, []);
  assert.deepEqual([...held].sort(), HELD_BACK);
  for (const name of ["getConversation", "getMessages", "getDraft", "searchChat"]) assert.ok(reads.includes(name), `${name} was not really tried`);
}));

test("what is half-written in a chat is not in the answer to a save that comes too late; its revision is", () => withChat(async (home) => {
  const chat = await home.start(), rpc = new ChatRpc({ appServer: chat.appServer }), c = await written(chat, home, 1);
  rpc.service = async () => chat;
  const late = await rpc.saveDraft({ conversationId: c.conversationId, text: "another", revision: 0 });
  assert.deepEqual([late.success, late.code, late.draft.revision], [false, "DRAFT_CHANGED", (await rpc.getDraft(c)).revision]);
  assert.equal((await rpc.saveDraft({ conversationId: c.conversationId, text: "another", revision: late.draft.revision })).success, true);
}));

test("a new field is held back by itself; why a message waits is said in our own words", () => {
  const text = "x".repeat(8);
  assert.deepEqual(withoutContent({ id: "m", summary: text, parts: [{ kind: "text", caption: text }] }), { id: "m", parts: [{ kind: "text" }] });
  assert.deepEqual(withoutContent({ code: "WAITING", text }), { code: "WAITING" });
  assert.equal(withoutContent({ code: "WAITING", text: CHAT_OUTBOX_REASONS.WAITING }).text, CHAT_OUTBOX_REASONS.WAITING);
});
