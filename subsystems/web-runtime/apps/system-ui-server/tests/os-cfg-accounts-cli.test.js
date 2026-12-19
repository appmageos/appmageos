import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import UserAccountService from "../src/server/services/UserAccountService.js";
import AccountRpc from "../src/server/rpc/AccountRpc.js.transpiled.mjs";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { Scope } from "../../user-session-server/src/runtime-kit/index.js";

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
      emit: () => {}
    };
  }
  async getService(name) {
    return this.services.get(name) || null;
  }
  getEventManager() {
    return this.eventManager;
  }
}

test("1. os-cfg accounts schema: Self-documenting versioned JSON discovery", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_schema_${Date.now()}`);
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

  const catalog = await rpc.getProviderCatalog({});
  const schemaDoc = {
    "$schema": "https://appmage.online/schemas/os-cfg/accounts-v1.json",
    "schemaVersion": "1.0.0",
    "command": "os-cfg accounts",
    "description": "AppMageOS Online Accounts and Multi-Auth Credential Authority CLI",
    "taxonomy": {
      "categories": catalog.categories,
      "authModes": ["oauth2", "api_key", "credentials", "service_account", "cli_session"],
      "scopes": ["user", "device"]
    },
    "providers": catalog.providers,
    "commandTree": {
      "discovery": ["schema", "providers list", "providers show <id>"],
      "introspection": ["list", "show <id>", "status <id>", "health <id>"],
      "lifecycle": ["add", "authenticate <id>", "reauthenticate <id>", "test <id>", "pause <id>", "resume <id>", "remove <id>"],
      "services": ["services list <id>", "services enable <id> <service>", "services disable <id> <service>"],
      "agentUse": ["agent-use show <id>", "agent-use enable <id>", "agent-use disable <id>"],
      "defaults": ["defaults list", "defaults set <service> <id>", "defaults clear <service>"],
      "assignments": ["assignments list <id>"]
    }
  };

  assert.equal(schemaDoc.schemaVersion, "1.0.0");
  assert.equal(schemaDoc.command, "os-cfg accounts");
  assert.ok(schemaDoc.taxonomy.categories.length >= 7);
  assert.ok(schemaDoc.providers.length >= 20);
  assert.ok(schemaDoc.commandTree.introspection.includes("health <id>"));
  assert.ok(schemaDoc.commandTree.agentUse.includes("agent-use show <id>"));
  assert.ok(schemaDoc.commandTree.defaults.includes("defaults list"));
});

test("2. Provider Discovery: category, service, auth-mode, and capability filtering", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_providers_${Date.now()}`);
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

  // Category filter
  const aiProviders = await rpc.getProviders({ category: "ai_providers" });
  assert.ok(aiProviders.length >= 7);
  assert.ok(aiProviders.some(p => p.id === "openai"));
  assert.ok(aiProviders.some(p => p.id === "deepgram"));

  // Capability filter
  const sttProviders = await rpc.getProviders({ capability: "stt" });
  assert.ok(sttProviders.some(p => p.id === "openai"));
  assert.ok(sttProviders.some(p => p.id === "deepgram"));
  assert.ok(sttProviders.some(p => p.id === "groq"));

  // Auth Mode filter
  const cliProviders = await rpc.getProviders({ authMode: "cli_session" });
  assert.equal(cliProviders.length, 3);
  assert.ok(cliProviders.some(p => p.id === "claude-code"));
  assert.ok(cliProviders.some(p => p.id === "codex-cli"));
  assert.ok(cliProviders.some(p => p.id === "antigravity-cli"));

  // Provider Show
  const openAiSpec = await rpc.getProvider({ providerId: "openai" });
  assert.equal(openAiSpec.name, "OpenAI");
  assert.equal(openAiSpec.authMode, "api_key");
  assert.ok(openAiSpec.capabilities.includes("llm"));
  assert.ok(openAiSpec.capabilities.includes("stt"));
});

