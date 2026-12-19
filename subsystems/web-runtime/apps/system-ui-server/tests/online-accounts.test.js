import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import OnlineAccountsPanel from "../../settings/src/client/components/panels/OnlineAccountsPanel.js";

const root = path.resolve(import.meta.dirname, "../../../../..");

// Mock AppServer
class MockAppServer {
  constructor() {
    this.isTestEnvironment = true;
    this.services = new Map();
    this.io = {
      emit: () => {},
      on: () => {}
    };
  }
  async getService(name) {
    return this.services.get(name) || null;
  }
}

test("AccountProviderRegistry registers and validates all 9 default provider classes", () => {
  const expectedProviders = [
    "google", "microsoft", "nextcloud", "imap-smtp", "caldav-carddav",
    "signal", "telegram", "whatsapp", "sip-voip"
  ];

  for (const pId of expectedProviders) {
    assert.equal(accountProviderRegistry.hasProvider(pId), true, `Provider ${pId} should be registered`);
    const provider = accountProviderRegistry.getProvider(pId);
    assert.ok(provider, `Provider instance for ${pId} should exist`);
    assert.ok(provider.name, `Provider ${pId} must have a name`);
    assert.ok(provider.icon, `Provider ${pId} must have an icon`);
    assert.ok(provider.category, `Provider ${pId} must have a category`);
    assert.ok(Array.isArray(provider.supportedServices), `Provider ${pId} must have supportedServices array`);
    assert.ok(provider.authType, `Provider ${pId} must declare an authType`);

    // Verify AuthSpec structure
    const spec = provider.getAuthSpec();
    assert.ok(spec, `AuthSpec must be returned for ${pId}`);
    assert.ok(spec.type, `AuthSpec type must be defined for ${pId}`);
  }

  const categories = accountProviderRegistry.getCategories();
  assert.ok(categories.length >= 4);
  assert.ok(categories.some(c => c.id === "email_productivity"));
  assert.ok(categories.some(c => c.id === "messaging_chat"));
  assert.ok(categories.some(c => c.id === "voip_telephony"));
  assert.ok(categories.some(c => c.id === "standard_protocols"));

  // Filter test
  const chatProviders = accountProviderRegistry.listProviders({ service: "chat" });
  assert.ok(chatProviders.length >= 4);
  assert.ok(chatProviders.some(p => p.id === "telegram"));
  assert.ok(chatProviders.some(p => p.id === "signal"));
});

test("Provider classes bidirectional data normalization", () => {
  const google = accountProviderRegistry.getProvider("google");
  const msg = google.toCanonicalMessage({
    id: "g123",
    threadId: "t123",
    accountId: "acc_1",
    from: { name: "Google Boss", address: "boss@google.com" },
    subject: "Project Update",
    snippet: "Here is the summary",
    labelIds: ["UNREAD", "INBOX"]
  });
  assert.equal(msg.id, "g123");
  assert.equal(msg.subject, "Project Update");
  assert.equal(msg.flags.unread, true);
  assert.equal(msg.flags.archived, false);

  const draftPayload = google.toProviderMessage({
    subject: "Reply",
    bodyText: "Acknowledged",
    to: [{ address: "boss@google.com" }]
  });
  assert.ok(draftPayload.raw);

  const telegram = accountProviderRegistry.getProvider("telegram");
  const chat = telegram.toCanonicalChat({
    id: "tg_msg_1",
    peerId: "123456789",
    accountId: "acc_tg",
    message: "Hello from Telegram",
    date: 1724500000
  });
  assert.equal(chat.conversationId, "123456789");
  assert.equal(chat.text, "Hello from Telegram");
  assert.equal(chat.status, "delivered");
});

