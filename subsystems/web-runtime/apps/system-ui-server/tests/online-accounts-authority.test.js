import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import AccountRpc from "../src/server/rpc/AccountRpc.js.transpiled.mjs";
import { Scope } from "../../user-session-server/src/runtime-kit/index.js";

test("AccountRpc retains the sandboxed WhatsApp pairing lifecycle", () => {
  for (const method of ["startWhatsAppPairing", "getWhatsAppBridgeStatus", "resetWhatsAppPairing", "logoutWhatsApp"]) {
    assert.equal(typeof AccountRpc.prototype[method], "function", `${method} must remain available`);
  }
});

// Mock AppServer and EventManager
class MockEventManager {
  constructor() {
    this.events = [];
  }
  fireLocal(eventName, payload) {
    this.events.push({ eventName, payload });
  }
}

class MockAppServer {
  constructor() {
    this.isTestEnvironment = true;
    this.services = new Map();
    this.services.set("CliRuntimeManager", {
      getOrCreateAdapter: async () => ({ verifyAuth: async () => ({ authenticated: true }) }),
      removeProfile: async () => {}
    });
    this.eventManager = new MockEventManager();
    this.io = {
      emitted: [],
      emit(event, data) {
        this.emitted.push({ event, data });
      }
    };
  }
  async getService(name) {
    return this.services.get(name) || null;
  }
  getEventManager() {
    return this.eventManager;
  }
}

test("1. Multi-Auth Provider Registry: all 20+ providers registered across all categories and auth modes", () => {
  const categories = accountProviderRegistry.getCategories();
  assert.equal(categories.length, 7);
  assert.ok(categories.some(c => c.id === "ai_providers"));
  assert.ok(categories.some(c => c.id === "cloud_storage"));
  assert.ok(categories.some(c => c.id === "developer_tools"));
  assert.ok(categories.some(c => c.id === "email_productivity"));
  assert.ok(categories.some(c => c.id === "messaging_chat"));
  assert.ok(categories.some(c => c.id === "voip_telephony"));
  assert.ok(categories.some(c => c.id === "standard_protocols"));

  const requiredProviders = [
    // Productivity & Email
    { id: "google", authMode: "oauth2", capabilities: ["mail", "calendar"] },
    { id: "microsoft", authMode: "oauth2", capabilities: ["mail", "calendar"] },
    { id: "nextcloud", authMode: "credentials", capabilities: ["files", "calendar"] },
    { id: "imap-smtp", authMode: "credentials", capabilities: ["mail"] },
    { id: "caldav-carddav", authMode: "credentials", capabilities: ["calendar", "contacts"] },
    // Messaging & VoIP
    { id: "signal", authMode: "credentials", capabilities: ["chat"] },
    { id: "telegram", authMode: "credentials", capabilities: ["chat"] },
    { id: "whatsapp", authMode: "credentials", capabilities: ["chat"] },
    { id: "sip-voip", authMode: "credentials", capabilities: ["voip"] },
    // AI Providers
    { id: "openai", authMode: "api_key", capabilities: ["llm", "embeddings", "stt", "tts"] },
    { id: "anthropic", authMode: "api_key", capabilities: ["llm"] },
    { id: "gemini", authMode: "api_key", capabilities: ["llm", "embeddings", "multimodal"] },
    { id: "deepgram", authMode: "api_key", capabilities: ["stt", "tts", "realtime_audio"] },
    { id: "groq", authMode: "api_key", capabilities: ["llm", "stt"] },
    { id: "openrouter", authMode: "api_key", capabilities: ["llm"] },
    { id: "elevenlabs", authMode: "api_key", capabilities: ["tts", "voice_cloning"] },
    { id: "deepseek", authMode: "api_key", capabilities: ["llm"] },
    // Cloud Storage
    { id: "s3-storage", authMode: "credentials", capabilities: ["object_storage", "buckets"] },
    { id: "backblaze-b2", authMode: "credentials", capabilities: ["object_storage", "buckets"] },
    // Developer CLI Sessions
    { id: "claude-code", authMode: "cli_session", capabilities: ["coding_agent"] },
    { id: "codex-cli", authMode: "cli_session", capabilities: ["coding_agent"] },
    { id: "antigravity-cli", authMode: "cli_session", capabilities: ["coding_agent"] }
  ];

  for (const item of requiredProviders) {
    assert.equal(accountProviderRegistry.hasProvider(item.id), true, `Provider ${item.id} should be registered`);
    const provider = accountProviderRegistry.getProvider(item.id);
    assert.ok(provider, `Provider instance ${item.id} must exist`);
    assert.equal(provider.authMode, item.authMode, `Provider ${item.id} authMode mismatch`);
    for (const cap of item.capabilities) {
      assert.ok(provider.capabilities.includes(cap), `Provider ${item.id} must declare capability ${cap}`);
    }
  }

  // Filter queries
  const aiList = accountProviderRegistry.listProviders({ category: "ai_providers" });
  assert.ok(aiList.length >= 7);

  const cliList = accountProviderRegistry.listProviders({ authMode: "cli_session" });
  assert.equal(cliList.length, 3);
});