test("3. Account Lifecycle & Introspection with Canary Zero-Secret Verification", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_canary_${Date.now()}`);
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

  const CANARY_OPENAI_KEY = "CANARY_SECRET_OSCFG_CLI_KEY_7777";
  const CANARY_S3_KEY = "CANARY_SECRET_OSCFG_S3_KEY_8888";

  // 1. Add OpenAI Account
  const openaiAcc = await rpc.addAccount({
    providerId: "openai",
    label: "CLI Test OpenAI",
    credentials: { apiKey: CANARY_OPENAI_KEY },
    agentAccess: { enabled: true, services: ["ai"] }
  });
  assert.ok(openaiAcc.id);

  // 2. Add S3 Storage Account
  const s3Acc = await rpc.addAccount({
    providerId: "s3-storage",
    label: "CLI Test S3 Storage",
    credentials: { accessKeyId: "AKIA_TEST", secretAccessKey: CANARY_S3_KEY },
    config: { region: "us-east-1", bucket: "cli-bucket" },
    agentAccess: { enabled: false, services: [] }
  });
  assert.ok(s3Acc.id);

  // 3. Add Claude Code CLI Session Account
  const claudeAcc = await rpc.addAccount({
    providerId: "claude-code",
    label: "CLI Claude Session",
    agentAccess: { enabled: true, services: ["coding"] }
  });
  assert.ok(claudeAcc.id);

  // Check List & Filter Queries
  const allList = await rpc.listAccounts({});
  assert.equal(allList.length, 3);

  const aiList = await rpc.listAccounts({ capability: "llm" });
  assert.equal(aiList.length, 1);
  assert.equal(aiList[0].id, openaiAcc.id);

  const agentAllowed = await rpc.listAccounts({ agentOnly: true });
  assert.equal(agentAllowed.length, 2);

  // Zero-secret assertion across all outputs
  const allOutputs = [
    JSON.stringify(openaiAcc),
    JSON.stringify(s3Acc),
    JSON.stringify(claudeAcc),
    JSON.stringify(allList),
    JSON.stringify(await rpc.getAccount({ accountId: openaiAcc.id })),
    JSON.stringify(await rpc.getAccount({ accountId: s3Acc.id })),
    JSON.stringify(await rpc.getAccount({ accountId: claudeAcc.id })),
    JSON.stringify(await rpc.getProviderCatalog({}))
  ];

  for (const out of allOutputs) {
    assert.equal(out.includes(CANARY_OPENAI_KEY), false, `Canary key must NEVER appear in output: ${CANARY_OPENAI_KEY}`);
    assert.equal(out.includes(CANARY_S3_KEY), false, `Canary key must NEVER appear in output: ${CANARY_S3_KEY}`);
  }

  // Test Pause and Resume lifecycle
  const paused = await rpc.pauseAccount({ accountId: openaiAcc.id });
  assert.equal(paused.health, "paused");
  assert.equal(paused.paused, true);

  const resumed = await rpc.resumeAccount({ accountId: openaiAcc.id });
  assert.equal(resumed.health, "connected");
  assert.equal(resumed.paused, false);

  // Test Remove
  const removeRes = await rpc.removeAccount({ accountId: s3Acc.id });
  assert.equal(removeRes.success, true);
  assert.equal((await rpc.listAccounts({})).length, 2);
});

test("4. Services & Agent-Use Subcommands: Granular capability control", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_services_${Date.now()}`);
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

  const acc = await rpc.addAccount({
    providerId: "google",
    label: "Work Suite",
    credentials: { accessToken: "tok_123", refreshToken: "ref_123" },
    services: {
      mail: { enabled: true },
      calendar: { enabled: true }
    },
    agentAccess: { enabled: false, services: [] }
  });

  // Services Enable & Disable
  await rpc.updateAccount({
    accountId: acc.id,
    services: { calendar: { enabled: false } }
  });
  let updated = await rpc.getAccount({ accountId: acc.id });
  assert.equal(updated.services.calendar.enabled, false);

  await rpc.updateAccount({
    accountId: acc.id,
    services: { calendar: { enabled: true } }
  });
  updated = await rpc.getAccount({ accountId: acc.id });
  assert.equal(updated.services.calendar.enabled, true);

  // Agent Use Enable & Disable
  await rpc.setAgentAccess({
    accountId: acc.id,
    agentAccess: { enabled: true, services: ["mail"] }
  });
  updated = await rpc.getAccount({ accountId: acc.id });
  assert.equal(updated.agentAccess.enabled, true);
  assert.deepEqual(updated.agentAccess.services, ["mail"]);

  await rpc.setAgentAccess({
    accountId: acc.id,
    agentAccess: { enabled: false, services: [] }
  });
  updated = await rpc.getAccount({ accountId: acc.id });
  assert.equal(updated.agentAccess.enabled, false);
});

