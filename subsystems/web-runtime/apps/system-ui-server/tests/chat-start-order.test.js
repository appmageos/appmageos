// Chat usage.md U3: what starts when, also when there is no room for the copy before the chats are changed. The service
// registry, Chat's service and the WhatsApp manager are the real ones; only the bridge's process is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import ChatRpc from "../src/server/rpc/ChatRpc.js.transpiled.mjs";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";
import { ChatOpening } from "../src/server/chat/ChatOpening.js";
import { chatHome, ANN } from "./helpers/chat-service.js";

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** By a clock of its own: these tests move Date. */
async function until(check, what) {
  for (const end = performance.now() + 5000; !check();) { if (performance.now() > end) throw new Error(`Waited in vain for ${what}`); await wait(5); }
}

/** A session's start on a folder that already has chats. `log` is what happened, in order. */
async function session({ free }) {
  const home = await chatHome(), first = await home.start();
  await home.chat(first);
  await first.storage.sqliteDb.exec("PRAGMA user_version = 0"); // as an update finds it
  await home.crash(first);

  const s = { log: [], free, rpcErrors: [] }, io = new EventEmitter(); io.setMaxListeners(50);
  const registry = new ServiceRegistry(), context = new RequestContext();
  const app = { io, getContextManager: () => context, getEventManager: () => ({ local: io }), getService: (name) => registry.getService(name) };
  class Chat extends UnifiedChatService {
    constructor(server, config) {
      super(server, config);
      this.storage = new ChatStorage({ baseDir: home.dir, changeOptions: { freeBytes: async () => s.free } });
      this.blobStore = new ChatBlobStore({ baseDir: home.dir });
      const init = this.storage.init.bind(this.storage);
      this.storage.init = async () => { try { await init(); s.log.push("open"); } catch (error) { s.log.push("no room"); throw error; } };
      const recover = this.outbox.recover.bind(this.outbox);
      this.outbox.recover = async () => { s.log.push("outbox"); return recover(); };
    }
  }
  class Bridges extends WhatsAppBridgeManager {
    async _ensureBridge(id) { s.log.push("bridge starts"); const bridge = { socketPath: home.dir, client: { connected: true, call: async (m) => { if (m === "connect") s.log.push("connect"); return m === "getChats" ? [] : null; }, destroy() {} } }; this._bridges.set(id, bridge); return bridge; }
    async _syncInitialWhatsAppChats() {}
  }
  registry.registerService("UnifiedChatService", Chat).registerService("WhatsAppBridgeManager", Bridges)
    .registerService("UserAccountService", () => {}).registerService("OSNotificationService", { addNotification: async () => {} }).registerService("UnifiedContactsService", { getContact: async () => null, searchContacts: async () => [] });
  const accounts = { listAccounts: () => [{ id: "wa_1", providerId: "whatsapp", health: "connected" }] };
  app.getService = (name) => (name === "UserAccountService" ? Promise.resolve(accounts) : registry.getService(name));
  await registry.initialize(app);
  const opening = ChatOpening.of(app); opening.againMs = 25;
  const rpc = new ChatRpc(null, Object.create(app));
  return Object.assign(s, {
    opening, rpc, io,
    boot: () => Promise.allSettled([registry.getService("UnifiedChatService"), registry.getService("WhatsAppBridgeManager")]),
    async close() { await registry.destroy?.(); await home.close(); }
  });
}

test("U3: chats are opened first, then what waits is looked through, then WhatsApp is connected", async () => {
  const s = await session({ free: 1e12 });
  try {
    await s.boot();
    await until(() => s.log.filter((e) => e === "connect").length === 2, "both of Chat's starts of the connection");
    assert.deepEqual(s.log, ["open", "outbox", "bridge starts", "connect", "connect"]);
  } finally { await s.close(); }
});

test("U3: without room nothing of Chat starts, no bridge either; it opens by itself and then starts as always", async () => {
  const s = await session({ free: 0 }), now = Date.now;
  let ahead = 0; Date.now = () => now() + ahead;
  try {
    const started = await s.boot();
    assert.deepEqual(started.map((r) => r.status), ["rejected", "rejected"]);
    await assert.rejects(s.rpc.getConversations({}), (error) => {
      assert.equal(error.code, "WAITS_TO_OPEN"); assert.match(error.message, /^Chat is waiting for free space\. It needs .* No message is lost\.$/u);
      assert.equal(error.details.app, "chat"); assert.equal(error.details.freeBytes, 0); assert.ok(error.details.neededBytes > 0);
      return true;
    });
    ahead += 20_000; // past the time in which the registry repeats an error
    await until(() => s.log.length > 1, "another try");
    await wait(150);
    assert.deepEqual([...new Set(s.log)], ["no room"], "no outbox, no bridge");
    s.free = 1e12; s.log.length = 0;
    const pushing = setInterval(() => { ahead += 20_000; }, 20);
    try { await until(() => s.log.filter((e) => e === "connect").length === 2, "Chat to open by itself"); await wait(100); } finally { clearInterval(pushing); }
    assert.deepEqual(s.log, ["open", "outbox", "bridge starts", "connect", "connect"], "the same start, once");
    assert.equal(s.opening.waits, null);
    assert.deepEqual((await s.rpc.getConversations({ includeEmpty: true })).map((c) => c.providerConversationId), [ANN]);
  } finally { Date.now = now; await s.close(); }
});

test("U3: a copy that does not come out whole is not made again for each use", async () => {
  const s = await session({ free: 0 });
  try {
    await s.boot();
    s.opening.waits.details.reason = "COPY_NOT_WHOLE";
    assert.throws(() => s.opening.begin(), { code: "WAITS_TO_OPEN" });
    s.opening.tried -= s.opening.copyAgainMs;
    s.opening.begin();
  } finally { await s.close(); }
});
