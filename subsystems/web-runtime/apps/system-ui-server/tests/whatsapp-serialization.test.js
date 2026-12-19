import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { proto } from "../../whatsapp-bridge/node_modules/@whiskeysockets/baileys/lib/index.js";
import { createMockWAMessage } from "./fixtures/whatsapp-fixtures.js";
import { BridgeProviderStore } from "../../whatsapp-bridge/src/BridgeProviderStore.js";

describe("Lossless Protobuf WAMessage Serialization & BridgeProviderStore", () => {
  let tmpDir;
  let store;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-store-test-"));
    store = new BridgeProviderStore(tmpDir);
  });

  afterEach(() => {
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("round-trips complex WAMessage via protobuf encode/decode without data loss", () => {
    const rawMsg = createMockWAMessage({
      id: "TESTMEDIA12345",
      remoteJid: "919876543210@s.whatsapp.net",
      fromMe: false,
      text: "Look at this image",
      type: "image"
    });

    const encoded = proto.WebMessageInfo.encode(rawMsg).finish();
    expect(encoded).toBeInstanceOf(Uint8Array);

    const decoded = proto.WebMessageInfo.decode(encoded);
    const decodedObj = proto.WebMessageInfo.toObject(decoded, {
      longs: String,
      enums: String,
      bytes: Buffer
    });

    expect(decodedObj.key.id).toBe("TESTMEDIA12345");
    expect(decodedObj.key.remoteJid).toBe("919876543210@s.whatsapp.net");
    expect(decodedObj.message.imageMessage.caption).toBe("Look at this image");
    expect(Buffer.isBuffer(decodedObj.message.imageMessage.mediaKey)).toBe(true);
    expect(decodedObj.message.imageMessage.mediaKey.length).toBe(32);
    expect(decodedObj.message.imageMessage.directPath).toContain("/v/t62.7118-24/");
  });

  it("stores and retrieves raw messages in SQLite BridgeProviderStore by key and provider ID", () => {
    const rawMsg = createMockWAMessage({
      id: "MSGSTORE999",
      remoteJid: "1234567890@s.whatsapp.net",
      fromMe: true,
      text: "Hello from Outbox",
      type: "document",
      fileName: "report.pdf",
      fileLength: 2048576
    });

    store.saveRawMessage(rawMsg);

    // Retrieve by key object
    const byKey = store.getRawMessage({ remoteJid: "1234567890@s.whatsapp.net", id: "MSGSTORE999", fromMe: true });
    expect(byKey).not.toBeNull();
    expect(byKey.key.id).toBe("MSGSTORE999");
    expect(byKey.message.documentMessage.fileName).toBe("report.pdf");
    expect(Number(byKey.message.documentMessage.fileLength)).toBe(2048576);

    // Retrieve by string ID
    const byId = store.getRawMessage("MSGSTORE999");
    expect(byId).not.toBeNull();
    expect(byId.key.id).toBe("MSGSTORE999");
  });

  it("maintains oldest message history anchors per conversation correctly", () => {
    const msg1 = createMockWAMessage({ id: "M1", remoteJid: "convA@s.whatsapp.net", timestamp: 1000 });
    const msg2 = createMockWAMessage({ id: "M2", remoteJid: "convA@s.whatsapp.net", timestamp: 500 });
    const msg3 = createMockWAMessage({ id: "M3", remoteJid: "convA@s.whatsapp.net", timestamp: 800 });

    store.saveRawMessage(msg1);
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").oldestTimestamp).toBe(1000);
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").key.id).toBe("M1");

    store.saveRawMessage(msg2);
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").oldestTimestamp).toBe(500);
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").key.id).toBe("M2");

    store.saveRawMessage(msg3);
    // Oldest is still M2 (timestamp 500)
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").oldestTimestamp).toBe(500);
    expect(store.getHistoryAnchor("convA@s.whatsapp.net").key.id).toBe("M2");
  });
});
