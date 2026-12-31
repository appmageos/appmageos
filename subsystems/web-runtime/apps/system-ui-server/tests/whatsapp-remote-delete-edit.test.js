// Deletes and edits made on another device reach Chat (subsystems/web-runtime/apps/chat/docs/usage.md,
// "Behaviour > Deletes and edits made elsewhere"). Found 2026-12-12: a message deleted for everyone on
// the phone stayed in Chat, because Baileys reports a revoke as messages.update {message: null, messageStubType:
// REVOKE}, which the bridge ignored; an edit arrived as a second, new message and blanked the original's text.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readFile } from "node:fs/promises";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";
import { ChatSqliteDatabase } from "../src/server/chat/ChatSqliteDatabase.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";

const CHAT = "15550001111@s.whatsapp.net";
const engine = new WhatsAppBridgeEngine({ accountId: "test_acc" });

describe("bridge: Baileys message updates become Chat events", () => {
  it("a delete for everyone (REVOKE stub update) becomes message-deleted for that key", () => {
    // The exact shape Baileys' process-message emits for ProtocolMessage.Type.REVOKE.
    const events = engine.messageUpdateEvents({
      key: { remoteJid: CHAT, fromMe: true, id: "3EB0TARGET" },
      update: { message: null, messageStubType: 1, key: { remoteJid: CHAT, fromMe: true, id: "3EB0REVOKER" } }
    });
    expect(events).toEqual([{ event: "message-deleted", data: { providerMessageId: "3EB0TARGET", conversationId: CHAT, scope: "everyone" } }]);
  });

  it("an edit carries the new text, including a caption, and an unreadable edit never blanks the message", () => {
    const edit = (editedMessage) => engine.messageUpdateEvents({
      key: { remoteJid: CHAT, fromMe: false, id: "3EB0TARGET" },
      update: { message: { editedMessage: { message: editedMessage } }, messageTimestamp: 1796800600 }
    });
    expect(edit({ conversation: "See you at 6 instead" })).toEqual([
      { event: "message-edited", data: { providerMessageId: "3EB0TARGET", conversationId: CHAT, text: "See you at 6 instead" } }
    ]);
    expect(edit({ extendedTextMessage: { text: "fixed typo" } })[0].data.text).toBe("fixed typo");
    expect(edit({ imageMessage: { caption: "new caption" } })[0].data.text).toBe("new caption");
    expect(edit({ reactionMessage: { text: "x" } })).toEqual([]);
  });

  it("delivery status still maps as before", () => {
    const s = (status) => engine.messageUpdateEvents({ key: { remoteJid: CHAT, id: "A" }, update: { status } })[0].data.status;
    expect([s(2), s(3), s(4), s(5)]).toEqual(["sent", "delivered", "read", "read"]);
  });

  it("a live edit upsert is a protocol message, never a new chat message", () => {
    // WhatsApp wraps an edit as editedMessage(FutureProof) > protocolMessage{MESSAGE_EDIT}. The old unwrap turned it
    // into ordinary content, so the edit was stored as a second message.
    const editUpsert = {
      key: { remoteJid: CHAT, fromMe: false, id: "3EB0EDITOR" }, messageTimestamp: 1796800600,
      message: { editedMessage: { message: { protocolMessage: { type: 14, key: { remoteJid: CHAT, id: "3EB0TARGET" }, editedMessage: { conversation: "v2" } } } } }
    };
    expect(engine.isChatActivity(editUpsert)).toBe(false);
    expect(engine.normalizeMessageContent(editUpsert.message).protocolMessage).toBeTruthy();
    expect(engine.protocolEvents(editUpsert)).toEqual([
      { event: "message-edited", data: { providerMessageId: "3EB0TARGET", conversationId: CHAT, text: "v2" } }
    ]);
  });

  it("history: a revoke protocol message and an already-revoked stub both delete their target", () => {
    expect(engine.protocolEvents({
      key: { remoteJid: CHAT, fromMe: true, id: "3EB0REVOKER" },
      message: { protocolMessage: { type: 0, key: { remoteJid: CHAT, fromMe: true, id: "3EB0TARGET" } } }
    })[0]).toEqual({ event: "message-deleted", data: { providerMessageId: "3EB0TARGET", conversationId: CHAT, scope: "everyone" } });
    expect(engine.protocolEvents({ key: { remoteJid: CHAT, id: "3EB0GONE" }, messageStubType: 1 })[0].data)
      .toEqual({ providerMessageId: "3EB0GONE", conversationId: CHAT, scope: "everyone" });
    expect(engine.protocolEvents({ key: { remoteJid: CHAT, id: "N" }, message: { conversation: "hello" } })).toEqual([]);
  });

  it("the event handlers use these mappings; delete for me is scoped 'me'", async () => {
    const source = await readFile(new URL("../../whatsapp-bridge/src/bridge-server.js", import.meta.url), "utf8");
    const upd = source.slice(source.indexOf('if (events["messages.update"])'), source.indexOf('if (events["messages.media-update"])'));
    expect(upd).toMatch(/this\.messageUpdateEvents\(entry\)/);
    const del = source.slice(source.indexOf('if (events["messages.delete"])'), source.indexOf('if (events["messages.reaction"])'));
    expect(del).toMatch(/scope: "me"/);
    const incoming = source.slice(source.indexOf("const processIncomingMessage = async"), source.indexOf("let textContent ="));
    expect(incoming.indexOf("this.protocolEvents(msg)")).toBeGreaterThan(-1);
    expect(incoming.indexOf("this.protocolEvents(msg)")).toBeLessThan(incoming.indexOf("normalizeMessageContent(msg.message)"));
  });
});

