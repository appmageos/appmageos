import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";

export default class AccountRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Phone", "org.appmage.Settings"];

  async service() {
    return this.appServer.getService("UserAccountService");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all connected online accounts with service health status and capabilities",
    schema: z.object({
      providerId: z.string().optional(),
      authMode: z.string().optional(),
      scope: z.string().optional(),
      service: z.string().optional(),
      capability: z.string().optional(),
      agentOnly: z.boolean().optional()
    }).optional()
  })
  async listAccounts(query = {}) {
    const s = await this.service();
    return s.listAccounts(query);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get service-scoped default account mapping",
    schema: z.object({}).optional()
  })
  async getDefaults() {
    const s = await this.service();
    return s.listDefaults();
  }

  @rpcMethod({ permission: "system-only",
    description: "Set default account for a specific service",
    schema: z.object({
      service: z.string(),
      accountId: z.string()
    })
  })
  async setDefault({ service, accountId }) {
    const s = await this.service();
    return s.setDefault(service, accountId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Clear default account for a specific service",
    schema: z.object({
      service: z.string()
    })
  })
  async clearDefault({ service }) {
    const s = await this.service();
    return s.clearDefault(service);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get detailed configuration for a specific connected account",
    schema: z.object({
      accountId: z.string()
    })
  })
  async getAccount({ accountId }) {
    const s = await this.service();
    return s.getAccount(accountId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get catalog of supported providers, category groupings, and auth specifications",
    schema: z.object({
      category: z.string().optional(),
      service: z.string().optional(),
      authMode: z.string().optional(),
      capability: z.string().optional()
    }).optional()
  })
  async getProviderCatalog(query = {}) {
    return {
      categories: accountProviderRegistry.getCategories(),
      providers: accountProviderRegistry.listProviders(query)
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all available account providers matching filters",
    schema: z.object({
      category: z.string().optional(),
      service: z.string().optional(),
      authMode: z.string().optional(),
      capability: z.string().optional()
    }).optional()
  })
  async getProviders(query = {}) {
    return accountProviderRegistry.listProviders(query);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get specific provider definition by ID",
    schema: z.object({
      providerId: z.string()
    })
  })
  async getProvider({ providerId }) {
    const provider = accountProviderRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);
    return {
      id: provider.id,
      name: provider.name,
      icon: provider.icon,
      category: provider.category,
      supportedServices: provider.supportedServices,
      authMode: provider.authMode,
      authType: provider.authType,
      capabilities: provider.capabilities,
      authSpec: provider.getAuthSpec()
    };
  }

  @rpcMethod({ permission: "system-only",
    sensitive: true,
    risk: "local-write",
    description: "Create or refresh your API-key account for a provider (openai, gemini, deepgram, …) and activate it. Idempotent; the key is stored in the keyring and never returned.",
    schema: z.object({
      providerId: z.string().min(1).max(64),
      apiKey: z.string().min(8).max(4096),
      label: z.string().max(200).optional(),
      isDefault: z.boolean().optional(),
    }).strict(),
  })
  async upsertApiKeyAccount(payload) {
    const s = await this.service();
    return s.upsertApiKeyAccount(payload);
  }

  @rpcMethod({ destinations: { credentials: "none", "credentials.server": "fetch", "credentials.stunServer": "fetch", "credentials.turnServer": "fetch", config: "fetch", avatarUrl: "fetch" }, permission: "system-only",
    description: "Add and authenticate a new online account across any supported authMode",
    schema: z.object({
      providerId: z.string(),
      scope: z.string().optional(),
      label: z.string().optional(),
      username: z.string().optional(),
      displayName: z.string().optional(),
      avatarUrl: z.string().optional(),
      credentials: z.record(z.any()).optional(),
      services: z.record(z.object({
        enabled: z.boolean().optional(),
        syncIntervalMinutes: z.number().optional()
      })).optional(),
      agentAccess: z.object({
        enabled: z.boolean().optional(),
        services: z.array(z.string()).optional()
      }).optional(),
      config: z.record(z.any()).optional(),
      isDefault: z.boolean().optional()
    })
  })
  async addAccount(payload) {
    const s = await this.service();
    return s.addAccount(payload);
  }

  @rpcMethod({ destinations: { config: "fetch" }, permission: "system-only",
    description: "Update account label, enabled services, agentAccess, or config",
    schema: z.object({
      accountId: z.string(),
      label: z.string().optional(),
      scope: z.string().optional(),
      services: z.record(z.object({
        enabled: z.boolean().optional(),
        syncIntervalMinutes: z.number().optional()
      })).optional(),
      agentAccess: z.object({
        enabled: z.boolean().optional(),
        services: z.array(z.string()).optional()
      }).optional(),
      config: z.record(z.any()).optional(),
      isDefault: z.boolean().optional(),
      paused: z.boolean().optional()
    })
  })
  async updateAccount(payload) {
    const s = await this.service();
    return s.updateAccount(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    sensitive: true,
    description: "Update agent access permissions for an account",
    schema: z.object({
      accountId: z.string(),
      agentAccess: z.object({
        enabled: z.boolean(),
        services: z.array(z.string()).optional()
      })
    })
  })
  async setAgentAccess({ accountId, agentAccess }) {
    const s = await this.service();
    return s.setAgentAccess(accountId, agentAccess);
  }

  @rpcMethod({ permission: "system-only",
    description: "Pause synchronization for a connected account",
    schema: z.object({
      accountId: z.string()
    })
  })
  async pauseAccount({ accountId }) {
    const s = await this.service();
    return s.pauseAccount(accountId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Resume synchronization for a paused account",
    schema: z.object({
      accountId: z.string()
    })
  })
  async resumeAccount({ accountId }) {
    const s = await this.service();
    return s.resumeAccount(accountId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Test live connection and service reachability for an account",
    schema: z.object({
      accountId: z.string()
    })
  })
  async testConnection({ accountId }) {
    const s = await this.service();
    return s.testConnection(accountId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Trigger immediate manual synchronization for an account or specific service",
    schema: z.object({
      accountId: z.string(),
      serviceType: z.string().optional()
    })
  })
  async syncNow({ accountId, serviceType }) {
    const s = await this.service();
    return s.syncNow(accountId, serviceType);
  }

  @rpcMethod({ permission: "system-only",
    description: "Disconnect and remove a connected online account and its credentials",
    schema: z.object({
      accountId: z.string()
    })
  })
  async removeAccount({ accountId }) {
    const s = await this.service();
    return s.removeAccount(accountId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Initiate OAuth2 PKCE authorization flow for supported providers",
    schema: z.object({
      providerId: z.string(),
      clientId: z.string().optional(),
      clientSecret: z.string().optional()
    })
  })
  async startOAuthFlow(payload) {
    const s = await this.service();
    return s.startOAuthFlow(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Complete OAuth2 authorization code exchange and register account",
    schema: z.object({
      code: z.string(),
      state: z.string(),
      error: z.string().optional()
    })
  })
  async completeOAuthFlow(payload) {
    const s = await this.service();
    return s.completeOAuthFlow(payload);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Check the result of an active OAuth2 authorization flow without exposing credentials",
    schema: z.object({
      state: z.string()
    })
  })
  async checkOAuthFlow({ state }) {
    const s = await this.service();
    return s.checkOAuthFlow(state);
  }

  @rpcMethod({ permission: "system-only",description: "Start sandboxed WhatsApp bridge pairing and retrieve a live QR code", schema: z.object({ accountId: z.string().optional() }).optional()})
  async startWhatsAppPairing(payload = {}) {
    const bridgeManager = await this.appServer.getService("WhatsAppBridgeManager");
    return bridgeManager.startPairing(payload?.accountId || `wa_${Date.now().toString(36)}`);
  }

  @rpcMethod({ risk: "read", permission: "system-only",description: "Get real-time WhatsApp bridge connection and pairing status", schema: z.object({ accountId: z.string().optional() }).optional()})
  async getWhatsAppBridgeStatus(payload = {}) {
    const bridgeManager = await this.appServer.getService("WhatsAppBridgeManager");
    return bridgeManager.getStatus(payload?.accountId || "default");
  }

  @rpcMethod({ permission: "system-only",description: "Forget local WhatsApp pairing credentials and start a fresh QR flow", schema: z.object({ accountId: z.string() })})
  async resetWhatsAppPairing({ accountId }) {
    const bridgeManager = await this.appServer.getService("WhatsAppBridgeManager");
    return bridgeManager.resetPairingLocally(accountId);
  }

  @rpcMethod({ permission: "system-only", risk: "destructive",description: "Unlink this WhatsApp companion device and remove local pairing state", schema: z.object({ accountId: z.string() })})
  async logoutWhatsApp({ accountId }) {
    const bridgeManager = await this.appServer.getService("WhatsAppBridgeManager");
    return bridgeManager.logout(accountId);
  }

  @rpcMethod({ destinations: { options: "fetch" }, permission: "system-only",
    description: "Start transactional onboarding for a CLI session account (Claude Code, OpenAI Codex)",
    schema: z.object({
      providerId: z.string(),
      label: z.string().optional(),
      options: z.record(z.any()).optional()
    })
  })
  async startCliOnboarding(payload) {
    const s = await this.service();
    return s.startCliOnboarding(payload);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Check status of an active CLI onboarding session",
    schema: z.object({
      onboardingId: z.string()
    })
  })
  async checkCliOnboarding({ onboardingId }) {
    const s = await this.service();
    return s.checkCliOnboarding(onboardingId);
  }

  @rpcMethod({ destinations: { config: "fetch" }, permission: "system-only", agent: false,
    description: "Complete CLI session onboarding and commit online account",
    schema: z.object({
      onboardingId: z.string(),
      label: z.string().optional(),
      displayName: z.string().optional(),
      scope: z.string().optional(),
      config: z.record(z.any()).optional()
    })
  })
  async completeCliOnboarding(payload) {
    const s = await this.service();
    return s.completeCliOnboarding(payload.onboardingId, payload);
  }

  @rpcMethod({ permission: "system-only",
    description: "Cancel active CLI onboarding session and clean up temporary profile",
    schema: z.object({
      onboardingId: z.string()
    })
  })
  async cancelCliOnboarding({ onboardingId }) {
    const s = await this.service();
    return s.cancelCliOnboarding(onboardingId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Check if the underlying CLI tool (Claude Code, OpenAI Codex) is installed via AppCenter",
    schema: z.object({
      providerId: z.string()
    })
  })
  async checkCliAppStatus({ providerId }) {
    const s = await this.service();
    return s.checkCliAppStatus(providerId);
  }
}