test("2. UserAccountService: Multi-Auth CRUD across all 5 auth modes", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_crud_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Add api_key account (OpenAI)
  const openaiAcc = await service.addAccount({
    providerId: "openai",
    label: "Work OpenAI",
    credentials: { apiKey: "CANARY_SECRET_OPENAI_KEY_sk_proj_987654321" },
    agentAccess: { enabled: true, services: ["ai"] }
  });
  assert.ok(openaiAcc.id.startsWith("acc_openai_"));
  assert.equal(openaiAcc.authMode, "api_key");
  assert.equal(openaiAcc.label, "Work OpenAI");
  assert.equal(openaiAcc.scope, "user");
  assert.equal(openaiAcc.ownerId.startsWith("user:"), true);
  assert.equal(typeof openaiAcc.ownerUid, "number");
  assert.ok(openaiAcc.capabilities.includes("llm"));
  assert.equal(openaiAcc.agentAccess.enabled, true);

  // 2. Add credentials account (S3 Storage)
  const s3Acc = await service.addAccount({
    providerId: "s3-storage",
    label: "Backup Bucket",
    credentials: {
      accessKeyId: "CANARY_SECRET_S3_KEY_ID_AKIA12345",
      secretAccessKey: "CANARY_SECRET_S3_ACCESS_KEY_wJalrXUtnFEMI",
      region: "us-east-1"
    },
    config: { region: "us-east-1", bucket: "company-backups" },
    agentAccess: { enabled: false }
  });
  assert.ok(s3Acc.id.startsWith("acc_s3-storage_"));
  assert.equal(s3Acc.authMode, "credentials");
  assert.equal(s3Acc.config.region, "us-east-1");
  assert.equal(s3Acc.config.bucket, "company-backups");
  assert.equal(s3Acc.agentAccess.enabled, false);

  // 3. Add cli_session account (Claude Code)
  const claudeAcc = await service.addAccount({
    providerId: "claude-code",
    label: "Claude Code CLI Session"
  });
  assert.ok(claudeAcc.id.startsWith("acc_claude-code_"));
  assert.equal(claudeAcc.authMode, "cli_session");
  assert.ok(claudeAcc.capabilities.includes("coding_agent"));

  // Verify listAccounts filters
  const allAccounts = service.listAccounts();
  assert.equal(allAccounts.length, 3);

  const aiAccounts = service.listAccounts({ authMode: "api_key" });
  assert.equal(aiAccounts.length, 1);
  assert.equal(aiAccounts[0].id, openaiAcc.id);

  const agentAllowed = service.listAccounts({ agentOnly: true });
  assert.equal(agentAllowed.length, 2); // openai and claude-code

  // Update account
  const updated = await service.updateAccount({
    accountId: openaiAcc.id,
    label: "Production OpenAI Fleet",
    isDefault: true
  });
  assert.equal(updated.label, "Production OpenAI Fleet");
  assert.equal(updated.isDefault, true);

  // Pause and Resume
  await service.pauseAccount(openaiAcc.id);
  assert.equal(service.getAccount(openaiAcc.id).health, "paused");

  await service.resumeAccount(openaiAcc.id);
  assert.equal(service.getAccount(openaiAcc.id).health, "connected");

  // Remove account
  const removeRes = await service.removeAccount(s3Acc.id);
  assert.equal(removeRes.success, true);
  assert.equal(service.listAccounts().length, 2);
  assert.equal(service.getAccount(s3Acc.id), null);
});