describe("Chat store: remote deletes and edits", () => {
  let tmpDir, db, storage, service, emitted;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "chat-remote-delete-"));
    db = new ChatSqliteDatabase({ baseDir: tmpDir });
    await db.init();
    storage = new ChatStorage({ db });
    await storage.init?.();
    emitted = [];
    service = new UnifiedChatService({ getService: () => null, io: { emit: (name, data) => emitted.push({ name, data }) } });
    service.storage = storage;
    await storage.upsertSource({ id: "wa_acc", accountId: "wa_acc", providerType: "whatsapp", displayName: "WA" });
    await storage.upsertSource({ id: "wa_other", accountId: "wa_other", providerType: "whatsapp", displayName: "WA2" });
  });

  afterEach(async () => {
    if (db) await db.close();
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const seed = async (sourceId = "wa_acc") => {
    const conv = await storage.upsertConversation({ sourceId, providerConversationId: CHAT, title: "Test", kind: "direct" });
    const older = await storage.saveMessage({ conversationId: conv.id, providerMessageId: "OLDER", senderName: "A", sentAt: "2026-12-12T10:00:00.000Z" },
      [{ id: crypto.randomUUID(), kind: "text", textContent: "earlier message" }]);
    const target = await storage.saveMessage({ conversationId: conv.id, providerMessageId: "TARGET", senderName: "A", sentAt: "2026-12-12T10:01:00.000Z" },
      [{ id: crypto.randomUUID(), kind: "text", textContent: "secret plan" },
       { id: crypto.randomUUID(), kind: "document", textContent: "secret plan", metadata: { originalFilename: "plan.pdf" } }]);
    return { conv, older, target };
  };
  const searchHits = async (q) => (await db.prepare("SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?").all([q])).map(r => r.message_id);

  it("delete for everyone: placeholder stays, content leaves store, search and preview", async () => {
    const { conv, target, older } = await seed();
    expect(await searchHits("secret")).toContain(target.id);
    await service.handleMessageDeleted("wa_acc", { providerMessageId: "TARGET", conversationId: CHAT, scope: "everyone" });
    const after = await storage.getMessage(target.id);
    expect(after.deletedAt).toBeTruthy();
    expect(after.parts.every(p => !p.textContent && !p.metadata?.originalFilename)).toBe(true);
    expect(await searchHits("secret")).toEqual([]);
    expect((await storage.getConversation(conv.id)).lastMessagePreview).toBe(ChatStorage.DELETED_PREVIEW);
    expect((await storage.getMessage(older.id)).deletedAt).toBeFalsy();
    expect(emitted.some(e => e.name === "chat-message-updated" && e.data.id === target.id)).toBe(true);
  });

  it("delete for me removes the message with no placeholder and the preview falls back", async () => {
    const { conv, target } = await seed();
    await service.handleMessageDeleted("wa_acc", { providerMessageId: "TARGET", conversationId: CHAT, scope: "me" });
    expect(await storage.getMessage(target.id)).toBeFalsy();
    expect(await searchHits("secret")).toEqual([]);
    expect((await storage.getConversation(conv.id)).lastMessagePreview).toBe("earlier message");
    expect(emitted.find(e => e.name === "chat-message-removed")?.data).toEqual({ id: target.id, conversationId: conv.id });
  });

  it("a delete only touches the message with that key in this account's source", async () => {
    const mine = await seed("wa_acc");
    const other = await storage.upsertConversation({ sourceId: "wa_other", providerConversationId: "15550002222@s.whatsapp.net", title: "Other", kind: "direct" });
    const foreign = await storage.saveMessage({ conversationId: other.id, providerMessageId: "TARGET2", sentAt: "2026-12-12T10:02:00.000Z" },
      [{ id: crypto.randomUUID(), kind: "text", textContent: "other account" }]);
    await service.handleMessageDeleted("wa_acc", { providerMessageId: "TARGET2", scope: "everyone" });
    expect((await storage.getMessage(foreign.id)).deletedAt).toBeFalsy();
    expect((await storage.getMessage(mine.target.id)).deletedAt).toBeFalsy();
  });

  it("a remote edit replaces the text of the same message and keeps its attachment", async () => {
    const { conv, target } = await seed();
    await service.handleMessageEdited("wa_acc", { providerMessageId: "TARGET", text: "revised plan" });
    const after = await storage.getMessage(target.id);
    expect(after.editedAt).toBeTruthy();
    expect(after.parts.find(p => p.kind === "text").textContent).toBe("revised plan");
    expect(after.parts.some(p => p.kind === "document")).toBe(true);
    expect((await storage.getConversation(conv.id)).lastMessagePreview).toBe("revised plan");
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?").get([conv.id]);
    expect(Number(rows.n)).toBe(2);
  });

  it("editing your own message in Chat keeps its attachment", async () => {
    const { target } = await seed();
    await db.prepare("UPDATE messages SET is_from_self = 1 WHERE id = ?").run([target.id]);
    await service.editMessage(target.id, "local edit");
    const after = await storage.getMessage(target.id);
    expect(after.parts.find(p => p.kind === "text").textContent).toBe("local edit");
    expect(after.parts.some(p => p.kind === "document")).toBe(true);
  });
});

describe("bridge manager: deletes and edits wait for the message they change", () => {
  it("runs provider events of one account in arrival order", async () => {
    const manager = new WhatsAppBridgeManager({ getService: () => null, io: { emit() {} } });
    const order = [];
    manager._enqueueForAccount("a", async () => { await new Promise(r => setTimeout(r, 30)); order.push("ingest"); });
    await manager._enqueueForAccount("a", async () => { order.push("delete"); });
    expect(order).toEqual(["ingest", "delete"]);
  });

  it("message-edited and message-deleted go through that queue", async () => {
    const source = await readFile(new URL("../src/server/services/WhatsAppBridgeManager.js", import.meta.url), "utf8");
    for (const ev of ["message-received", "message-edited", "message-deleted"]) {
      const at = source.indexOf(`client.on("${ev}"`);
      expect(at).toBeGreaterThan(-1);
      expect(source.slice(at, at + 400)).toMatch(/this\._enqueueForAccount\(accountId/);
    }
  });
});
