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
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import { ChatStorage } from "../src/server/chat/ChatStorage.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";
import { chatSendFailure } from "../src/server/chat/ChatOutbox.js";

const OLD = "+12025550111", NEW = "+12025550122", ALL = [2, 1, 1];
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done, what) => {
  for (const end = Date.now() + 20_000; !done();) { assert.ok(Date.now() < end, `${what} did not happen`); await pause(5); }
};

async function withHome(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-number-")), home = { dir, notices: [], contacts: new Set(), session: null, reports: [] };
  const accountsPath = path.join(dir, "accounts.json"), me = { uid: process.getuid(), username: "demo", ownerId: "user:demo", home: dir };
  home.saved = async () => Object.fromEntries([JSON.parse(await readFile(accountsPath, "utf8"))].flatMap((kept) => kept.accounts || kept).map((a) => [a.id, a.username]));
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
    const connected = manager._handleBridgeConnected.bind(manager);
    manager._handleBridgeConnected = (...report) => { const taken = connected(...report); home.reports.push(taken); return taken; };
    home.session = { manager, accounts, chat, bridge };
  };
  /** Waits until a connection that ACT brings about was heard of and dealt with, however busy the computer is. With `held`, only until it waits for its turn. */
  home.heard = async (act, { held = false } = {}) => {
    const before = home.reports.length;
    await act();
    await until(() => home.reports.length > before, "the report of the connection");
    await (held ? pause() : Promise.all(home.reports));
  };
  /** The link that is there comes up: no QR code. */
  home.connect = async (phone, id = "wa_1", how = {}) => {
    await home.session.manager.ensureBridge(id);
    await home.heard(() => home.session.bridge.engine.simulateSuccessfulPairing(phone, "Demo"), how);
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
  for (let i = 0; i < 200 && (await home.saved()).wa_1; i++) await pause(50); // the old account goes in several written steps
  assert.deepEqual([await home.left(), Object.keys(await home.saved())], [ALL, ["wa_2"]], "its chats go on under the new link");
}));

test("a message sent after another number was linked, but before this service knows of it, waits", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  const { manager, bridge } = home.session, send = () => manager._send("wa_1", "sendMessage", { conversationId: "12025550199@s.whatsapp.net", text: "Hello" });
  assert.equal((await send()).status, "sent");
  bridge.engine.user = { id: `${NEW}@s.whatsapp.net`, phone: NEW }; // connected there; the news is still on its way
  assert.equal(chatSendFailure(await send().catch((error) => error)).status, "waiting");
  await home.connect(NEW);
  assert.equal((await send()).status, "sent");
}));

test("an account that shows the number it had sends while another account's turn takes long", () => withHome(async (home) => {
  await home.save([["wa_1", OLD]]);
  await home.start();
  const { manager } = home.session;
  let go;
  manager._connectedTurn = new Promise((resolve) => { go = resolve; });
  await home.connect(OLD, "wa_1", { held: true });
  assert.equal(manager._numberUnchecked.has("wa_1"), false);
  await home.connect(NEW, "wa_1", { held: true });
  assert.equal(manager._numberUnchecked.has("wa_1"), true, "another number is looked at first");
  go(); await Promise.all(home.reports);
}));

test("the connection of an account: what is said after a restart is true, and which accounts connect doesn't change", () => withHome(async (home) => {
  const say = () => { const { health, connection } = home.session.accounts.getAccount("wa_1"); return [health, connection?.state]; };
  await home.start();
  await home.link(OLD);
  await home.session.manager._handleBridgeDisconnected("wa_1", { status: "disconnected" });
  assert.deepEqual(say(), ["connected", "disconnected"], "in use, and not reached now");
  assert.equal((await home.session.chat.getSources()).find((s) => s.id === "wa_1").connection, "disconnected");
  await home.connect(OLD);
  assert.deepEqual(say(), ["connected", "connected"]);
  await home.start();
  assert.deepEqual(say(), ["connected", "disconnected"], "not connected yet, whatever was saved");
  assert.ok(home.session.accounts.getAccount("wa_1").connection.lastConnectedAt);
  await home.connect(OLD);
  await home.session.manager._handleBridgeDisconnected("wa_1", { status: "logged_out" });
  await home.session.manager._handleBridgeDisconnected("wa_1", { status: "disconnected" }); // it tried once more
  await home.start();
  assert.deepEqual(say(), ["connected", "logged_out"], "unlinked stays said, and the account still connects at a start as before");
  await home.connect(OLD);
  assert.deepEqual(say(), ["connected", "connected"]);
}));