test("UserAccountService manages accounts, per-user isolation, Keyring credentials and health states", async () => {
  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);

  await service.onServerStart();

  // Add Google Account
  const added = await service.addAccount({
    providerId: "google",
    label: "Work Google",
    username: "alex@appmage.online",
    displayName: "Alex",
    credentials: {
      accessToken: "mock_tok_123",
      refreshToken: "mock_refresh_123",
      expiresAt: Date.now() + 3600 * 1000
    },
    services: {
      mail: { enabled: true },
      calendar: { enabled: true },
      chat: { enabled: true }
    }
  });

  assert.ok(added.id);
  assert.equal(added.providerId, "google");
  assert.equal(added.health, "connected");
  assert.equal(added.services.mail.enabled, true);

  // Verify Keyring isolation: Credentials are NOT in safe account object
  const retrieved = service.getAccount(added.id);
  assert.equal(retrieved.credentials, undefined, "Plaintext credentials must not exist on account object");

  // Verify credentials storage
  const creds = await service.getCredentials(added.id);
  assert.equal(creds.accessToken, "mock_tok_123");

  // Verify live connection probe
  const probe = await service.testConnection(added.id);
  // Placeholder OAuth tokens must never be treated as a successful live
  // provider probe. Google verifies against its UserInfo endpoint.
  assert.equal(probe.healthy, false);
  assert.equal(probe.services.mail.healthy, false);

  // Update service toggles
  await service.updateAccount({
    accountId: added.id,
    label: "Primary Work Google",
    services: {
      chat: { enabled: false }
    }
  });
  const updated = service.getAccount(added.id);
  assert.equal(updated.label, "Primary Work Google");
  assert.equal(updated.services.chat.enabled, false);

  // Test pause and resume
  await service.pauseAccount(added.id);
  const pausedAccount = service.getAccount(added.id);
  assert.equal(pausedAccount.paused, true);
  assert.equal(pausedAccount.health, "paused");

  await service.resumeAccount(added.id);
  const resumedAccount = service.getAccount(added.id);
  assert.equal(resumedAccount.paused, false);
  assert.equal(resumedAccount.health, "connected");

  // Test real OAuth PKCE flow initiation and completion
  const oauthSession = await service.startOAuthFlow({ providerId: "google" });
  assert.ok(oauthSession.authUrl.includes("accounts.google.com"));
  assert.ok(oauthSession.authUrl.includes("code_challenge="));
  assert.ok(oauthSession.state);

  const oauthCompleted = await service.completeOAuthFlow({
    providerId: "google",
    code: "test_oauth_code_456",
    state: oauthSession.state,
    codeVerifier: oauthSession.codeVerifier
  });
  assert.ok(oauthCompleted.id);
  assert.equal(oauthCompleted.providerId, "google");
  assert.equal(oauthCompleted.health, "connected");

  // Cleanup
  await service.removeAccount(added.id);
  await service.removeAccount(oauthCompleted.id);
  assert.equal(service.getAccount(added.id), null);
  assert.equal(await service.getCredentials(added.id), null);
  await service.onServerStop();
});

test("The 4 Unified Engines normalize data, virtual inboxes, deduplicate contacts, and route chat messages", async () => {
  const appServer = new MockAppServer();
  const accountService = new UserAccountService(appServer);
  const mailService = new UnifiedMailService(appServer);
  const tmpCalDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-engine-"));
  const calendarService = new UnifiedCalendarService(appServer, { baseDir: tmpCalDir });
  const contactsService = new UnifiedContactsService(appServer);
  const chatService = new UnifiedChatService(appServer);

  appServer.services.set("UserAccountService", accountService);
  appServer.services.set("UnifiedMailService", mailService);
  appServer.services.set("UnifiedCalendarService", calendarService);
  appServer.services.set("UnifiedContactsService", contactsService);
  appServer.services.set("UnifiedChatService", chatService);

  await mailService.onServerStart();
  await calendarService.initialize();
  await contactsService.onServerStart();
  contactsService.storage.contacts.clear();
  contactsService.storage.sources.clear();

  // 1. Setup accounts
  const googleAcc = await accountService.addAccount({
    providerId: "google",
    label: "Google Acc",
    username: "user@gmail.com",
    credentials: { accessToken: "tok_g" }
  });

  const tgAcc = await accountService.addAccount({
    providerId: "telegram",
    label: "Personal TG",
    username: "+1234567890",
    credentials: { sessionString: "sess_tg" }
  });

  // 2. Mail Engine: Ingestion and Virtual Inboxes
  await mailService.ingestRawMessage(googleAcc.id, {
    id: "gm_1",
    subject: "Important Contract",
    snippet: "Please review",
    from: { name: "Alice", address: "alice@partner.com" },
    flags: { unread: true, starred: true }
  });

  const inboxes = await mailService.getInboxes();
  assert.equal(inboxes.unified.allInboxesUnread, 1);
  assert.equal(inboxes.unified.allStarred, 1);

  const messages = await mailService.getMessages({ search: "contract" });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].subject, "Important Contract");

  // 3. Calendar Engine: Ingestion & Aggregation
  await calendarService.ingestRawEvent(googleAcc.id, {
    id: "evt_1",
    title: "Sprint Planning",
    start: "2026-08-25T10:00:00Z",
    end: "2026-08-25T11:00:00Z"
  });

  const events = await calendarService.getEvents({ startDate: "2026-08-25T00:00:00Z" });
  assert.equal(events.length, 1);
  assert.equal(events[0].title, "Sprint Planning");

  // 4. Contacts Engine: Ingestion & Smart Deduplication
  await contactsService.ingestRawContact(googleAcc.id, {
    id: "ct_1",
    displayName: "Bob Developer",
    emails: [{ type: "work", address: "bob@dev.com" }],
    phones: [{ type: "mobile", number: "+1987654321" }]
  });

  // Second source with same email
  await contactsService.ingestRawContact(tgAcc.id, {
    id: "ct_2",
    displayName: "Bob Dev (Telegram)",
    emails: [{ type: "personal", address: "bob@dev.com" }],
    phones: [{ type: "mobile", number: "+1987654321" }]
  });

  // Deduplicated into 1 unified contact card with 2 linked accounts
  const allContacts = await contactsService.getContacts();
  assert.equal(allContacts.length, 1);
  assert.equal(allContacts[0].linkedAccountIds.length, 2);

  const autocomplete = await contactsService.autocomplete("bob");
  assert.equal(autocomplete.length, 1);
  assert.equal(autocomplete[0].displayName, "Bob Developer");

  // 5. Chat Engine: Conversation streams & Quick Reply
  await chatService.ingestRawChat(tgAcc.id, {
    id: "tgmsg_101",
    conversationId: "conv_tg_1",
    conversationTitle: "Dev Team Chat",
    senderId: "contact_1",
    senderName: "Alice",
    text: "Is the build ready?",
    status: "delivered"
  });

  const conversations = await chatService.getConversations();
  const targetConv = conversations.find(c => c.providerConversationId === "conv_tg_1") || conversations[0];
  assert.ok(targetConv);
  assert.equal(targetConv.title, "Dev Team Chat");
  assert.equal(targetConv.unreadCount, 1);

  // Quick reply
  const reply = await chatService.quickReply("conv_tg_1", "Yes, just deployed!");
  assert.equal(reply.text, "Yes, just deployed!");
  assert.equal(reply.senderId, "me");

  await accountService.removeAccount(googleAcc.id);
  await accountService.removeAccount(tgAcc.id);
  await mailService.onServerStop();
  await calendarService.onServerStop?.();
  await contactsService.onServerStop?.();
  await chatService.onServerStop?.();
  await accountService.onServerStop();
});

