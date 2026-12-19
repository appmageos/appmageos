import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import fs from "fs";
import path from "path";
import os from "os";
import { ChatSqliteDatabase } from "../src/server/chat/ChatSqliteDatabase.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";
import { ChatMutationEngine } from "../src/server/chat/ChatMutationEngine.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";

describe("Unified Chat Backend Subsystem", () => {
  const tmpDir = path.join(os.tmpdir(), `test_unified_chat_${Date.now()}`);
  let db;
  let storage;
  let blobStore;
  let mutationEngine;

  before(async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    db = new ChatSqliteDatabase({ baseDir: tmpDir });
    await db.init();
    storage = new ChatStorage({ db });
    await storage.init();
    blobStore = new ChatBlobStore({ baseDir: tmpDir });
    await blobStore.init();

    mutationEngine = new ChatMutationEngine({
      storage,
      providerSender: async (operation, convId, payload, msgId) => {
        return { status: "sent", providerMessageId: `wa_${Date.now()}` };
      }
    });
  });

  after(async () => {
    if (db) await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates and retrieves sources and conversations", async () => {
    await storage.upsertSource({
      id: "src_whatsapp_1",
      accountId: "acc_1",
      providerType: "whatsapp",
      displayName: "WhatsApp (+91 98765 43210)",
      capabilities: { sendText: true, sendMedia: true, reactions: true }
    });

    const sources = await storage.getSources();
    assert.strictEqual(sources.length, 1);
    assert.strictEqual(sources[0].providerType, "whatsapp");

    const conv = await storage.upsertConversation({
      sourceId: "src_whatsapp_1",
      providerConversationId: "919876543210@s.whatsapp.net",
      kind: "direct",
      title: "John Doe",
      contactId: "contact_uuid_123"
    });

    assert.ok(conv.id);
    assert.strictEqual(conv.title, "John Doe");
    assert.strictEqual(conv.contactId, "contact_uuid_123");

    const convs = await storage.getConversations();
    assert.strictEqual(convs.length, 1);
    assert.strictEqual(convs[0].id, conv.id);
  });

  it("saves multi-part messages and updates unread count and FTS index", async () => {
    const convs = await storage.getConversations();
    const convId = convs[0].id;

    // Incoming message with text and image part
    const msg = await storage.saveMessage({
      id: "msg_1",
      conversationId: convId,
      senderIdentityId: "john_wa",
      senderName: "John Doe",
      isFromSelf: false,
      sentAt: "2026-08-26T10:00:00.000Z"
    }, [
      { id: "part_1", kind: "text", textContent: "Hello! Here is the latest AppMage design document." },
      { id: "part_2", kind: "image", blobId: "blob_123", metadata: { originalFilename: "design_spec.png", width: 1920, height: 1080 } }
    ]);

    assert.ok(msg);
    assert.strictEqual(msg.parts.length, 2);
    assert.strictEqual(msg.parts[0].textContent, "Hello! Here is the latest AppMage design document.");

    const updatedConv = await storage.getConversation(convId);
    assert.strictEqual(updatedConv.unreadCount, 1);
    assert.strictEqual(updatedConv.lastMessagePreview, "Hello! Here is the latest AppMage design document.");

    // FTS5 Search
    const searchResults = await storage.searchMessages("design document");
    assert.ok(searchResults.length >= 1);
    assert.strictEqual(searchResults[0].messageId, "msg_1");
  });

  it("handles reactions and drafts", async () => {
    await storage.addReaction({
      messageId: "msg_1",
      identityId: "me",
      reaction: "👍"
    });

    const msg = await storage.getMessage("msg_1");
    assert.strictEqual(msg.reactions.length, 1);
    assert.strictEqual(msg.reactions[0].reaction, "👍");

    // Drafts
    const convs = await storage.getConversations();
    const convId = convs[0].id;

    await storage.saveDraft(convId, "Sounds great, will review now", "msg_1");
    const draft = await storage.getDraft(convId);
    assert.strictEqual(draft.text, "Sounds great, will review now");
    assert.strictEqual(draft.replyToMessageId, "msg_1");

    // Clear draft
    await storage.saveDraft(convId, "");
    const clearedDraft = await storage.getDraft(convId);
    assert.strictEqual(clearedDraft, null);
  });

  it("handles ChatBlobStore content-addressed storage", async () => {
    const testBuffer = Buffer.from("AppMage Unified Chat Attachment Content", "utf-8");
    const blob = await blobStore.storeBlob(testBuffer, {
      mimeType: "text/plain",
      originalFilename: "test.txt"
    });

    assert.ok(blob.id);
    assert.ok(blob.sha256);
    assert.strictEqual(blob.size, testBuffer.length);

    const retrieved = await blobStore.getBlobBuffer(blob.storagePath);
    assert.strictEqual(retrieved.toString(), "AppMage Unified Chat Attachment Content");

    await storage.upsertBlob(blob);
    const metadata = await storage.getBlob(blob.id);
    assert.strictEqual(metadata.sha256, blob.sha256);
    assert.strictEqual(metadata.storagePath, blob.storagePath);
  });

  it("enqueues and processes mutations via ChatMutationEngine", async () => {
    const convs = await storage.getConversations();
    const convId = convs[0].id;

    const mutation = await mutationEngine.enqueueMutation(convId, "send", { text: "Outgoing reply" }, "msg_out_1");
    assert.ok(mutation.id);

    // Wait a brief tick for lane processing
    await new Promise(r => setTimeout(r, 100));

    const pending = await storage.getNextPendingMutation(convId);
    assert.strictEqual(pending, null); // Lane should have completed
  });

  it("dispatches WhatsApp sends with the exact provider conversation ID", async () => {
    const calls = [];
    const service = Object.create(UnifiedChatService.prototype);
    service.storage = {
      getConversation: async () => ({
        id: "conv_wa",
        sourceId: "opaque-source-id",
        providerConversationId: "919999999999@s.whatsapp.net"
      }),
      getSources: async () => [{
        id: "opaque-source-id",
        accountId: "opaque-account-id",
        providerType: "whatsapp"
      }],
      getMessage: async () => null
    };
    service.appServer = {
      getService: async name => name === "WhatsAppBridgeManager" ? {
        sendMessage: async (accountId, payload) => {
          calls.push({ accountId, payload });
          return { status: "sent", providerMessageId: "provider-ack-1" };
        }
      } : null
    };

    const result = await service._dispatchProviderMutation("send", "conv_wa", { text: "safe test" }, "local-1");
    assert.strictEqual(result.providerMessageId, "provider-ack-1");
    assert.deepStrictEqual(calls, [{
      accountId: "opaque-account-id",
      payload: {
        conversationId: "919999999999@s.whatsapp.net",
        text: "safe test",
        quotedMessageId: null
      }
    }]);
  });

  it("refuses remote deletion without an exact self-authored provider message ID", async () => {
    const service = Object.create(UnifiedChatService.prototype);
    service.storage = {
      getConversation: async () => ({
        id: "conv_wa",
        sourceId: "source_wa",
        providerConversationId: "919999999999@s.whatsapp.net"
      }),
      getSources: async () => [{ id: "source_wa", accountId: "account_wa", providerType: "whatsapp" }],
      getMessage: async id => id === "incoming" ? {
        id,
        isFromSelf: false,
        providerMessageId: "remote-incoming-id"
      } : null
    };
    service.appServer = { getService: async () => ({ deleteMessage: async () => assert.fail("delete must not be called") }) };

    await assert.rejects(
      service._dispatchProviderMutation("delete", "conv_wa", { messageId: "missing" }),
      /exact provider message ID/
    );
    await assert.rejects(
      service._dispatchProviderMutation("delete", "conv_wa", { messageId: "incoming" }),
      /not sent by this account/
    );
  });
});
