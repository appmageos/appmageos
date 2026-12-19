// A newly added online account reaches the services that act on it (2026-12-04: a Google
// account's contacts never synced; contacts reacted only to "connected", and mail, storage and
// CLI runtimes subscribed with methods the session event manager does not have).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import UnifiedContactsService, { NEW_ACCOUNT_SYNC_DELAY_MS } from "../src/server/services/UnifiedContactsService.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";

// The session server's shapes (user-session-server SessionServer.js): io.on hears io.emit,
// and getEventManager() is { local: EventEmitter, emit, fireLocal }.
function sessionAppServer() {
  const ioHandlers = new Map();
  const local = new EventEmitter();
  return {
    io: {
      on: (e, h) => { if (!ioHandlers.has(e)) ioHandlers.set(e, []); ioHandlers.get(e).push(h); },
      off() {},
      emit: (e, d) => (ioHandlers.get(e) || []).forEach((h) => h(d)),
    },
    getEventManager: () => ({ local, emit: (t, d) => local.emit(t, d), fireLocal: (t, d) => local.emit(t, d) }),
    getService: async () => null,
    local,
  };
}

test("contacts syncs an account soon after it is added", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const appServer = sessionAppServer();
  const contacts = new UnifiedContactsService(appServer);
  contacts.storage = { init: async () => {}, sources: new Map(), lists: new Map(), listMembers: new Map(), rawContacts: new Map(), contactData: new Map() };
  const synced = [];
  contacts.syncSource = async (id) => { synced.push(id); return { success: true }; };
  await contacts.initialize();
  appServer.io.emit("online-accounts-changed", { action: "added", account: { id: "acc_google_1" } });
  assert.deepEqual(synced, []);
  t.mock.timers.tick(NEW_ACCOUNT_SYNC_DELAY_MS);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(synced, ["acc_google_1"]);
});

test("mail reconciles its sync loop when accounts change", async () => {
  const appServer = sessionAppServer();
  const mail = new UnifiedMailService(appServer);
  mail.storage = { init: async () => {}, close: async () => {} };
  mail._startSyncLoop = () => {};
  let reconciled = 0;
  mail._reconcileSyncLoop = async () => { reconciled++; };
  await mail.onServerStart();
  appServer.getEventManager().fireLocal("online-accounts-changed", { action: "added", account: { id: "a" } });
  assert.equal(reconciled, 1);
  await mail.onServerStop();
  appServer.getEventManager().fireLocal("online-accounts-changed", { action: "removed", accountId: "a" });
  assert.equal(reconciled, 1, "unsubscribed on stop");
});
