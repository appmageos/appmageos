// `app`: applications across the App Center's providers (Flatpak, Android, Windows, ...), their
// repositories, and the AppMageOS store, one definition for os-cfg and the Assistant's `os` tool
// (CliGroup.js). App Center commands are AppCenterRpc calls; `app store ...` are AppStoreRpc calls.
// A signed .appmage file is installed with `create install <file>`.
import { z } from "zod";
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";

const provider = { provider: "Provider id (app providers): flatpak, android, windows, ..." };
const destination = { flag: "--box <name>", description: "Existing Box ID or name. Omit for the default Box, even when a named Box exists." };
const approval = { flag: "--plan <digest>", description: "Reviewed transaction digest from app plan for distribution packages" };
const repository = { flag: "-r, --repository <id>", description: "Repository ID" };
/** "camera, notifications" or a list: the added permissions the person agreed to. */
const agreed = (value) => { const list = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((item) => String(item).trim()).filter(Boolean); return list.length ? list : undefined; };
const store = "AppStoreRpc";
const desktop = "DesktopAppRegistryRpc";

/** A part of the App Center's state, read and answered the same on both sides. */
const stateView = (description, pick, extra = {}) => ({
  description, risk: "read", effect: "read", examples: [{ cmd: "app providers" }], ...extra,
  to: async (a, ctx) => ({ result: pick(await ctx.readRpc("AppCenterRpc.getState", {}), a) }),
});

/** Why these commands say less than the methods they end in. */
const INSTALL_CARD = "The service asks for the administrator itself; this class is only what the card shows when no password is needed.";

