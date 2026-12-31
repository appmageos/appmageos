import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";

describe("Unified Chat message part media lifecycle", () => {
  let tmpDir;
  let storage;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-chat-storage-test-"));
    storage = new ChatStorage({ baseDir: tmpDir });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
