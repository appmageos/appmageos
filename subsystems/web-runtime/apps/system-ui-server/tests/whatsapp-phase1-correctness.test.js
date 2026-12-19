import { describe, it, beforeEach, afterEach } from "bun:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ChatSqliteDatabase } from "../src/server/chat/ChatSqliteDatabase.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import { resolveWhatsAppDisplayName } from "../src/server/contacts/PhoneIdentity.js";

describe("Phase 1 WhatsApp Correctness & Client Reliability", () => {
  let tmpDir;
  let db;
  let storage;
  let service;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-phase1-test-"));
    const dbPath = path.join(tmpDir, "chat.sqlite");
    db = new ChatSqliteDatabase(dbPath);
    await db.init();
    storage = new ChatStorage(db);
    service = new UnifiedChatService({
      getService: () => null,
      io: { emit: () => {} }
    });
    service.storage = storage;
  });

  afterEach(async () => {
    if (db) await db.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. Truthful Delivery Semantics & Optimistic Self-Echo Reconciliation", async () => {
    // 1. Create WhatsApp source & conversation
    const source = await storage.upsertSource({
      id: "src_wa_1",
      accountId: "acc_1",
      providerType: "whatsapp",
      displayName: "My WhatsApp"
    });

    const conv = await storage.upsertConversation({
      sourceId: source.id,
      providerConversationId: "1234567890@s.whatsapp.net",
      title: "Alice",
      kind: "direct"
    });

    // 2. Optimistic local send with pre-allocated provider message ID
    const providerSendId = "3EB0A1B2C3D4E5F6";
    const optimisticMsg = await storage.saveMessage({
      id: "local_msg_1",
      conversationId: conv.id,
      providerMessageId: providerSendId,
      senderName: "Me",
      isFromSelf: true,
      sentAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      localState: "sending"
    }, [{ id: "p1", kind: "text", textContent: "Hello Alice!" }]);

    assert.strictEqual(optimisticMsg.localState, "sending");

    // 3. Outbox send ack updates state to 'sent'
    await storage.updateMessage(optimisticMsg.id, {
      localState: "sent",
      providerMessageId: providerSendId
    });
    const sentMsg = await storage.getMessage(optimisticMsg.id);
    assert.strictEqual(sentMsg.localState, "sent");

    // 4. Ingest incoming self-echo (fromMe upsert event from WhatsApp bridge)
    // Must reconcile into existing optimistic message without creating a duplicate
    const rawEcho = {
      id: providerSendId,
      providerMessageId: providerSendId,
      providerConversationId: "1234567890@s.whatsapp.net",
      isFromSelf: true,
      text: "Hello Alice!",
      timestamp: new Date().toISOString(),
      status: "delivered"
    };

    const ingested = await service._ingestRawChat(source.id, rawEcho);
    assert.strictEqual(ingested.id, "local_msg_1");
    assert.strictEqual(ingested.localState, "delivered");

    // Verify only 1 message exists in SQLite
    const allMsgs = await storage.getMessages(conv.id);
    assert.strictEqual(allMsgs.length, 1);
    assert.strictEqual(allMsgs[0].id, "local_msg_1");
    assert.strictEqual(allMsgs[0].localState, "delivered");
  });

  it("2. Deterministic Business / Verified Name Resolution & Ingestion Upgrades", async () => {
    // Check hierarchy: local contact > verified biz name > contact name > push name > E.164 > fallback
    const resolved = resolveWhatsAppDisplayName({
      jid: "18005550199@s.whatsapp.net",
      verifiedBizName: "Acme Corp Official",
      pushName: "Acme Rep",
      phoneNumber: "+18005550199"
    });
    assert.strictEqual(resolved, "Acme Corp Official");

    // Verify ingestion upgrades existing placeholder title
    const source = await storage.upsertSource({
      id: "src_wa_2",
      accountId: "acc_2",
      providerType: "whatsapp",
      displayName: "WhatsApp"
    });

    const conv = await storage.upsertConversation({
      sourceId: source.id,
      providerConversationId: "18005550199@s.whatsapp.net",
      title: "+18005550199", // placeholder phone title
      kind: "direct"
    });

    const rawMsg = {
      id: "msg_biz_1",
      providerMessageId: "msg_biz_1",
      providerConversationId: "18005550199@s.whatsapp.net",
      verifiedBizName: "Acme Corp Official",
      senderName: "Acme Rep",
      text: "Welcome to Acme Corp!"
    };

    await service._ingestRawChat(source.id, rawMsg);
    const updatedConv = await storage.getConversation(conv.id);
    assert.strictEqual(updatedConv.title, "Acme Corp Official");
  });

  it("3. Pinned Messages Table, Queries, and Reconciliation", async () => {
    const source = await storage.upsertSource({
      id: "src_wa_3",
      accountId: "acc_3",
      providerType: "whatsapp"
    });

    const conv = await storage.upsertConversation({
      sourceId: source.id,
      providerConversationId: "9876543210@s.whatsapp.net",
      title: "Bob",
      kind: "direct"
    });

    // 1. Ingest message
    const providerMsgId = "3EB0_PINNED_TEST";
    const rawMsg = {
      id: providerMsgId,
      providerMessageId: providerMsgId,
      providerConversationId: "9876543210@s.whatsapp.net",
      text: "This is a very important pinned announcement"
    };

    const saved = await service._ingestRawChat(source.id, rawMsg);
    assert.ok(saved.id);

    // 2. Pin message via service
    await service.pinMessage(conv.id, saved.id);

    let pins = await storage.getPinnedMessages(conv.id);
    assert.strictEqual(pins.length, 1);
    assert.strictEqual(pins[0].messageId, saved.id);
    assert.strictEqual(pins[0].providerMessageId, providerMsgId);

    // 3. Unpin message via service
    await service.unpinMessage(conv.id, saved.id);
    pins = await storage.getPinnedMessages(conv.id);
    assert.strictEqual(pins.length, 0);
  });
});