export const APP_CLI = defineCliGroup({
  namespace: "app",
  rpcClass: "AppCenterRpc",
  description: "Manage applications across all App Center providers",
  docs: "agent.software",
  reference: "summary",
  subgroups: { repo: "Configure provider repositories", store: "The AppMageOS store: your account, search, install, update, reviews" },
  samples: { provider: "flatpak", state: "off", appId: "org.gnome.Calculator", query: "calculator", id: "flathub", url: "https://dl.flathub.org/repo/flathub.flatpakrepo",
    rating: 5, kind: "app", targetId: "local.bad.App", reason: "Asks for my password" },
  commands: {
    providers: stateView("App Center providers (Flatpak, Android, Windows, ...) and their state", (s) => s?.providers ?? [], { args: z.object({}) }),
    browse: {
      description: "Browse the App Center catalog (filter by provider, category, type, content)", risk: "read",
      options: [{ flag: "-q, --query <query>", description: "Search text", default: "" }, { flag: "-p, --provider <provider>", description: "Provider filter", default: "all" },
        { flag: "-c, --category <category>", description: "Category filter", default: "all" }, { flag: "-t, --type <type>", description: "Runtime type filter", default: "all" },
        { flag: "--content-type <type>", description: "Content filter: app, subsystem, theme, widget, applet, or container", default: "all" },
        { flag: "--limit <limit>", description: "Maximum records", default: "120", type: "number" }],
      timeoutMs: 100_000, rpc: "browse",
      params: (a) => ({ query: a.query ?? "", provider: a.provider || "all", category: a.category || "all", type: a.type || "all", contentType: a.contentType || "all", limit: num(a.limit) ?? 120 }),
    },
    list: { description: "Installed applications (all providers, or one)", risk: "read", quick: true, options: [{ flag: "-p, --provider <provider>", description: "Provider filter", default: "all" }],
      rpc: "listInstalled", params: (a) => ({ provider: a.provider || "all" }) },
    search: { description: "Search the App Center for an application to install", risk: "read", quick: true, args: ["query"],
      options: [{ flag: "-p, --provider <provider>", description: "Provider filter", default: "all" }], timeoutMs: 100_000, rpc: "search", params: (a) => ({ query: a.query, provider: a.provider || "all" }) },
    plan: { quick: true, intents: ["preview installing", "download size", "Box permissions and access"], description: "Preview size, permissions and runtime without installing. Omit --box for the default Box.", risk: "read", args: ["provider", "appId"], argDescriptions: provider,
      options: [destination, repository, { flag: "--operation <operation>", description: "install, uninstall or update" }], timeoutMs: 180_000,
      rpc: "planInstall", params: a => defined({ provider: a.provider, appId: a.appId, box: a.box, repository: a.repository, operation: a.operation }) },
    install: { allowance: asksAgain("installs software"), intents: ["install", "download", "install an app", "install in a Box"], description: "Install an app from a provider (app plan shows what it does first)", risk: "local-write", sameAction: { "AppCenterRpc.install": INSTALL_CARD }, args: ["provider", "appId"], argDescriptions: provider,
      options: [destination, repository, approval], rpc: "install", params: a => defined({ provider: a.provider, appId: a.appId, box: a.box, repository: a.repository, approved: a.plan }) },
    remove: { description: "Uninstall an app", risk: "destructive", sameAction: { "AppCenterRpc.uninstall": INSTALL_CARD }, args: ["provider", "appId"], argDescriptions: provider, options: [destination, approval],
      rpc: "uninstall", params: a => defined({ provider: a.provider, appId: a.appId, box: a.box, approved: a.plan }) },
    update: { allowance: asksAgain("installs software"), description: "Update one app (give its provider) or every app of a provider (default flatpak)", risk: "local-write", sameAction: { "AppCenterRpc.update": INSTALL_CARD }, args: ["[provider]", "[appId]"], argDescriptions: provider,
      options: [destination, approval], rpc: "update", params: a => {
        // One app never falls back to Flatpak: an Ubuntu Box app reached approval as a Flatpak update (Test VM, 2026-12-15).
        if (a.appId && !a.provider) throw new Error(`Name the provider of ${a.appId} (app list shows it): app update <provider> ${a.appId}`);
        return defined({ provider: a.provider || "flatpak", appId: a.appId, box: a.box, approved: a.plan });
      } },
    "auto-updates": { description: "Whether apps update by themselves, which are left out, and why an app was not updated", risk: "read", quick: true, intents: ["are automatic app updates on", "why was this app not updated"],
      rpc: "getAutomaticUpdates", params: () => ({}) },
    "auto-updates set": { allowance: asksAgain("decides whether software changes without a question"), description: "Turn automatic updates on or off for all apps, or for one app (its provider and id)", risk: "local-write", intents: ["switch off automatic updates of apps", "let apps update by themselves again"], args: ["state", "[provider]", "[appId]"],
      argDescriptions: { state: "on or off", provider: "Provider id, together with the app id", appId: "App id (app list shows it)" }, rpc: "setAutomaticUpdates",
      params: a => {
        if (!["on", "off"].includes(a.state)) throw new Error("Say on or off: app auto-updates set off");
        if (Boolean(a.provider) !== Boolean(a.appId)) throw new Error("Name the provider and the app id, or neither for all apps.");
        return defined({ enabled: a.state === "on", provider: a.provider, appId: a.appId });
      } },
    launch: { allowance: asksAgain("starts a program in front of the person"), description: "Launch an installed provider app", risk: "local-write", args: ["provider", "appId"], argDescriptions: provider, timeoutMs: 360_000, rpc: "launch", params: (a) => ({ provider: a.provider, appId: a.appId }) },
    open: { allowance: asksAgain("starts a program in front of the person"), description: "Open a desktop app by its id (e.g. org.appmage.Contacts)", risk: "local-write", noJson: true, args: ["appId"], rpcClass: desktop, timeoutMs: 360_000, rpc: "launchApp", params: (a) => ({ id: a.appId }) },
    "repo list": stateView("Provider repositories (all, or one provider's)", (s, a) => (s?.repositories ?? []).filter((r) => !a.provider || r.provider === a.provider),
      { args: z.object({ provider: z.string().optional().describe("Provider filter") }), flags: { provider: "-p, --provider <provider>" } }),
    "repo add": { allowance: asksAgain("decides where software may come from"),
      description: "Add a provider repository (an app source) by its URL", risk: "outward", args: ["provider", "id", "url"], argDescriptions: provider,
      options: [{ flag: "-n, --name <name>", description: "Display name" }, { flag: "--disabled", description: "Add disabled" }],
      rpc: "addRepository", params: (a) => defined({ provider: a.provider, id: a.id, url: a.url, name: a.name, enabled: !a.disabled }),
    },
    "repo remove": { description: "Remove a provider repository", risk: "destructive", args: ["provider", "id"], argDescriptions: provider, rpc: "removeRepository", params: (a) => ({ provider: a.provider, id: a.id }) },
    "repo enable": { allowance: asksAgain("decides where software may come from"), description: "Enable a provider repository", risk: "local-write", args: ["provider", "id"], argDescriptions: provider,
      rpc: "setRepositoryEnabled", params: (a) => ({ provider: a.provider, id: a.id, enabled: true }) },
    "repo disable": { allowance: asksAgain("decides where software may come from"), description: "Disable a provider repository", risk: "local-write", args: ["provider", "id"], argDescriptions: provider,
      rpc: "setRepositoryEnabled", params: (a) => ({ provider: a.provider, id: a.id, enabled: false }) },
    // The AppMageOS store.
    "store status": { description: "Your store account here: signed in, publisher, upload key", risk: "read", rpcClass: store, rpc: "status", params: () => ({}) },
    "store search": { description: "Search the AppMageOS store", risk: "read", rpcClass: store, args: ["[query]"], rpc: "search", params: (a) => defined({ query: a.query }) },
    "store details": { description: "A store app's listing, rating and reviews", risk: "read", rpcClass: store, args: ["appId"], rpc: "details", params: (a) => ({ appId: a.appId }) },
    "store install": { allowance: asksAgain("installs software"), description: "Install a store app (pinned to its store key)", risk: "outward", effect: { effect: "change", target: (a) => `app:${a?.appId || ""}` }, rpcClass: store,
      args: ["appId"], options: [{ flag: "--accept-permissions <list>", description: "The added permissions the person agreed to, separated by commas" }],
      rpc: "install", params: (a) => defined({ appId: a.appId, acceptPermissions: agreed(a.acceptPermissions) }) },
    "store updates": { description: "Store apps with a newer version", risk: "read", rpcClass: store, rpc: "updates", params: () => ({}) },
    "store update": { allowance: asksAgain("installs software"), description: "Update a store app (diff; stops when permissions grow)", risk: "outward", effect: { effect: "change", target: (a) => `app:${a?.appId || ""}` }, rpcClass: store,
      args: ["appId"], options: [{ flag: "--accept-permissions <list>", description: "The added permissions the person agreed to, separated by commas" }],
      rpc: "update", params: (a) => defined({ appId: a.appId, acceptPermissions: agreed(a.acceptPermissions) }) },
    "store rate": { description: "Rate and review a store app you installed (asks first)", risk: "outward", effect: { effect: "outward", target: (a) => `app:${a?.appId || ""}` }, rpcClass: store,
      args: ["appId"], options: [{ flag: "--rating <n>", description: "1 to 5 stars", required: true, type: "number" }, { flag: "--text <text>", description: "The review" }],
      rpc: "review", params: (a) => defined({ appId: a.appId, rating: num(a.rating), text: a.text }) },
    "store report": { description: "Report a store app or review to the store", risk: "outward", effect: { effect: "outward", target: (a) => `${a?.kind || "app"}:${a?.targetId || ""}` }, rpcClass: store,
      options: [{ flag: "--kind <kind>", description: "app or review", required: true }, { flag: "--target-id <id>", description: "The app or review id", required: true },
        { flag: "--reason <text>", description: "Why", required: true }],
      rpc: "report", params: (a) => ({ kind: a.kind, targetId: a.targetId, reason: a.reason }) },
    "store kill-list": { allowance: asksAgain("decides where software may come from"), description: "Check the store's kill list now", risk: "local-write", effect: "change", rpcClass: store, rpc: "checkKillList", params: () => ({}) },
  },
});
