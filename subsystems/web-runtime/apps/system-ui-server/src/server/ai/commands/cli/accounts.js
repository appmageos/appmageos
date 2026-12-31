// `accounts`: online accounts (providers, connected accounts, their services, defaults), one definition
// for os-cfg and the Assistant's `os` tool (CliGroup.js). Most commands are one AccountRpc call; a view
// of one account (status, services, agent use, assignments) reads it and returns that part, the same
// on both sides. Credentials never pass through the os tool: adding an account with a key, a plan of
// keys, and the Assistant's own access to an account stay with the person at a terminal (cli-only).
import { z } from "zod";
import { defineCliGroup, defined, asksAgain } from "./CliGroup.js";

const accountId = { id: "The account id (accounts list)" };
const notFound = (id) => ({ result: { ok: false, code: "NOT_FOUND", error: `Account ${id} not found.`, hint: "accounts list shows the account ids." } });

/** A view of one account: `pick(account)` as the answer, or not found. */
const accountView = (description, pick) => ({
  description, risk: "read", effect: "read",
  args: z.object({ id: z.string().min(1).describe(accountId.id) }), positional: ["id"],
  examples: [{ args: { id: "acc_openai_1" } }],
  to: async (a, ctx) => {
    const account = await ctx.readRpc("AccountRpc.getAccount", { accountId: a.id });
    return account ? { result: pick(account) } : notFound(a.id);
  },
});

/** Sign an account in again: an OAuth account gets a fresh authorization URL, any other is probed. */
const signIn = (description) => ({
  description, risk: "local-write", allowance: asksAgain("signs in to an online account"),
  args: z.object({ id: z.string().min(1).describe(accountId.id) }), positional: ["id"],
  examples: [{ args: { id: "acc_google_1" } }],
  to: async (a, ctx) => {
    const account = await ctx.readRpc("AccountRpc.getAccount", { accountId: a.id });
    if (!account) return notFound(a.id);
    if (account.authMode === "oauth2") return { rpc: "AccountRpc.startOAuthFlow", params: { providerId: account.providerId } };
    return { result: await ctx.readRpc("AccountRpc.testConnection", { accountId: a.id }) };
  },
});

const AGENT_USE_REASON = "Sets the Assistant's own access to an account: the person's decision (AccountRpc.setAgentAccess is a human-only control).";

