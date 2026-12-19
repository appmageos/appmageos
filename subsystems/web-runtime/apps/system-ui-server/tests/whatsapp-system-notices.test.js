// WhatsApp writes a system notice (no content, messageStubType only) into every contact's chat when a device links:
// E2E_ENCRYPTED and, for a Business number, BIZ_PRIVACY_MODE_INIT_FB / BIZ_COEX_PRIVACY_INIT. Live 2026-12-09 the
// bridge made one empty chat per notice (63, named after contacts; the real chat list had 2).
import { describe, it, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";

const engine = new WhatsAppBridgeEngine({ accountId: "test_acc" });
// The exact shape from the live provider store: fromMe, no message, a stub type and its parameters.
const notice = (stub) => ({ key: { remoteJid: "15550001111@s.whatsapp.net", fromMe: true, id: "3EB0NOTICE" }, messageTimestamp: 1796800550, messageStubType: stub, messageStubParameters: [] });

describe("WhatsApp system notices never make a chat", () => {
  it("encryption and Business privacy notices are not chat activity", () => {
    for (const stub of [39, 126, 201]) expect(engine.isChatActivity(notice(stub))).toBe(false);
  });
  it("a message a person sees is chat activity; protocol messages and reactions are not", () => {
    const base = { key: { remoteJid: "15550001111@s.whatsapp.net", fromMe: false, id: "A1" }, messageTimestamp: 1796800551 };
    expect(engine.isChatActivity({ ...base, message: { conversation: "Can you send me the signed contract by Friday?" } })).toBe(true);
    expect(engine.isChatActivity({ ...base, message: { ephemeralMessage: { message: { extendedTextMessage: { text: "hi" } } } } })).toBe(true);
    expect(engine.isChatActivity({ ...base })).toBe(true); // a real message not decrypted yet
    expect(engine.isChatActivity({ ...base, message: { reactionMessage: { text: "👍" } } })).toBe(false);
    expect(engine.isChatActivity({ ...base, message: { protocolMessage: { type: 0 } } })).toBe(false);
  });
  it("the message path asks before it makes or moves a chat", async () => {
    const source = await readFile(new URL("../../whatsapp-bridge/src/bridge-server.js", import.meta.url), "utf8");
    const start = source.indexOf("const processIncomingMessage = async");
    const body = source.slice(start, source.indexOf("normalizeMessageContent(msg.message)", start));
    expect(body).toMatch(/if \(this\.isChatActivity\(msg\)\) addOrUpdateChat\(/);
    expect(body).not.toMatch(/\n\s*addOrUpdateChat\(\{ id: jid, name: verifiedName/);
  });
});