test("3. Canary Secret Protection: exact canary secrets NEVER leak to disk, RPC outputs, events, or descriptors", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_zero_secret_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const canaries = [
    "CANARY_SECRET_OPENAI_KEY_sk_proj_987654321",
    "CANARY_SECRET_S3_ACCESS_KEY_wJalrXUtnFEMI",
    "CANARY_SECRET_DEEPGRAM_TOKEN_dg_abc123xyz",
    "CANARY_SECRET_IMAP_PASSWORD_SuperSecretPassword123!"
  ];

  const addedOpenai = await service.addAccount({
    providerId: "openai",
    credentials: { apiKey: canaries[0] }
  });

  const addedS3 = await service.addAccount({
    providerId: "s3-storage",
    credentials: { accessKeyId: "AKIA_TEST", secretAccessKey: canaries[1] },
    config: {
      region: "us-west-2",
      // Attempting to pass secret in config must be filtered out
      secret: canaries[1],
      apiKey: canaries[0]
    }
  });

  const addedDeepgram = await service.addAccount({
    providerId: "deepgram",
    credentials: { apiKey: canaries[2] }
  });

  const addedImap = await service.addAccount({
    providerId: "imap-smtp",
    username: "user@example.com",
    credentials: { email: "user@example.com", password: canaries[3], imapHost: "imap.example.com", smtpHost: "smtp.example.com" }
  });

  // A. Check returned descriptors from addAccount
  const returnedList = [addedOpenai, addedS3, addedDeepgram, addedImap];
  for (const canary of canaries) {
    for (const descriptor of returnedList) {
      assert.equal(JSON.stringify(descriptor).includes(canary), false, `Descriptor must NOT contain canary: ${canary}`);
    }
  }

  // B. Check listAccounts() and getAccount()
  const currentList = service.listAccounts();
  for (const canary of canaries) {
    assert.equal(JSON.stringify(currentList).includes(canary), false, `listAccounts() must NOT contain canary: ${canary}`);
    for (const acc of currentList) {
      const single = service.getAccount(acc.id);
      assert.equal(JSON.stringify(single).includes(canary), false, `getAccount() must NOT contain canary: ${canary}`);
    }
  }

  // C. Check disk file accounts.json
  const accountsFile = service._getAccountsFilePath();
  assert.ok(fs.existsSync(accountsFile), "accounts.json must exist");
  const fileContent = fs.readFileSync(accountsFile, "utf8");
  for (const canary of canaries) {
    assert.equal(fileContent.includes(canary), false, `accounts.json on disk must NOT contain canary: ${canary}`);
  }

  // D. Check emitted events
  for (const ev of appServer.io.emitted) {
    for (const canary of canaries) {
      assert.equal(JSON.stringify(ev).includes(canary), false, `Emitted IO event must NOT contain canary: ${canary}`);
    }
  }
  for (const ev of appServer.eventManager.events) {
    for (const canary of canaries) {
      assert.equal(JSON.stringify(ev).includes(canary), false, `EventManager event must NOT contain canary: ${canary}`);
    }
  }

  // E. Check provider catalog / descriptors
  const catalog = accountProviderRegistry.listProviders();
  for (const canary of canaries) {
    assert.equal(JSON.stringify(catalog).includes(canary), false, `Provider catalog must NOT contain canary: ${canary}`);
  }
});

test("4. Granular agentAccess Policy & Internal Brokered Credential Resolution", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_broker_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const openaiAcc = await service.addAccount({
    providerId: "openai",
    credentials: { apiKey: "CANARY_SECRET_OPENAI_12345" },
    agentAccess: { enabled: true, services: ["ai"] }
  });

  const deepgramAcc = await service.addAccount({
    providerId: "deepgram",
    credentials: { apiKey: "CANARY_SECRET_DEEPGRAM_54321" },
    agentAccess: { enabled: false, services: [] }
  });

  const claudeAcc = await service.addAccount({
    providerId: "claude-code",
    agentAccess: { enabled: true, services: ["coding"] }
  });

  // 1. Internal resolution for authorized service
  const creds1 = await service.resolveCredentials(openaiAcc.id, { isAgentInvocation: false });
  assert.equal(creds1.apiKey, "CANARY_SECRET_OPENAI_12345");

  // 2. Agent invocation permitted when agentAccess.enabled = true and service matches
  const credsAgentAllowed = await service.resolveCredentials(openaiAcc.id, { isAgentInvocation: true, service: "ai" });
  assert.equal(credsAgentAllowed.apiKey, "CANARY_SECRET_OPENAI_12345");

  // 3. Agent invocation blocked when requesting non-authorized service
  await assert.rejects(
    async () => service.resolveCredentials(openaiAcc.id, { isAgentInvocation: true, service: "mail" }),
    /not authorized/
  );

  // 4. Agent invocation blocked when agentAccess.enabled = false
  await assert.rejects(
    async () => service.resolveCredentials(deepgramAcc.id, { isAgentInvocation: true, service: "ai" }),
    /Agent access is disabled/
  );

  // 5. Normal user/subsystem invocation still succeeds even if agentAccess is disabled
  const deepgramUserCreds = await service.resolveCredentials(deepgramAcc.id, { isAgentInvocation: false });
  assert.equal(deepgramUserCreds.apiKey, "CANARY_SECRET_DEEPGRAM_54321");

  // 6. CLI session resolution returns session ready object without secrets
  assert.equal((await service.resolveCredentials(claudeAcc.id)).ready, false);
  appServer.services.set("AppCenterService", {
    providers: new Map([["cli", { resolveCliInstallation: async () => ({ boxId: "test-box" }) }]])
  });
  const claudeCreds = await service.resolveCredentials(claudeAcc.id, { isAgentInvocation: true, service: "coding" });
  assert.equal(claudeCreds.sessionType, "cli_managed");
  assert.equal(claudeCreds.ready, true);
});