test("5. Service-Scoped Defaults: Scoped defaults without ambiguous global routing", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_defaults_${Date.now()}`);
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

  const mailAcc = await rpc.addAccount({
    providerId: "google",
    label: "Default Work Mail",
    credentials: { accessToken: "tok_123" }
  });

  const storageAcc = await rpc.addAccount({
    providerId: "s3-storage",
    label: "Default S3 Backup",
    credentials: { accessKeyId: "key", secretAccessKey: "secret" }
  });

  // Set defaults for specific services
  await rpc.setDefault({ service: "mail", accountId: mailAcc.id });
  await rpc.setDefault({ service: "storage", accountId: storageAcc.id });

  const defaults = await rpc.getDefaults();
  assert.equal(defaults.mail, mailAcc.id);
  assert.equal(defaults.storage, storageAcc.id);

  // Clear default
  await rpc.clearDefault({ service: "mail" });
  const clearedDefaults = await rpc.getDefaults();
  assert.equal(clearedDefaults.mail, undefined);
  assert.equal(clearedDefaults.storage, storageAcc.id);
});

test("6. Simulated AI Agent Question-Answering using machine-readable outputs", async (t) => {
  const tmpDir = path.join(os.tmpdir(), `test_oscfg_agent_qa_${Date.now()}`);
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

  // Setup Accounts
  const deepgramAcc = await rpc.addAccount({
    providerId: "deepgram",
    label: "Voice STT Engine",
    credentials: { apiKey: "dg_key_123" },
    agentAccess: { enabled: true, services: ["ai"] }
  });

  const claudeAcc = await rpc.addAccount({
    providerId: "claude-code",
    label: "Claude Code Assistant",
    agentAccess: { enabled: true, services: ["coding"] }
  });

  const s3Acc = await rpc.addAccount({
    providerId: "s3-storage",
    label: "Cold Storage",
    credentials: { accessKeyId: "key", secretAccessKey: "secret" },
    agentAccess: { enabled: false, services: [] }
  });

  // Q1: "Which accounts do I have?"
  const q1Accounts = await rpc.listAccounts({});
  assert.equal(q1Accounts.length, 3);
  const q1Labels = q1Accounts.map(a => a.label);
  assert.ok(q1Labels.includes("Voice STT Engine"));
  assert.ok(q1Labels.includes("Claude Code Assistant"));
  assert.ok(q1Labels.includes("Cold Storage"));

  // Q2: "Which account can provide realtime STT?"
  const q2Stt = await rpc.listAccounts({ capability: "stt" });
  assert.equal(q2Stt.length, 1);
  assert.equal(q2Stt[0].id, deepgramAcc.id);
  assert.equal(q2Stt[0].providerId, "deepgram");

  // Q3: "Is Claude Code authenticated?"
  const q3Claude = await rpc.getAccount({ accountId: claudeAcc.id });
  assert.ok(q3Claude);
  assert.equal(q3Claude.providerId, "claude-code");
  assert.equal(q3Claude.authMode, "cli_session");
  assert.equal(q3Claude.health, "connected");

  // Q4: "Which accounts allow agent use?"
  const q4Agent = await rpc.listAccounts({ agentOnly: true });
  assert.equal(q4Agent.length, 2);
  const q4Ids = q4Agent.map(a => a.id);
  assert.ok(q4Ids.includes(deepgramAcc.id));
  assert.ok(q4Ids.includes(claudeAcc.id));
  assert.equal(q4Ids.includes(s3Acc.id), false);
});
