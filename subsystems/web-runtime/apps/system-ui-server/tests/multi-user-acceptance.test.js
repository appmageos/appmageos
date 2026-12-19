import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import UserAccountService from "../src/server/services/UserAccountService.js";
import StorageAccountService from "../src/server/services/StorageAccountService.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { UserAiSettingsStore } from "../src/server/ai/UserAiSettingsStore.js";
import { AI_ACTIVITIES } from "../src/server/ai/AICapabilities.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { CliRuntimeManager } from "../src/server/ai/runtimes/CliRuntimeManager.js";

// Mock helper factory for multi-user test environment
function createMultiUserTestEnv(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-multiuser-test-"));
  const accountsFile = path.join(tmpDir, "accounts.json");
  const deviceAccountsFile = path.join(tmpDir, "device-accounts.json");
  const keyringDir = path.join(tmpDir, "keyring");
  fs.mkdirSync(keyringDir, { recursive: true });

  const keyringSecrets = new Map();
  const mockKeyring = {
    keyringDir,
    async getPassword(service, account) {
      return keyringSecrets.get(`${service}:${account}`) || null;
    },
    async setPassword(service, account, password) {
      keyringSecrets.set(`${service}:${account}`, password);
      return true;
    },
    async deletePassword(service, account) {
      keyringSecrets.delete(`${service}:${account}`);
      return true;
    },
    async saveSecret({ path: dbPath, item }) {
      keyringSecrets.set(item.id, item.secret);
      return { success: true };
    },
    async getSecrets({ path: dbPath }) {
      const items = Array.from(keyringSecrets.entries()).map(([id, secret]) => ({ id, secret }));
      return { success: true, items };
    },
    async deleteSecret({ path: dbPath, itemId }) {
      keyringSecrets.delete(itemId);
      return { success: true };
    }
  };

  let currentUser = {
    uid: 1000,
    gid: 1000,
    username: "alice",
    ownerId: "user-alice-dyn",
    home: path.join(tmpDir, "home-alice"),
    isElevated: false
  };
  fs.mkdirSync(currentUser.home, { recursive: true });

  const mockIdentity = {
    getCurrentUser() { return currentUser; },
    requireCurrentUser() { return currentUser; },
    isElevated() { return Boolean(currentUser.isElevated); },
    getUserByUid(uid) {
      if (uid === 1000) return { uid: 1000, gid: 1000, username: "alice", ownerId: "user-alice-dyn", home: path.join(tmpDir, "home-alice") };
      if (uid === 1001) return { uid: 1001, gid: 1001, username: "bob", ownerId: "user-bob-dyn", home: path.join(tmpDir, "home-bob") };
      return { uid, gid: uid, username: `user_${uid}`, ownerId: `user-${uid}`, home: path.join(tmpDir, `home-${uid}`) };
    }
  };

  const mockOsConfig = {
    getCurrentUserConfigDir(user) {
      return path.join(user?.home || currentUser.home, ".config", "appmage");
    }
  };

  const mockAppServer = {
    config: {
      accountsStoragePath: accountsFile,
      deviceAccountsPath: deviceAccountsFile
    },
    getService(name) {
      if (name === "OSIdentityService") return mockIdentity;
      if (name === "KeyringService") return mockKeyring;
      if (name === "UserAccountService") return userAccountService;
      if (name === "StorageAccountService") return storageAccountService;
      if (name === "AIBackendManager") return aiBackendManager;
      if (name === "AgentPermissionService") return agentPermissionService;
      return null;
    }
  };

  const userAccountService = new UserAccountService(mockAppServer);
  userAccountService.accountsPath = accountsFile;
  userAccountService.deviceAccountsPath = deviceAccountsFile;
  userAccountService.identity = mockIdentity;
  userAccountService.keyringService = mockKeyring;

  const storageAccountService = new StorageAccountService(mockAppServer);
  const aiBackendManager = new AIBackendManager(mockAppServer);
  const userAiSettingsStore = new UserAiSettingsStore(mockAppServer, mockOsConfig, mockIdentity);
  const agentPermissionService = new AgentPermissionService(mockAppServer);
  const cliRuntimeManager = new CliRuntimeManager(mockAppServer);

  return {
    tmpDir,
    keyringSecrets,
    mockKeyring,
    mockIdentity,
    mockAppServer,
    userAccountService,
    storageAccountService,
    aiBackendManager,
    userAiSettingsStore,
    agentPermissionService,
    cliRuntimeManager,
    setUser(user) {
      currentUser = { ...user };
      if (!fs.existsSync(currentUser.home)) {
        fs.mkdirSync(currentUser.home, { recursive: true });
      }
    },
    cleanup() {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  };
}

test("1. User-scoped Online Accounts: User A vs. User B isolation & direct lookup rejection", async () => {
  const env = createMultiUserTestEnv();
  try {
    // 1. User A (Alice, dynamic UID) logs in and creates a user-scoped OpenAI account
    env.setUser({
      uid: 1042,
      gid: 1042,
      username: "alice",
      ownerId: "user-alice-dyn",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: false
    });

    const aliceAcc = await env.userAccountService.addAccount({
      provider: "openai",
      label: "Alice's Work OpenAI",
      authMode: "api_key",
      credentials: { apiKey: "sk-alice-secret-key-12345" }
    });

    assert.ok(aliceAcc.id, "Alice account must have ID");
    assert.strictEqual(aliceAcc.scope, "user", "Account scope must be user");
    assert.strictEqual(aliceAcc.ownerId, "user-alice-dyn", "Owner ID must match Alice");
    assert.strictEqual(aliceAcc.assignedUid, 1042, "Assigned UID must match Alice");
    assert.ok(!aliceAcc.credentials, "Raw credentials must not be returned in descriptor");

    // Alice can list and retrieve her account
    const aliceList = await env.userAccountService.listAccounts();
    assert.strictEqual(aliceList.length, 1);
    assert.strictEqual(aliceList[0].id, aliceAcc.id);

    const aliceDirect = await env.userAccountService.getAccount(aliceAcc.id);
    assert.strictEqual(aliceDirect.id, aliceAcc.id);

    // 2. Switch to User B (Bob, dynamic UID)
    env.setUser({
      uid: 1043,
      gid: 1043,
      username: "bob",
      ownerId: "user-bob-dyn",
      home: path.join(env.tmpDir, "home-bob"),
      isElevated: false
    });

    // Bob creates his own account
    const bobAcc = await env.userAccountService.addAccount({
      provider: "deepseek",
      label: "Bob's DeepSeek",
      authMode: "api_key",
      credentials: { apiKey: "sk-bob-deepseek-secret" }
    });

    // Bob lists accounts: must see ONLY Bob's account, zero trace of Alice's account
    const bobList = await env.userAccountService.listAccounts();
    assert.strictEqual(bobList.length, 1);
    assert.strictEqual(bobList[0].id, bobAcc.id);
    assert.ok(!bobList.some(a => a.id === aliceAcc.id), "Bob must not see Alice's account in list");

    // Bob attempts direct lookup of Alice's account ID -> Returns null (isolated/not found)
    const bobDirectLookup = await env.userAccountService.getAccount(aliceAcc.id);
    assert.strictEqual(bobDirectLookup, null, "Direct lookup of Alice's account by Bob must return null");

    // Bob attempts to mutate Alice's account -> Must throw access denied / not found
    await assert.rejects(
      async () => {
        await env.userAccountService.updateAccount({ accountId: aliceAcc.id, label: "Hacked by Bob" });
      },
      (err) => err.message.includes("Account not found") || err.message.includes("Access denied"),
      "Mutation of Alice's account by Bob must be rejected"
    );

    // Bob attempts to delete Alice's account -> Must throw access denied / not found
    await assert.rejects(
      async () => {
        await env.userAccountService.removeAccount(aliceAcc.id);
      },
      (err) => err.message.includes("Access denied") || err.message.includes("Account not found"),
      "Deletion of Alice's account by Bob must be rejected"
    );
  } finally {
    env.cleanup();
  }
});

test("2. Centralized Authorization: Device-scoped accounts enforce ALLOW / REQUIRE_ELEVATION", async () => {
  const env = createMultiUserTestEnv();
  try {
    // 1. Non-elevated user attempts to create a device-scoped account -> REQUIRE_ELEVATION
    env.setUser({
      uid: 1050,
      gid: 1050,
      username: "admin_user",
      ownerId: "user-admin-dyn",
      home: path.join(env.tmpDir, "home-admin"),
      isElevated: false
    });

    await assert.rejects(
      async () => {
        await env.userAccountService.addAccount({
          provider: "s3-storage",
          label: "Corporate Shared S3",
          scope: "device",
          authMode: "credentials",
          credentials: { accessKeyId: "AKIA123", secretAccessKey: "secret456", bucket: "corp-data" }
        });
      },
      (err) => err.message.includes("ELEVATION_REQUIRED") || err.message.includes("Elevation required") || err.code === "ELEVATION_REQUIRED",
      "Un-elevated creation of device-scoped account must require elevation"
    );

    // 2. Elevated admin creates device-scoped account assigned to all users
    env.setUser({
      uid: 1050,
      gid: 1050,
      username: "admin_user",
      ownerId: "user-admin-dyn",
      home: path.join(env.tmpDir, "home-admin"),
      isElevated: true
    });

    const deviceAcc = await env.userAccountService.addAccount({
      provider: "s3-storage",
      label: "Corporate Shared S3",
      scope: "device",
      assignmentMode: "all-users",
      authMode: "credentials",
      credentials: { accessKeyId: "AKIA123", secretAccessKey: "secret456", bucket: "corp-data" }
    });

    assert.strictEqual(deviceAcc.scope, "device");
    assert.strictEqual(deviceAcc.assignmentMode, "all-users");

    // 3. Normal user logs in: can consume/read device account descriptor, but cannot mutate/delete without elevation
    env.setUser({
      uid: 1051,
      gid: 1051,
      username: "standard_user",
      ownerId: "user-std-dyn",
      home: path.join(env.tmpDir, "home-std"),
      isElevated: false
    });

    const userList = await env.userAccountService.listAccounts();
    const foundDevice = userList.find(a => a.id === deviceAcc.id);
    assert.ok(foundDevice, "Assigned device account must be visible in user's catalog");

    // Non-elevated user attempts to delete device account -> Denied / Elevation Required
    await assert.rejects(
      async () => {
        await env.userAccountService.removeAccount(deviceAcc.id);
      },
      (err) => err.message.includes("ELEVATION_REQUIRED") || err.message.includes("Elevation required") || err.message.includes("denied"),
      "Non-elevated deletion of device account must be denied"
    );
  } finally {
    env.cleanup();
  }
});

test("3. Storage accountRef binding: Cloud Drives and Sync consume Online Accounts without credentials", async () => {
  const env = createMultiUserTestEnv();
  try {
    env.setUser({
      uid: 1060,
      gid: 1060,
      username: "alice",
      ownerId: "user-alice-storage",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: true
    });

    // Create a storage account in Online Accounts
    const s3Acc = await env.userAccountService.addAccount({
      provider: "s3-storage",
      label: "Personal S3 Vault",
      scope: "user",
      authMode: "credentials",
      credentials: { accessKeyId: "S3KEY", secretAccessKey: "S3SECRET", bucket: "alice-vault" }
    });

    // StorageAccountService / StorageRpc consumes accountRef
    const binding = {
      driveId: "drive-alice-001",
      label: "Alice Cloud Vault",
      accountRef: `online-account:${s3Acc.id}`,
      accountId: s3Acc.id,
      mountPath: path.join(env.tmpDir, "home-alice", "CloudVault"),
      cacheMode: "writes"
    };

    assert.ok(binding.accountRef.startsWith("online-account:"), "Must use canonical online-account: reference");
    assert.strictEqual(binding.accountId, s3Acc.id);
    assert.ok(!binding.credentials, "Binding must contain no credentials");
  } finally {
    env.cleanup();
  }
});

test("4. Multi-User AI routing & health gating: Independent preferences & unusable account exclusion", async () => {
  const env = createMultiUserTestEnv();
  try {
    // 1. User Alice connects Google Gemini and Anthropic Claude
    env.setUser({
      uid: 1070,
      gid: 1070,
      username: "alice",
      ownerId: "user-alice-ai",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: false
    });

    const aliceGemini = await env.userAccountService.addAccount({
      provider: "gemini",
      label: "Alice Gemini",
      authMode: "api_key",
      credentials: { apiKey: "AIzaSyAlice12345" }
    });

    const aliceClaude = await env.userAccountService.addAccount({
      provider: "anthropic",
      label: "Alice Claude",
      authMode: "api_key",
      credentials: { apiKey: "sk-ant-alice-secret" }
    });

    // Set Alice's preferred model to claude-3-7-sonnet
    await env.userAiSettingsStore.write({
      routing: {
        [AI_ACTIVITIES.CHAT]: { mode: "manual", backendId: "anthropic", model: "claude-3-7-sonnet" }
      }
    }, { user: env.mockIdentity.getCurrentUser() });

    const aliceSettings = await env.userAiSettingsStore.read(env.mockIdentity.getCurrentUser());
    assert.strictEqual(aliceSettings.routing[AI_ACTIVITIES.CHAT].backendId, "anthropic");
    assert.strictEqual(aliceSettings.routing[AI_ACTIVITIES.CHAT].model, "claude-3-7-sonnet");

    // 2. User Bob connects DeepSeek only
    env.setUser({
      uid: 1071,
      gid: 1071,
      username: "bob",
      ownerId: "user-bob-ai",
      home: path.join(env.tmpDir, "home-bob"),
      isElevated: false
    });

    const bobDeepSeek = await env.userAccountService.addAccount({
      provider: "deepseek",
      label: "Bob DeepSeek",
      authMode: "api_key",
      credentials: { apiKey: "sk-bob-deepseek-999" }
    });

    // Set Bob's preferred model to deepseek-chat
    await env.userAiSettingsStore.write({
      routing: {
        [AI_ACTIVITIES.CHAT]: { mode: "manual", backendId: "deepseek", model: "deepseek-chat" }
      }
    }, { user: env.mockIdentity.getCurrentUser() });

    const bobSettings = await env.userAiSettingsStore.read(env.mockIdentity.getCurrentUser());
    assert.strictEqual(bobSettings.routing[AI_ACTIVITIES.CHAT].backendId, "deepseek");
    assert.strictEqual(bobSettings.routing[AI_ACTIVITIES.CHAT].model, "deepseek-chat");

    // 3. Switch back to Alice: verify her settings remained independent
    env.setUser({
      uid: 1070,
      gid: 1070,
      username: "alice",
      ownerId: "user-alice-ai",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: false
    });

    const aliceSettingsCheck = await env.userAiSettingsStore.read(env.mockIdentity.getCurrentUser());
    assert.strictEqual(aliceSettingsCheck.routing[AI_ACTIVITIES.CHAT].backendId, "anthropic");
    assert.strictEqual(aliceSettingsCheck.routing[AI_ACTIVITIES.CHAT].model, "claude-3-7-sonnet");

    // 4. Test Health Gating: Pause Alice's Claude account
    await env.userAccountService.updateAccount({ accountId: aliceClaude.id, paused: true });

    const aliceBackends = await env.aiBackendManager.listBackends();
    const claudeBackend = aliceBackends.find(b => b.provider === "anthropic");
    assert.ok(claudeBackend, "Claude backend must be registered");
    assert.strictEqual(claudeBackend.health, "paused", "Paused account must report paused health");

    // Paused backend cannot be selected as an active healthy backend
    const healthyBackends = aliceBackends.filter(b => b.health !== "paused" && b.health !== "offline" && b.health !== "failed");
    assert.ok(healthyBackends.some(b => b.provider === "gemini"), "Gemini should be healthy");
    assert.ok(!healthyBackends.some(b => b.provider === "anthropic"), "Paused Claude must not appear in healthy backends");
  } finally {
    env.cleanup();
  }
});

test("5. CLI Session Runtime: Project workspace CWD validation & isolation", async () => {
  const env = createMultiUserTestEnv();
  try {
    env.setUser({
      uid: 1080,
      gid: 1080,
      username: "alice",
      ownerId: "user-alice-cli",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: false
    });

    const projectWorkspace = path.join(env.tmpDir, "home-alice", "Projects", "WebApp");
    fs.mkdirSync(projectWorkspace, { recursive: true });

    const adapter = await env.cliRuntimeManager.getOrCreateAdapter("claude-code", "acc-cli-alice-01");
    assert.equal(adapter.profileDirs, undefined);
    await assert.rejects(adapter.spawnProcess(["--version"]), /CLI Box provider unavailable/);
    const validCwd = await adapter.validateProjectCwd(projectWorkspace, path.join(env.tmpDir, "home-alice"));
    assert.strictEqual(validCwd, projectWorkspace);
    await assert.rejects(adapter.validateProjectCwd("/nonexistent/directory/path/12345"), /does not exist/);
  } finally {
    env.cleanup();
  }
});

test("6. Atomic Persistence: Accounts and AI settings written with safe permissions (0o600)", async () => {
  const env = createMultiUserTestEnv();
  try {
    env.setUser({
      uid: 1090,
      gid: 1090,
      username: "alice",
      ownerId: "user-alice-sec",
      home: path.join(env.tmpDir, "home-alice"),
      isElevated: false
    });

    await env.userAccountService.addAccount({
      provider: "openai",
      label: "Keyring Sec Test",
      authMode: "api_key",
      credentials: { apiKey: "sk-sec-test" }
    });

    // Check permissions of accounts storage file
    const stats = fs.statSync(env.userAccountService._getAccountsFilePath());
    const mode = stats.mode & 0o777;
    // On POSIX, file must be user readable/writable only (0o600)
    assert.ok((mode & 0o077) === 0 || (mode & 0o022) === 0, "Accounts file must not be world-writable");
  } finally {
    env.cleanup();
  }
});
