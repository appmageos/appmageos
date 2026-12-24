// A WhatsApp account that was linked with another number lost its chats at every later connection: the new number was
// written to a copy of the account, so it always looked like another one again (found 2026-12-23 in 0.3.0). Chats may go
// only with a link the person has just made. Real services and the real bridge in a temporary folder; no WhatsApp.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WhatsAppBridgeServer } from "../../whatsapp-bridge/src/bridge-server.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";

const OLD = "+12025550111", NEW = "+12025550122", ALL = [2, 1, 1];
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function withHome(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-number-")), home = { dir, notices: [], contacts: new Set(), session: null };
  const accountsPath = path.join(dir, "accounts.json"), me = { uid: process.getuid(), username: "demo", ownerId: "user:demo", home: dir };
  home.saved = async () => Object.fromEntries(JSON.parse(await readFile(accountsPath, "utf8")).map((a) => [a.id, a.username]));
  home.save = (accounts) => writeFile(accountsPath, JSON.stringify(accounts.map(([id, username]) => ({ id, providerId: "whatsapp", ownerId: "user:demo", scope: "user", assignedUid: me.uid, username, label: "WhatsApp", health: "offline" }))));
  home.stop = async () => {
    const { manager, accounts, chat, bridge } = home.session;
    await manager.destroy(); await accounts.destroy(); await chat.destroy(); await bridge.stop();
    home.session = null;
  };
  /** A session start on the same folder. The bridge is the one of `id`. */
  home.start = async (id = "wa_1") => {
    if (home.session) await home.stop();
    const io = new EventEmitter(), services = {
      OSIdentityService: { getCurrentUser: () => me, resolveUserByUid: () => me },
      OSNotificationService: { addNotification: async (n) => { home.notices.push(n.title); } },
      UnifiedContactsService: { removeSource: async (source) => { home.contacts.delete(source); } }
    };
    const app = { isTestEnvironment: true, io, getEventManager: () => ({ local: io, fireLocal() {} }), getService: async (name) => services[name] || null };
    const socketPath = path.join(dir, "bridge.sock"), bridge = new WhatsAppBridgeServer({ accountId: id, socketPath, stateDir: path.join(dir, "state"), isTest: true });
    await bridge.start();
    const accounts = services.UserAccountService = new UserAccountService(app);
    accounts.accountsPath = accountsPath;
    await accounts.initialize();
    const chat = services.UnifiedChatService = new UnifiedChatService(app);
    chat.storage = new ChatStorage({ baseDir: dir }); chat.blobStore = new ChatBlobStore({ baseDir: dir });
    await chat.initialize();
    const manager = services.WhatsAppBridgeManager = new WhatsAppBridgeManager(app);
    manager.getSocketPath = () => socketPath; manager._accountStateDirs = () => [];
    home.session = { manager, accounts, chat, bridge };
  };
  /** The link that is there comes up: no QR code. */
  home.connect = async (phone, id = "wa_1") => {
    await home.session.manager.ensureBridge(id);
    home.session.bridge.engine.simulateSuccessfulPairing(phone, "Demo");
    await pause();
  };
  /** The person scans a new QR code. */
  home.link = async (phone, id = "wa_1") => {
    home.session.bridge.engine.status = "disconnected";
    assert.equal((await home.session.manager.startPairing(id)).status, "qr_ready");
    await home.connect(phone, id);
  };
  home.write = async (id = "wa_1") => {
    const { storage } = home.session.chat;
    await storage.upsertSource({ id, accountId: id, providerType: "whatsapp", displayName: "WhatsApp" });
    const conv = await storage.upsertConversation({ sourceId: id, providerConversationId: "12025550199@s.whatsapp.net", kind: "direct", title: "Ann" });
    for (const localState of ["received", "queued"]) await storage.saveMessage({ id: `${id}_${localState}`, conversationId: conv.id, sourceId: id, isFromSelf: localState === "queued", localState, sentAt: new Date(1e12).toISOString() }, [{ id: `p_${id}_${localState}`, kind: "text", textContent: localState }]);
    await storage.saveDraft(conv.id, "Half written");
    home.contacts.add(`source_${id}`);
  };
  home.left = () => Promise.all(["messages", "chat_drafts", "conversations"].map(async (table) => (await home.session.chat.storage.sqliteDb.get(`SELECT COUNT(*) AS n FROM ${table}`)).n));
  try { await run(home); } finally { if (home.session) await home.stop(); await rm(dir, { recursive: true, force: true }); }
}

test("linked with another number: the old number's chats go once, and what comes after stays at every connection and restart", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  assert.deepEqual(await home.saved(), { wa_1: OLD });
  await home.write();
  await home.link(NEW);
  assert.deepEqual([await home.left(), home.contacts.size, home.notices.length], [[0, 0, 0], 0, 1]);
  await home.write();
  for (const when of ["the next connection", "a restart", "a second restart"]) {
    if (when !== "the next connection") await home.start();
    await home.connect(NEW);
    assert.deepEqual([await home.left(), [...home.contacts], home.notices.length], [ALL, ["source_wa_1"], 1], when);
  }
  assert.deepEqual(await home.saved(), { wa_1: NEW });
}));

test("an account whose saved number is still the old one keeps everything, and the number is put right", () => withHome(async (home) => {
  await home.save([["wa_1", OLD]]);
  await home.start();
  await home.write();
  for (const when of ["the first start", "the next one"]) {
    if (when !== "the first start") await home.start();
    await home.connect(NEW);
    assert.deepEqual([await home.left(), [...home.contacts], home.notices], [ALL, ["source_wa_1"], []], when);
    assert.deepEqual(await home.saved(), { wa_1: NEW });
  }
}));

test("another account under the same saved number is replaced only by a link just made", () => withHome(async (home) => {
  await home.save([["wa_1", OLD], ["wa_2", OLD]]);
  await home.start("wa_2");
  await home.write("wa_1");
  await home.connect(OLD, "wa_2");
  assert.deepEqual([await home.left(), Object.keys(await home.saved())], [ALL, ["wa_1", "wa_2"]]);
  await home.link(OLD, "wa_2");
  assert.deepEqual([await home.left(), Object.keys(await home.saved())], [[0, 0, 0], ["wa_2"]]);
}));