test("every report of a lost connection is passed on as often as before: Chat asks the bridges to connect with each", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  const { manager } = home.session, seen = [];
  for (const event of ["user-accounts-changed", "online-accounts-changed"]) manager.appServer.io.on(event, () => seen.push(event));
  for (let i = 0; i < 2; i += 1) await manager._handleBridgeDisconnected("wa_1", { status: "disconnected" });
  assert.deepEqual(seen, ["user-accounts-changed", "online-accounts-changed", "user-accounts-changed", "online-accounts-changed"]);
}));

test("an account that is handed out can't be changed by its reader; the choice to sync contacts is saved", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  const { accounts } = home.session;
  assert.throws(() => { accounts.getAccount("wa_1").health = "disconnected"; }, TypeError);
  assert.throws(() => { accounts.listAccounts()[0].services.contacts.enabled = false; }, TypeError);
  await UnifiedContactsService.prototype.setSourceSyncEnabled.call({ storage: { sources: new Map() }, userAccountService: accounts, log: { warn() {} }, removeSource: async () => {}, syncSource: async () => {} }, "wa_1", false);
  await home.start();
  assert.equal(home.session.accounts.getAccount("wa_1").services.contacts.enabled, false);
}));

test("the notice about another number is in the person's language", () => withHome(async (home) => {
  await home.start();
  const { manager } = home.session, service = manager.appServer.getService;
  manager.appServer.getService = async (name) => (name === "OSConfigurationService" ? { getSettings: async () => ({ language: "es" }) } : service(name));
  await home.link(OLD); await home.link(NEW);
  assert.deepEqual(home.notices, ["Se vinculó otro número de WhatsApp"]);
}));

for (const crashed of ["the session server and its bridge", "only the session server"]) test(`a QR code was shown, then ${crashed} ended: a scan with another number still clears the old number's chats, once`, () => withHome(async (home) => {
  /** The next session start; the one before never heard of the scan. */
  const scanned = async (phone) => {
    await home.start();
    const { manager, bridge } = home.session;
    if (crashed.startsWith("only")) await home.heard(() => { bridge.engine.simulateSuccessfulPairing(phone, "Demo"); return manager.ensureBridge("wa_1"); }); else await home.connect(phone);
  };
  await home.start();
  await home.link(OLD);
  await home.write();
  home.session.bridge.engine.status = "disconnected";
  assert.equal((await home.session.manager.startPairing("wa_1")).status, "qr_ready");
  await scanned(NEW);
  assert.deepEqual([await home.left(), home.contacts.size, await home.saved()], [[0, 0, 0], 0, { wa_1: NEW }]);
  await home.write();
  await home.stop();
  await home.save([["wa_1", OLD]]); // a wrong note after that is no new link
  await scanned(NEW);
  assert.deepEqual([await home.left(), await home.saved()], [ALL, { wa_1: NEW }]);
}));

test("a connection that was cut off while it waited for its turn isn't said to be there", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  const { manager, bridge, accounts } = home.session, state = () => accounts.getAccount("wa_1").connection.state;
  let go;
  manager._connectedTurn = new Promise((resolve) => { go = resolve; });
  await home.connect(OLD, "wa_1", { held: true });
  bridge.engine.emit("connection-state", { status: "disconnected" });
  await until(() => manager._lastReport.get("wa_1") === "disconnected", "the report of the lost connection");
  go(); await Promise.all(home.reports);
  assert.equal(state(), "disconnected");
  await home.connect(OLD);
  assert.equal(state(), "connected");
}));

test("an account that was only missing in the list for a moment can connect again; a removed one can't", () => withHome(async (home) => {
  await home.start();
  await home.link(OLD);
  await home.write();
  const { manager, accounts } = home.session, { getAccount } = accounts;
  accounts.getAccount = () => null;
  await home.connect(OLD);
  accounts.getAccount = getAccount;
  await home.connect(OLD);
  assert.deepEqual([await home.left(), (await home.session.chat.getSources()).find((s) => s.id === "wa_1").connection], [ALL, "connected"]);
  await manager.removeAccount("wa_1");
  await assert.rejects(manager.ensureBridge("wa_1"), /not connected/u);
}));
