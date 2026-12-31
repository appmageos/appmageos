// The real chat service with its real storage in a temporary folder. WhatsApp is a stand-in that only writes down what
// it is asked to send: nothing ever leaves the test.
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedChatService from "../../src/server/services/UnifiedChatService.js";
import { ChatStorage } from "../../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../../src/server/chat/ChatBlobStore.js";

export const ANN = "15550001111@s.whatsapp.net", BEN = "15550002222@s.whatsapp.net";
export const NOT_CONNECTED = "WhatsApp bridge not connected (state: connecting)";

/** A WhatsApp that takes messages. `fail` may be set to an error message, `gate` to a promise each send waits for. */
export function fakeWhatsApp() {
  const wa = { sent: [], tried: 0, fail: null, gate: null, onNumber: null, media: null, starts: 0, asked: [], ids: 0, groups: [], onGroup: null, onMembers: null };
  wa.number = ({ phone }) => wa.onNumber ? wa.onNumber(phone) : { jid: `${phone.replace(/\D/gu, "")}@s.whatsapp.net`, exists: true };
  const take = async (kind, accountId, payload) => {
    wa.tried += 1;
    const fail = wa.fail; // as it was when the attempt began
    if (wa.gate) await wa.gate;
    if (fail) throw new Error(fail);
    wa.sent.push({ kind, accountId, ...payload });
    return { providerMessageId: payload.messageId, status: "sent" };
  };
  wa.manager = {
    // As in the real manager: its methods start a bridge that isn't running; `_bridges` holds the running ones.
    _bridges: new Map([["wa_1", { client: { connected: true, call: async (method, p) => { wa.asked.push([method, p]); return method === "onWhatsApp" ? wa.number(p) : method === "sendPresence" ? { success: true } : /^group/u.test(method) ? wa.onMembers(method, p) : null; } } }]]),
    ensureBridge: async (id) => { wa.starts += 1; const bridge = { client: { connected: true, call: async () => null } }; wa.manager._bridges.set(id, bridge); return bridge; },
    allocateMessageId: async () => `3EB0${String(++wa.ids).padStart(4, "0")}`,
    sendMessage: (id, p) => take("text", id, p), sendMedia: (id, p) => take("media", id, p),
    onWhatsApp: async (id, p) => { await wa.manager.ensureBridge(id); return wa.number(p); },
    createGroup: async (_id, p) => { wa.groups.push(p); return wa.onGroup ? wa.onGroup(p) : { id: "120363000000000001@g.us", subject: p.subject }; },
    downloadMessageMedia: async (_id, p) => wa.media(p),
    chatModify: async () => { throw new Error(NOT_CONNECTED); }, sendPresence: async (id) => { await wa.manager.ensureBridge(id); }, getStatus: async () => ({ isPaired: true, historySync: { state: "complete", lastEventAt: 1 } }),
    requestFullResync: async () => {}, _syncInitialWhatsAppChats: async () => {}
  };
  return wa;
}

export async function chatHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chat-p8-"));
  const open = [];
  const home = {
    dir, wa: fakeWhatsApp(), events: [], notices: [], contacts: [], io: null,
    accounts: () => [{ id: "wa_1", providerId: "whatsapp", label: "WhatsApp", health: "offline" }],
    /** A session start: a new service on the same folder. */
    async start({ Service = UnifiedChatService, Storage = ChatStorage, BlobStore = ChatBlobStore, options = {} } = {}) {
      const io = home.io = new EventEmitter();
      const services = {
        WhatsAppBridgeManager: home.wa.manager,
        UserAccountService: { listAccounts: () => home.accounts() },
        OSNotificationService: { addNotification: async (n) => { home.notices.push(n); } },
        UnifiedContactsService: { getContact: async (id) => home.contacts.find((c) => c.id === id) || null, searchContacts: async () => home.contacts }
      };
      const service = new Service({
        io: { emit: (event, payload) => { home.events.push([event, payload]); io.emit(event, payload); }, on: (event, fn) => io.on(event, fn) },
        getEventManager: () => ({ local: io }), getService: async (name) => services[name] || null
      });
      service.storage = new Storage({ baseDir: dir, ...options });
      service.blobStore = new BlobStore({ baseDir: dir });
      await service.initialize();
      clearTimeout(service._accountSyncTimer);
      await service.storage.upsertSource({ id: "wa_1", accountId: "wa_1", providerType: "whatsapp", displayName: "WhatsApp" });
      open.push(service);
      return service;
    },
    /** The session ends without a goodbye (a crash, a power cut). */
    async crash(service) { service._outbox && (service._outbox.stopped = true); service.online?.stop(); await service.storage.sqliteDb.close(); open.splice(open.indexOf(service), 1); },
    connected: () => home.io.emit("whatsapp-connection-state", { accountId: "wa_1", status: "connected" }),
    chat: (service, address = ANN, title = "Ann") => service.storage.upsertConversation({ sourceId: "wa_1", providerConversationId: address, kind: "direct", title }),
    async file(name, content = name) { const p = path.join(dir, name); await writeFile(p, content); return p; },
    states: (id) => home.events.filter(([e, m]) => e.startsWith("chat-message-") && m?.id === id).map(([, m]) => m.outbox?.status || m.localState),
    async close() {
      for (const s of open) { s.outbox.answerMs = 0; await s.outbox.settle(50); await s.destroy().catch(() => {}); }
      await rm(dir, { recursive: true, force: true });
    }
  };
  return home;
}

export async function withChat(run) {
  const home = await chatHome();
  try { await run(home); } finally { await home.close(); }
}

export async function until(check, what = "it", ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited in vain for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