export const ACCOUNTS_CLI = defineCliGroup({
  namespace: "accounts",
  rpcClass: "AccountRpc",
  description: "Manage system online accounts, multi-auth credentials, capabilities, and agent access",
  docs: "agent.data",
  reference: "summary",
  subgroups: {
    providers: "Discover and inspect available account providers",
    services: "Configure enabled services for an account",
    "agent-use": "Inspect and configure AI agent capability access permissions",
    defaults: "Manage service-scoped default account selections",
    assignments: "Inspect assignments for device-scoped accounts",
  },
  samples: { id: "acc_openai_1", providerId: "openai", service: "mail", accountId: "acc_google_1" },
  commands: {
    schema: {
      description: "Machine-readable schema of the accounts commands and the provider catalog", risk: "read", effect: "read",
      args: z.object({}), examples: [{ cmd: "accounts schema" }],
      to: async (_a, ctx) => {
        const catalog = await ctx.readRpc("AccountRpc.getProviderCatalog", {});
        return { result: {
          $schema: "https://appmage.online/schemas/os-cfg/accounts-v1.json",
          schemaVersion: "1.0.0",
          command: "os-cfg accounts",
          description: "AppMageOS Online Accounts and Multi-Auth Credential Authority CLI",
          taxonomy: { categories: catalog?.categories || [], authModes: ["oauth2", "api_key", "credentials", "service_account", "cli_session"], scopes: ["user", "device"] },
          providers: catalog?.providers || [],
          commandTree: {
            discovery: ["schema", "providers list", "providers show <id>"],
            introspection: ["list", "show <id>", "status <id>", "health <id>"],
            lifecycle: ["add", "authenticate <id>", "reauthenticate <id>", "test <id>", "pause <id>", "resume <id>", "sync <id>", "remove <id>"],
            services: ["services list <id>", "services enable <id> <service>", "services disable <id> <service>"],
            agentUse: ["agent-use show <id>", "agent-use enable <id>", "agent-use disable <id>"],
            defaults: ["defaults list", "defaults set <service> <id>", "defaults clear <service>"],
            assignments: ["assignments list <id>"],
          },
        } };
      },
    },
    "providers list": {
      description: "Account providers (filter by category, service, auth mode, capability)", risk: "read",
      options: [{ flag: "-c, --category <category>", description: "Filter by category" }, { flag: "-s, --service <service>", description: "Filter by supported service" },
        { flag: "-m, --auth-mode <mode>", description: "Filter by authentication mode" }, { flag: "--capability <capability>", description: "Filter by capability" }],
      rpc: "getProviders", params: (a) => defined({ category: a.category, service: a.service, authMode: a.authMode, capability: a.capability }),
    },
    "providers show": { description: "One provider: capabilities and how it authenticates", risk: "read", args: ["providerId"],
      rpc: "getProvider", params: (a) => ({ providerId: a.providerId }) },
    list: {
      description: "Connected online accounts", risk: "read", quick: true,
      options: [{ flag: "--scope <scope>", description: "Filter by scope (user, device)" }, { flag: "-p, --provider <providerId>", description: "Filter by provider ID" },
        { flag: "-s, --service <service>", description: "Filter by enabled service" }, { flag: "--capability <capability>", description: "Filter by declared capability" },
        { flag: "-m, --auth-mode <mode>", description: "Filter by authentication mode" }, { flag: "--agent-enabled", description: "Filter accounts permitted for AI agent use" }],
      rpc: "listAccounts",
      params: (a) => defined({ scope: a.scope, providerId: a.provider, service: a.service, capability: a.capability, authMode: a.authMode, agentOnly: a.agentEnabled || undefined }),
    },
    show: accountView("One account's non-secret configuration and capabilities", (a) => a),
    status: accountView("One account's sync and connection status", (a) => ({ id: a.id, providerId: a.providerId, label: a.label, health: a.health, connection: a.connection || null,
      paused: Boolean(a.paused), lastSyncTime: a.lastSyncTime || null, updatedAt: a.updatedAt || null, statusMessage: a.statusMessage || null })),
    health: { description: "Probe an account's connection across its enabled services", risk: "read", args: ["id"], argDescriptions: accountId,
      rpc: "testConnection", params: (a) => ({ accountId: a.id }) },
    test: { description: "Test an account's live connection", risk: "read", args: ["id"], argDescriptions: accountId, rpc: "testConnection", params: (a) => ({ accountId: a.id }) },
    add: {
      description: "Add and authenticate a new online account (reads its credential from the terminal or stdin)", risk: "local-write",
      surface: "cli-only", reason: "Reads the account's credential from a hidden terminal prompt or stdin; credentials never pass through an Assistant thread (it opens Settings > Accounts).",
      options: [{ flag: "-p, --provider <providerId>", description: "Account provider ID (e.g. openai, google, s3-storage, claude-code)", required: true },
        { flag: "--scope <scope>", description: "Account scope (user, device)", default: "user" }, { flag: "-l, --label <label>", description: "Display label for the account" },
        { flag: "--agent-use-enabled <bool>", description: "Allow AI agents to use account capabilities", default: "true" },
        { flag: "--agent-use-services <services>", description: "Comma-separated list of services permitted for agent use" },
        { flag: "--config <json>", description: "Provider configuration metadata (JSON string or path to file)" }, { flag: "--stdin", description: "Read credential payload from stdin" }],
    },
    provision: {
      description: "Idempotently set up API-key and credential (e.g. SIP VoIP) accounts, AI routing and related settings from a plan file (JSON: accounts[], defaults{}, routing{}, settings{}). Keys are never printed; safe to re-run.",
      risk: "local-write",
      surface: "cli-only", reason: "Applies a private plan file of API keys and credentials; keys never pass through an Assistant thread.",
      options: [{ flag: "--file <path>", description: "Plan file (read once; keep it private, e.g. mode 600)", required: true, path: "read" }],
    },
    authenticate: signIn("Sign an account in: an OAuth URL to open, or a connection check"),
    reauthenticate: signIn("Sign an expired or action-required account in again"),
    pause: { allowance: asksAgain("signs in to or changes an online account"), description: "Pause an account's background sync", risk: "local-write", args: ["id"], argDescriptions: accountId, rpc: "pauseAccount", params: (a) => ({ accountId: a.id }) },
    resume: { allowance: asksAgain("signs in to or changes an online account"), description: "Resume a paused account's background sync", risk: "local-write", args: ["id"], argDescriptions: accountId, rpc: "resumeAccount", params: (a) => ({ accountId: a.id }) },
    sync: { intents: ["sync the mail and contacts of my account now", "sync my google account now"], allowance: asksAgain("exchanges data with an online account"), description: "Sync an account's mail, contacts and calendars now", risk: "outward",
      options: [{ flag: "-s, --service <service>", description: "Only this service: mail, contacts or calendar" }],
      args: ["id"], argDescriptions: accountId, rpc: "syncNow", params: (a) => defined({ accountId: a.id, serviceType: a.service }) },
    remove: { intents: ["remove my google account", "delete the email account", "sign out of my google account", "disconnect the account from this computer"], description: "Remove an online account, its tokens and what is here of its calendars, contacts and chats", risk: "destructive",
      options: [{ flag: "--lose-unsent <count>", description: "The person's own yes to losing this many unsent changes; the Assistant can't give it" }],
      args: ["id"], argDescriptions: accountId, rpc: "removeAccount", params: (a) => defined({ accountId: a.id, loseUnsent: /^\d+$/u.test(a.loseUnsent) ? Number(a.loseUnsent) : a.loseUnsent }) },
    "services list": accountView("An account's services and whether each is enabled", (a) => a.services || {}),
    "services enable": { allowance: asksAgain("signs in to or changes an online account"), description: "Enable a service (mail, calendar, ...) on an account", risk: "local-write", args: ["id", "service"], argDescriptions: accountId,
      rpc: "updateAccount", params: (a) => ({ accountId: a.id, services: { [a.service]: { enabled: true } } }) },
    "services disable": { allowance: asksAgain("signs in to or changes an online account"), description: "Disable a service on an account", risk: "local-write", args: ["id", "service"], argDescriptions: accountId,
      rpc: "updateAccount", params: (a) => ({ accountId: a.id, services: { [a.service]: { enabled: false } } }) },
    "agent-use show": accountView("Whether the Assistant may use an account, and which services", (a) => a.agentAccess || { enabled: false, services: [] }),
    "agent-use enable": { description: "Enable AI agent access to account capabilities", risk: "local-write", args: ["id"], argDescriptions: accountId,
      options: [{ flag: "-s, --services <services>", description: "Comma-separated list of permitted services" }],
      surface: "cli-only", reason: AGENT_USE_REASON },
    "agent-use disable": { description: "Disable AI agent access to an account", risk: "local-write", args: ["id"], argDescriptions: accountId,
      surface: "cli-only", reason: AGENT_USE_REASON },
    "defaults list": { description: "The default account for each service", risk: "read", rpc: "getDefaults", params: () => ({}) },
    "defaults set": { allowance: asksAgain("signs in to or changes an online account"), description: "Set the default account for a service", risk: "local-write", args: ["service", "accountId"],
      rpc: "setDefault", params: (a) => ({ service: a.service, accountId: a.accountId }) },
    "defaults clear": { description: "Clear the default account for a service", risk: "destructive", args: ["service"], rpc: "clearDefault", params: (a) => ({ service: a.service }) },
    "assignments list": accountView("Who can use a device-scoped account", (a) => ({ accountId: a.id, scope: a.scope, ownerId: a.ownerId,
      assignedScope: a.scope === "device" ? "all_local_users" : "owner_only" })),
  },
});
