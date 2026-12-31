import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom, losesUnsentError } from "../helpers/agent-actor.js";
import * as ask from "../helpers/settings-questions.js";
import { accountProviderRegistry, availability } from "../accounts/AccountProviderRegistry.js";

export default class AccountRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Phone", "org.appmage.Settings"];

  async service() {
    return this.appServer.getService("UserAccountService");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all connected online accounts with service health status and capabilities",
    intents: ["which online accounts are connected"],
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

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Whether the list of online accounts is whole, or accounts may be missing because it could not be read",
    schema: z.object({}).optional()
  })
  async accountListWhole() {
    const s = await this.service();
    return { whole: s.accountListWhole() };
  }

  @rpcMethod({ permission: "system-only", asksPerson: { says: ask.accountList }, risk: "destructive",
    description: "The person says that no online account is missing: accounts that are not in the list count as removed",
    schema: z.object({}).optional()
  })
  async confirmAccountList() {
    const s = await this.service();
    return s.confirmAccountList();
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
    description: "Set the default account for a service (mail, calendar, contacts, or the phone line that calls go out on)",
    intents: ["make this my main phone line", "use my work account for new mail by default"],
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
      authSpec: provider.getAuthSpec(),
      ...availability(provider)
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

  @rpcMethod({ destinations: { credentials: "fetch", "credentials.server": "fetch", "credentials.serverUrl": "fetch", "credentials.baseUrl": "fetch", "credentials.endpoint": "fetch", "credentials.imapHost": "fetch", "credentials.smtpHost": "fetch", "credentials.outboundProxy": "fetch", "credentials.stunServer": "fetch", "credentials.turnServer": "fetch", config: "fetch", avatarUrl: "fetch" }, permission: "system-only",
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
    const Provider = accountProviderRegistry.getProviderClass(payload.providerId);
    if (Provider?.offered === false) throw Object.assign(new Error(`${Provider.name} can't be connected yet.`), { code: "NOT_AVAILABLE" });
    const s = await this.service();
    return s.addAccount(payload);
  }

  @rpcMethod({ destinations: { config: "fetch" }, permission: "system-only",
    description: "Update an account's label, enabled services or config; only the config keys sent change. A phone line's config: callerIdNumber, callerIdDisplayName, ringtone, ringTimeoutSeconds, callWaiting, voicemailEnabled, voicemailTarget, agentIncomingInstructions (what the Assistant says and does when it answers a call). Which accounts and calls the Assistant may use (agentAccess, agentIncomingPolicy, defaultAgentId) only the person changes, in Settings",
    intents: ["rename an online account", "change my caller id", "ring longer before voicemail", "choose another ringtone for my line", "turn call waiting off", "switch voicemail on", "what you should say when you pick up my calls"],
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

  @rpcMethod({ permission: "system-only", asksPerson: { own: true, says: ask.assistantCalls }, risk: "privileged", check: "AccountRpc.getAccount",
    description: "Whether the Assistant may call with a phone line, and who answers its incoming calls: human (the person), manual-agent (the Assistant after a question), agent-if-unanswered or agent-auto (the Assistant at once). The person agrees each time.",
    intents: ["let the assistant answer my calls", "let the assistant call with this line", "stop the assistant answering calls"],
    schema: z.object({ accountId: z.string().min(1).max(160), mayCall: z.boolean().optional(), answers: z.enum(["human", "manual-agent", "agent-if-unanswered", "agent-auto"]).optional() }).strict()
      .refine((input) => input.mayCall !== undefined || input.answers !== undefined, { message: "Say mayCall or answers." })
  })
  async setAssistantCalls({ accountId, mayCall, answers }) {
    const s = await this.service();
    const access = s.getAccount(accountId)?.agentAccess;
    // Only calls change: the account's other services stay, and those of a switched-off access don't come back.
    const services = new Set(access?.enabled === true ? access.services || [] : []);
    if (mayCall) services.add("voip"); else services.delete("voip");
    return s.updateAccount({ accountId,
      ...(mayCall === undefined ? {} : { agentAccess: { enabled: services.size > 0, services: [...services] } }),
      ...(answers === undefined ? {} : { config: { agentIncomingPolicy: answers, agentReceiveCalls: answers === "agent-auto" } }) });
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
    intents: ["pause an online account", "stop syncing an online account for a while"],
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
    intents: ["sync that account again", "unpause my online account"],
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

  @rpcMethod({ risk: "outward", permission: "system-only",
    description: "Sync an account's mail, contacts and calendars now, or one of them. Returns success, per service done, running or failed, and the reason when it was not synced (offline, network-sign-in, paused, nothing to sync, failed).",
    intents: ["sync my online account now"],
    schema: z.object({
      accountId: z.string(),
      serviceType: z.enum(["mail", "contacts", "calendar"]).optional()
    })
  })
  async syncNow({ accountId, serviceType }) {
    const s = await this.service();
    return s.syncNow(accountId, serviceType);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "What removing an account would lose: changes made on this computer that were never sent to it ({ unsent: { count, apps, unknown }, canSend }; unknown: apps that can't say just now; canSend: the account answers just now, so syncNow may send them). For the question before removeAccount.",
    schema: z.object({ accountId: z.string() })
  })
  async accountRemoval({ accountId }) {
    const s = await this.service();
    return s.removalOf(accountId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Disconnect and remove a connected online account, its credentials and what is here of its calendars, contacts and chats. Received mail and the list of calls stay. Nothing is deleted in the account and no guest is told. Refused (UNSENT_CHANGES) while changes were never sent to it, unless loseUnsent, the person's own yes, says how many; the Assistant can't give it (HUMAN_ONLY). finishesLater: what is still here (an app's data, or Sign-in) and goes at the next start.",
    intents: ["disconnect an online account", "sign out of my mail account on this computer"],
    schema: z.object({
      accountId: z.string(),
      loseUnsent: z.union([z.number().int().min(0), z.literal("unknown")]).optional().describe("How many unsent changes the person agreed to lose; \"unknown\" when it can't be counted")
    })
  })
  async removeAccount({ accountId, loseUnsent }, context) {
    if (loseUnsent !== undefined && actorFrom(context?.actor)) throw losesUnsentError();
    const s = await this.service();
    return s.removeAccount(accountId, { loseUnsent });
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

  @rpcMethod({ permission: "system-only", agent: false, closed: "inner",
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

  @rpcMethod({ permission: "system-only",
    description: "Cancel an OAuth2 sign-in that is still waiting; no account is added",
    schema: z.object({
      state: z.string()
    })
  })
  async cancelOAuthFlow({ state }) {
    const s = await this.service();
    return s.cancelOAuthFlow(state);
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

  @rpcMethod({ destinations: { config: "fetch" }, permission: "system-only", agent: false, closed: "inner",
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
