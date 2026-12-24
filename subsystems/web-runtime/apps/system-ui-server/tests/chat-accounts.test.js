// Chats leave this computer only when a person removes the account. An account list that is empty, or can't be read, says
// nothing about that. Found 2026-12-23: it deleted all chats, unsent messages and drafts. No real account: all stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";

const WA = { id: "wa_1", providerId: "whatsapp", label: "WhatsApp", health: "offline" };
const settled = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

async function withChats(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-accounts-")), io = new EventEmitter();
  const home = { io, accounts: () => [WA] };
  const service = new UnifiedChatService({ io, getEventManager: () => ({ local: io }), getService: async (name) => (name === "UserAccountService" ? { listAccounts: () => home.accounts() } : null) });
  service.storage = new ChatStorage({ baseDir: dir });
  service.blobStore = new ChatBlobStore({ baseDir: dir });
  try {
    await service.initialize();
    await service.storage.upsertSource({ id: "wa_1", accountId: "wa_1", providerType: "whatsapp", displayName: "WhatsApp" });
    const conv = await service.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: "15550001111@s.whatsapp.net", kind: "direct", title: "Ann" });
    for (const [id, localState] of [["in_1", "received"], ["out_1", "queued"]]) {
      await service.storage.saveMessage({ id, conversationId: conv.id, sourceId: "wa_1", isFromSelf: localState === "queued", localState, sentAt: new Date(1e12).toISOString() }, [{ id: `p_${id}`, kind: "text", textContent: id }]);
    }
    await service.storage.saveDraft(conv.id, "Half written");
    home.left = async () => Promise.all(["messages", "chat_drafts", "conversations"].map(async (table) => (await service.storage.sqliteDb.get(`SELECT COUNT(*) AS n FROM ${table}`)).n));
    await run(home, service);
  } finally {
    await service.destroy?.();
    await rm(dir, { recursive: true, force: true });
  }
}

test("an account list that is empty or can't be read deletes nothing, at the start and later", () => withChats(async (home) => {
  home.accounts = () => [];
  await settled(200); // the look at the accounts just after the start
  assert.deepEqual(await home.left(), [2, 1, 1]);
  for (const accounts of [() => null, () => { throw new Error("unreadable"); }, () => [{ id: "mail_1", providerId: "google" }]]) {
    home.accounts = accounts;
    home.io.emit("user-accounts-changed", []); home.io.emit("online-accounts-changed", { action: "network_online" });
    await settled();
    assert.deepEqual(await home.left(), [2, 1, 1]);
  }
}));

test("removing the account removes its chats, and only its own", () => withChats(async (home, service) => {
  await service.storage.upsertSource({ id: "wa_2", accountId: "wa_2", providerType: "whatsapp", displayName: "Work" });
  home.io.emit("online-accounts-changed", { action: "removed", accountId: "wa_2" });
  await settled();
  assert.deepEqual((await service.storage.getSources()).map((s) => s.id).filter((id) => id.startsWith("wa_")), ["wa_1"]);
  assert.deepEqual(await home.left(), [2, 1, 1]);
  home.io.emit("online-accounts-changed", { action: "removed", accountId: "wa_1" });
  await settled();
  assert.deepEqual(await home.left(), [0, 0, 0]);
}));
