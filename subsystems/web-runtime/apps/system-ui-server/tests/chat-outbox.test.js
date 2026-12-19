import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";

describe("Unified Chat Durable Outbox & MessagePart Media Lifecycle", () => {
  let tmpDir;
  let storage;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-chat-storage-test-"));
    process.env.XDG_DATA_HOME = tmpDir;
    storage = new ChatStorage();
    await storage.init();
  });

  afterEach(() => {
    storage.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("enqueues and updates outbox state transitions", async () => {
    await storage.upsertSource({ id: "wa_src", accountId: "acc_wa_1", providerType: "whatsapp", displayName: "WhatsApp" });
    const conv = await storage.upsertConversation({
      sourceId: "wa_src",
      providerConversationId: "123456@s.whatsapp.net",
      title: "Test Conv"
    });

    const outboxId = await storage.enqueueOutbox({
      conversationId: conv.id,
      sourceId: "wa_src",
      messageId: "msg_local_1",
      providerSendId: "wa_send_123",
      payload: { text: "Hello outbox" }
    });

    expect(outboxId).toBeDefined();

    let pending = await storage.getPendingOutbox(10);
    expect(pending.length).toBe(1);
    expect(pending[0].state).toBe("queued");
    expect(pending[0].provider_send_id).toBe("wa_send_123");

    // Update state to sent
    await storage.updateOutboxState(outboxId, { state: "sent", providerSendId: "wa_send_confirmed" });

    pending = await storage.getPendingOutbox(10);
    expect(pending.length).toBe(0);
  });

  it("updates message part media lifecycle states (available -> expired)", async () => {
    await storage.upsertSource({ id: "wa_src2", accountId: "acc_wa_2", providerType: "whatsapp", displayName: "WhatsApp" });
    const conv = await storage.upsertConversation({
      sourceId: "wa_src2",
      providerConversationId: "999@s.whatsapp.net",
      title: "Media Conv"
    });

    const msg = await storage.saveMessage({
      id: "msg_media_1",
      conversationId: conv.id,
      providerMessageId: "wa_media_1",
      isFromSelf: false,
      senderName: "Bob",
      senderIdentityId: "999@s.whatsapp.net",
      localState: "delivered",
      sentAt: new Date().toISOString(),
      receivedAt: new Date().toISOString()
    }, [
      {
        id: "part_media_1",
        kind: "image",
        mediaState: "metadata_only",
        metadata: { fileName: "photo.jpg" }
      }
    ]);

    expect(msg.parts[0].mediaState).toBe("metadata_only");

    // Update part state to expired on HTTP 410
    await storage.updateMessagePartMediaState("part_media_1", {
      mediaState: "expired",
      errorCode: "410",
      errorClass: "expired"
    });

    const refreshed = await storage.getMessage("msg_media_1");
    expect(refreshed.parts[0].mediaState).toBe("expired");
    expect(refreshed.parts[0].lastErrorCode).toBe("410");
  });
});
