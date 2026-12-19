import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import { WhatsAppBridgeServer } from "../../whatsapp-bridge/src/bridge-server.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import WhatsAppProvider from "../src/server/accounts/providers/WhatsAppProvider.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";

class MockAppServer {
  constructor() {
    this.isTestEnvironment = true;
    this.services = new Map();
    this.events = [];
    this.io = {
      emit: (event, data) => this.events.push({ event, data }),
      on: () => {}
    };
  }
  async getService(name) {
    return this.services.get(name) || null;
  }
}

test("WhatsAppBridgeServer runs on narrow Unix socket and handles RPC methods and events", async () => {
  const accountId = `test_wa_${Date.now()}`;
  const socketPath = path.join(os.tmpdir(), `test_wa_${Date.now()}.sock`);
  const stateDir = path.join(os.tmpdir(), `test_wa_state_${Date.now()}`);

  const server = new WhatsAppBridgeServer({ accountId, socketPath, stateDir, isTest: true });
  await server.start();

  assert.equal(fs.existsSync(socketPath), true, "Unix socket must exist on disk");

  const appServer = new MockAppServer();
  const manager = new WhatsAppBridgeManager(appServer);
  appServer.services.set("WhatsAppBridgeManager", manager);

  // Override socket path resolution to our test socket
  manager.getSocketPath = () => socketPath;

  // 1. Check initial status
  const status1 = await manager.getStatus(accountId);
  assert.equal(status1.status, "disconnected");
  assert.equal(status1.isPaired, false);

  // 2. Start Pairing Flow -> generates QR code
  const pairResult = await manager.startPairing(accountId);
  assert.equal(pairResult.status, "qr_ready");
  assert.ok(pairResult.qrCode, "QR Code must be emitted for pairing");

  // 3. Simulate phone scanning QR code
  await server.engine.simulateSuccessfulPairing("+919876543210", "Alex");

  const status2 = await manager.getStatus(accountId);
  assert.equal(status2.status, "connected");
  assert.equal(status2.user.phone, "+919876543210");
  assert.equal(status2.user.name, "Alex");

  // 4. Send outgoing message through bridge
  const sendRes = await manager.sendMessage(accountId, {
    conversationId: "1234567890@s.whatsapp.net",
    text: "Hello from AppMageOS sandboxed bridge!"
  });
  assert.equal(sendRes.status, "sent");
  assert.ok(sendRes.providerMessageId);

  // Clean up
  await manager.stopBridge(accountId);
  await server.stop();
  try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch {}
});

test("WhatsAppProvider integrates with UnifiedChatService and canonical message schemas", async () => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-wa-integration-"));
  const previousConfigHome = process.env.XDG_CONFIG_HOME;
  const previousDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_CONFIG_HOME = path.join(testRoot, "config");
  process.env.XDG_DATA_HOME = path.join(testRoot, "data");

  const appServer = new MockAppServer();
  const accountService = new UserAccountService(appServer);
  const chatService = new UnifiedChatService(appServer);
  const bridgeManager = new WhatsAppBridgeManager(appServer);

  appServer.services.set("UserAccountService", accountService);
  appServer.services.set("UnifiedChatService", chatService);
  appServer.services.set("WhatsAppBridgeManager", bridgeManager);

  try {
    await accountService.onServerStart();
    await chatService.initialize();
    await bridgeManager.onServerStart();

  const provider = accountProviderRegistry.getProvider("whatsapp");
  assert.ok(provider, "WhatsApp provider must be registered");
  assert.equal(WhatsAppProvider.category, "messaging_chat");

  // Add sandboxed WhatsApp account
  const account = await accountService.addAccount({
    providerId: "whatsapp",
    label: "Personal WhatsApp",
    username: "+919876543210",
    displayName: "Alex",
    credentials: { paired: true, accountId: "acc_wa_main" }
  });

  assert.equal(account.providerId, "whatsapp");

  // Ingest raw message from bridge into UnifiedChatService
  const canonical = await chatService.ingestRawChat(account.id, {
    id: "wa_msg_999",
    conversationId: "9876543210@s.whatsapp.net",
    conversationTitle: "Alice",
    senderId: "9876543210@s.whatsapp.net",
    senderName: "Alice",
    text: "Hey! Let's test the WhatsApp bridge.",
    status: "delivered"
  });

  assert.equal(canonical.parts[0].textContent, "Hey! Let's test the WhatsApp bridge.");
  assert.equal(canonical.senderName, "Alice");

  const convs = await chatService.getConversations();
  assert.equal(convs.length, 1);
  assert.equal(convs[0].title, "Alice");
  assert.equal(convs[0].unreadCount, 1);

  // Quick reply
  const reply = await chatService.quickReply(convs[0].id, "Bridge works perfectly!");
  assert.equal(reply.parts[0].textContent, "Bridge works perfectly!");
  assert.equal(reply.senderIdentityId, "me");

    await accountService.onServerStop();
    await bridgeManager.onServerStop();
    await chatService.destroy();
  } finally {
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfigHome;
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousDataHome;
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});