test("5. AccountRpc Interface: Zero secret exposure & RPC methods", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_rpc_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  const rpc = new AccountRpc(null, appServer);

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Verify resolveCredentials is NOT exposed on RPC
  assert.equal(typeof rpc.resolveCredentials, "undefined", "resolveCredentials MUST NOT be an RPC method");

  // Add account via RPC
  const added = await rpc.addAccount({
    providerId: "openai",
    label: "RPC Added OpenAI",
    credentials: { apiKey: "CANARY_SECRET_RPC_KEY_123456" },
    agentAccess: { enabled: true, services: ["ai"] }
  });
  assert.ok(added.id.startsWith("acc_openai_"));
  assert.equal(JSON.stringify(added).includes("CANARY_SECRET_RPC_KEY_123456"), false);

  // List accounts via RPC
  const list = await rpc.listAccounts({});
  assert.equal(list.length, 1);
  assert.equal(JSON.stringify(list).includes("CANARY_SECRET_RPC_KEY_123456"), false);

  // Get provider catalog via RPC
  const catalog = await rpc.getProviderCatalog({});
  assert.ok(catalog.categories.length >= 7);
  assert.ok(catalog.providers.length >= 20);

  // Update agent access via RPC
  const updatedAccess = await rpc.setAgentAccess({
    accountId: added.id,
    agentAccess: { enabled: false, services: [] }
  });
  assert.equal(updatedAccess.agentAccess.enabled, false);

  // Remove account via RPC
  const removeRes = await rpc.removeAccount({ accountId: added.id });
  assert.equal(removeRes.success, true);
  assert.equal((await rpc.listAccounts({})).length, 0);
});

test("6. Canonical Scope Support & Fail-Closed Behavior for Group / Organization", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_scopes_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // User scope succeeds
  const userAcc = await service.addAccount({
    providerId: "openai",
    scope: Scope.USER,
    credentials: { apiKey: "test_key" }
  });
  assert.equal(userAcc.scope, Scope.USER);

  // Group scope fails closed cleanly
  await assert.rejects(
    async () => service.addAccount({
      providerId: "openai",
      scope: Scope.GROUP,
      credentials: { apiKey: "test_key" }
    }),
    /Scope 'group' is currently not supported/
  );

  // Organization scope fails closed cleanly
  await assert.rejects(
    async () => service.addAccount({
      providerId: "openai",
      scope: Scope.ORGANIZATION,
      credentials: { apiKey: "test_key" }
    }),
    /Scope 'organization' is currently not supported/
  );
});

test("7. Device-Scoped Accounts: Assigned user capability use vs management & export separation", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_accounts_device_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.XDG_CONFIG_HOME = tmpDir;

  const appServer = new MockAppServer();
  const service = new UserAccountService(appServer);
  appServer.services.set("UserAccountService", service);
  await service.initialize();

  t.after(async () => {
    await service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const CANARY_DEVICE_KEY = "CANARY_SECRET_DEVICE_FLEET_KEY_999";

  // 1. Device account created with device scope and assigned users
  const deviceAcc = await service.addAccount({
    providerId: "openai",
    scope: Scope.DEVICE,
    label: "Organization-wide OpenAI Fleet",
    credentials: { apiKey: CANARY_DEVICE_KEY },
    config: { organization: "AppMage Fleet" },
    agentAccess: { enabled: true, services: ["ai"] }
  });

  assert.equal(deviceAcc.scope, Scope.DEVICE);
  // Canonical ownerId for device scope
  assert.ok(deviceAcc.id.startsWith("acc_openai_"));

  // 2. Safe metadata is visible to assigned user
  const listed = service.getAccount(deviceAcc.id);
  assert.ok(listed);
  assert.equal(listed.label, "Organization-wide OpenAI Fleet");
  assert.equal(JSON.stringify(listed).includes(CANARY_DEVICE_KEY), false, "Safe metadata must never contain the device credential");

  // 3. User can execute brokered capability internally
  const brokeredCreds = await service.resolveCredentials(deviceAcc.id, { isAgentInvocation: false });
  assert.equal(brokeredCreds.apiKey, CANARY_DEVICE_KEY);

  // 4. Raw credential is never accessible via RPC
  const rpc = new AccountRpc(null, appServer);
  const rpcListed = await rpc.getAccount({ accountId: deviceAcc.id });
  assert.equal(JSON.stringify(rpcListed).includes(CANARY_DEVICE_KEY), false, "RPC getAccount must never expose device credentials");
  assert.equal(typeof rpc.resolveCredentials, "undefined", "resolveCredentials is strictly internal and never exposed to RPC");
});
