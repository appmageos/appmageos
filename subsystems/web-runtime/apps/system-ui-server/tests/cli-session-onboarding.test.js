// subsystems/web-runtime/apps/system-ui-server/tests/cli-session-onboarding.test.js
// Tests transactional, resumable onboarding for CLI sessions in UserAccountService.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { CliRuntimeManager } from "../src/server/ai/runtimes/CliRuntimeManager.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";

describe("Transactional CLI Session Onboarding & Account Lifecycle", () => {
  let tempBase;
  let accountService;
  let cliRuntime;
  let mockAppServer;
  let removals;

  beforeEach(async () => {
    tempBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-onboard-test-"));
    const configDir = path.join(tempBase, "config");
    await fs.promises.mkdir(configDir, { recursive: true });

    process.env.XDG_CONFIG_HOME = configDir;
    process.env.XDG_DATA_HOME = path.join(tempBase, "data");

    const services = new Map();

    mockAppServer = {
      _services: services,
      getService: (name) => services.get(name) || null,
      io: { emit: () => {} },
      getEventManager: () => ({ fireLocal: () => {}, subscribeLocal: () => {} })
    };

    accountService = new UserAccountService(mockAppServer);
    services.set("UserAccountService", accountService);

    const permService = new AgentPermissionService(mockAppServer);
    services.set("AgentPermissionService", permService);

    removals = [];
    const mockAppCenter = {
      providers: new Map([["cli", {
        resolveCliInstallation: async appId => ({ appId, boxId: "test-box" }),
        removeCliProfile: async (...args) => { removals.push(args); }
      }]]),
      install: async () => ({ success: true })
    };
    services.set("AppCenterService", mockAppCenter);

    cliRuntime = new CliRuntimeManager(mockAppServer);
    services.set("CliRuntimeManager", cliRuntime);

    await accountService.initialize();
    await cliRuntime.initialize();
    const getAdapter = cliRuntime.getOrCreateAdapter.bind(cliRuntime);
    cliRuntime.getOrCreateAdapter = async (...args) => {
      const adapter = await getAdapter(...args);
      adapter.startAuthSession = async () => ({ pid: 42, accountId: adapter.accountId });
      return adapter;
    };
  });

  afterEach(async () => {
    if (tempBase && fs.existsSync(tempBase)) {
      await fs.promises.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("startCliOnboarding reserves ID without a host profile, and starts auth session", async () => {
    const res = await accountService.startCliOnboarding({
      providerId: "claude-code",
      label: "My Claude Code"
    });

    expect(res.onboardingId).toBeDefined();
    expect(res.providerId).toBe("claude-code");
    expect(res.status).toBe("authenticating");

    const profileDir = path.join(process.env.XDG_DATA_HOME, "appmage/ai/profiles");
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(res.authSession.profileDir).toBeUndefined();

    // Cancel onboarding removes temporary profile
    const cancelRes = await accountService.cancelCliOnboarding(res.onboardingId);
    expect(cancelRes.cancelled).toBe(true);
    expect(removals).toEqual([["anthropic-claude-code", res.onboardingId]]);
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it("completeCliOnboarding creates active account with zero tokens in Keyring and removes profile on account deletion", async () => {
    const res = await accountService.startCliOnboarding({
      providerId: "claude-code",
      label: "Work Claude"
    });

    const adapter = cliRuntime.getAdapter(res.onboardingId);
    // Mock verifyAuth to return authenticated for test
    adapter.verifyAuth = async () => ({ authenticated: true, status: "connected" });

    const account = await accountService.completeCliOnboarding(res.onboardingId, {
      label: "Work Claude Code"
    });

    expect(account.id).toBe(res.onboardingId);
    expect(account.authMode).toBe("cli_session");
    expect(account.capabilities).toContain("coding-agent");

    // Verify zero credentials in keyring / cred store
    const creds = await accountService.getCredentials(account.id);
    expect(creds).toBeNull();

    expect(account.config.profileDir).toBeUndefined();
    expect(account.config.boxManaged).toBe(true);
    const source = cliRuntime.appCenter.providers.get("cli");
    const remove = source.removeCliProfile;
    source.removeCliProfile = async () => { throw new Error("Box unavailable"); };
    await expect(accountService.removeAccount(account.id)).rejects.toThrow("Box unavailable");
    expect(accountService.getAccount(account.id).id).toBe(account.id);
    source.removeCliProfile = remove;
    await accountService.removeAccount(account.id);
    expect(removals).toEqual([["anthropic-claude-code", account.id]]);
  });

  it("rejects cross-user profiles and missing CLI verification", async () => {
    await expect(accountService.addAccount({ providerId: "codex-cli", scope: "device" })).rejects.toThrow("current user");
    mockAppServer._services.delete("CliRuntimeManager");
    await expect(accountService.addAccount({ providerId: "codex-cli" })).rejects.toThrow("CLI runtime unavailable");
  });

  it("checkCliAppStatus checks AppCenterService for CLI tool presence", async () => {
    const status = await accountService.checkCliAppStatus("claude-code");
    expect(status.providerId).toBe("claude-code");
    expect(status.catalogAppId).toBe("anthropic-claude-code");
    expect(status.installed).toBe(true);
    expect(status.boxId).toBe("test-box");
    expect(status.executablePath).toBeUndefined();
  });

  it("completeCliOnboarding throws if adapter verification fails", async () => {
    const res = await accountService.startCliOnboarding({
      providerId: "claude-code",
      label: "Unauthenticated Test"
    });

    const adapter = cliRuntime.getAdapter(res.onboardingId);
    adapter.verifyAuth = async () => ({ authenticated: false, status: "unauthenticated" });

    await expect(accountService.completeCliOnboarding(res.onboardingId)).rejects.toThrow("CLI authentication has not been completed");
    await accountService.cancelCliOnboarding(res.onboardingId);
  });

  it("addAccount rejects direct addition of unauthenticated cli_session provider", async () => {
    // When adding cli_session directly without completed auth, it must reject
    await expect(accountService.addAccount({
      providerId: "claude-code",
      label: "Direct Add Unauthenticated"
    })).rejects.toThrow("CLI authentication is not completed");
  });
});