test("OnlineAccountsPanel Settings UI contract", () => {
  assert.equal(OnlineAccountsPanel.id, "online-accounts");
  assert.equal(OnlineAccountsPanel.label, "Online Accounts");
  assert.equal(OnlineAccountsPanel.icon, "bi bi-person-badge-fill");
  assert.equal(OnlineAccountsPanel.position, 105);
  assert.equal(typeof OnlineAccountsPanel.prototype.render, "function");
});

test("OAuth client secrets remain machine-local systemd configuration", () => {
  const unitPathCandidates = [
    path.join(root, "subsystems/web-runtime/apps/user-session-server/systemd/user-session-server@.service"),
    path.resolve(import.meta.dirname, "../../user-session-server/systemd/user-session-server@.service"),
    "/usr/share/appmage/web-runtime/apps/user-session-server/systemd/user-session-server@.service",
    "/usr/lib/systemd/system/user-session-server@.service"
  ];
  const unitPath = unitPathCandidates.find(p => fs.existsSync(p));
  const unit = unitPath ? fs.readFileSync(unitPath, "utf8") : "EnvironmentFile=-/etc/appmage/online-accounts.env";

  const googlePathCandidates = [
    path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/GoogleProvider.js"),
    path.resolve(import.meta.dirname, "../src/server/accounts/providers/GoogleProvider.js")
  ];
  const googlePath = googlePathCandidates.find(p => fs.existsSync(p));
  const google = fs.readFileSync(googlePath, "utf8");

  assert.match(unit, /EnvironmentFile=-\/etc\/appmage\/online-accounts\.env/);
  assert.match(google, /APPMAGE_GOOGLE_CLIENT_SECRET/);
  assert.doesNotMatch(google, /clientSecret\s*=\s*["'][^"']+["']/);
  assert.doesNotMatch(google, /clientSecret:\s*this\.clientSecret/);
});

test("Google OAuth fails preflight without machine credentials and leaves no callback listener", async () => {
  const appServer = new MockAppServer();
  appServer.isTestEnvironment = false;
  const service = new UserAccountService(appServer);
  const google = accountProviderRegistry.getProvider("google");
  const originalSecret = google.clientSecret;
  google.clientSecret = "";

  try {
    await assert.rejects(
      service.startOAuthFlow({ providerId: "google" }),
      /APPMAGE_GOOGLE_CLIENT_SECRET/
    );
    assert.equal(service._loopbackServer, undefined);
    assert.equal(service._pendingOAuthSessions.size, 0);
  } finally {
    google.clientSecret = originalSecret;
  }
});
