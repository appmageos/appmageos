import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const provider = z.string();
const approved = z.string().regex(/^[a-f0-9]{64}$/).optional();
const box = z.string().max(64).optional();
const repository = z.object({
  provider: z.string(),
  id: z.string(),
  name: z.string().optional(),
  url: z.string(),
  enabled: z.boolean().optional()
});

export default class AppCenterRpc extends BaseRpc {
  static ownerApps = ["org.appmage.AppCenter"];

  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.AppCenter";
  }

  service() { return this.appServer.getService("AppCenterService"); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get registered application providers, capabilities and repositories.", schema: z.object({}).optional() })
  async getState() { return (await this.service()).getState(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List compatible installation destinations for the selected application provider.", schema: z.object({ provider, appId: z.string().optional() }) })
  async listDestinations({ provider, appId }) {
    const source = (await this.service()).providers.get(provider);
    return source.destinations ? source.destinations(appId) : [];
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Browse normalized local application catalogs.", schema: z.object({ query: z.string().optional(), provider: provider.optional(), category: z.string().optional(), type: z.string().optional(), contentType: z.enum(["all", "app", "subsystem", "theme", "widget", "applet", "container"]).optional(), limit: z.number().optional(), fast: z.boolean().optional() }).optional() })
  async browse(params = {}) { return (await this.service()).browse(params); }

  @rpcMethod({ ownerApps: ["org.appmage.AppCenter", "org.appmage.Settings"], risk: "read", permission: "system-only", description: "Get the installed trusted content-extension IDs.", schema: z.object({}).optional() })
  async getContentExtensions() { return (await this.service()).providers.get("appmage").getContentExtensions(); }

  @rpcMethod({ permission: "system-only", description: "Apply an installed theme, widget, or panel applet.", schema: z.object({ appId: z.string() }) })
  async applyContentExtension({ appId }) { return (await this.service()).providers.get("appmage").applyContentExtension(appId); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Apps installed through the App Center (store, Android and Windows apps). Built-in apps are not listed; for every app on this machine use DesktopAppRegistryRpc.listApps.", schema: z.object({ provider: provider.optional() }).optional() })
  async listInstalled({ provider: providerId = "all" } = {}) { return (await this.service()).listInstalled(providerId, { includeHidden: true }); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Installed applications with updates available: { apps, unchecked, problem? }. `unchecked` names the sources whose updates could not be checked now; while it is not empty, never say everything is up to date.", intents: ["are my apps up to date", "which apps have updates", "any app updates", "are there app updates"], schema: z.object({ provider: provider.optional() }).optional() })
  async listUpdates({ provider: providerId = "all" } = {}) { return (await this.service()).listUpdates(providerId, { includeHidden: true }); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Whether apps update by themselves, which apps are left out, and what became of each app at the last look: `waiting`, `asks` or `failed`, with the reason. `waitingFor` says what holds all updates back now (offline, metered, battery, busy, live-session).",
    intents: ["do my apps update by themselves", "why was this app not updated", "are automatic app updates on"], schema: z.object({}).optional() })
  async getAutomaticUpdates() { return (await this.service()).automaticUpdates.state(); }

  @rpcMethod({ risk: "local-write", permission: "system-only", check: "AppCenterRpc.getAutomaticUpdates", description: "Turn automatic updates on or off for all apps, or with provider and appId for one app. An update that wants more permissions or comes from another publisher still asks.",
    intents: ["stop this app from updating by itself", "keep this app on its version", "turn off automatic app updates", "stop updating my apps by yourself", "update my apps automatically", "turn on automatic app updates"], schema: z.object({ enabled: z.boolean(), provider: provider.optional(), appId: z.string().max(165).optional() }) })
  async setAutomaticUpdates(params) { return (await this.service()).automaticUpdates.set(params); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get rich details for an application.", schema: z.object({ provider: z.string(), appId: z.string() }) })
  async getAppDetails(params) { return (await this.service()).getAppDetails(params.provider, params.appId); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Search the App Center (the app store: store, Android and Windows apps) for apps to install, by name or what they do. For apps to get on this computer, not a web search.",
    intents: ["search the app store for", "find an app for", "look in the App Center for", "app store search"], schema: z.object({ query: z.string(), provider: provider.optional() }) })
  async search({ query, provider: providerId = "all" }) { return (await this.service()).search(query, providerId); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Preview a software transaction. Omit box for the default destination. Only pass a Box ID or name if a particular existing Box was requested.", schema: z.object({ provider: z.string(), appId: z.string(), box, operation: z.enum(["install", "uninstall", "update"]).optional(), repository: z.string().optional() }) })
  async planInstall(params) { return (await this.service()).planInstall(params.provider, params.appId, params.repository, params.box, params.operation); }

  // From the store it is AppStoreRpc.install by another way, so it asks the same.
  @rpcMethod({ ownerApps: ["org.appmage.AppCenter", "org.appmage.Settings"], permission: "system-only", asksPerson: ({ provider: from }) => from === "store", check: "AppCenterRpc.listInstalled", intents: ["install an app", "get the app", "download and install"],
    description: "Install an application through its provider. For a theme, widget or panel applet, apply: true also turns it on in the same step (a desktop style is switched to and read back).",
    schema: z.object({ provider: z.string(), appId: z.string(), box, approved, repository: z.string().optional(), apply: z.boolean().optional(), spaceConfirmed: z.boolean().optional() }) })
  async install(params, context) {
    const service = await this.service();
    if (service.operationRequiresElevation(params.provider)) {
      const elevation = await this.appServer.getService("OSElevationService");
      if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["app.install"] })) throw new Error("Administrator elevation is required.");
    }
    const installed = await service.install(params.provider, params.appId, params.repository, params.box, params.approved, params.spaceConfirmed === true);
    // "make it look like windows" was switch (not installed) -> install -> switch: one
    // call too many for a voice turn. The approval for the install covers turning it on.
    if (!params.apply) return installed;
    return { ...installed, applied: await service.providers.get("appmage").applyContentExtension(params.appId) };
  }

  @rpcMethod({ permission: "system-only", check: "AppCenterRpc.listInstalled", intents: ["uninstall the app", "remove the app", "delete the app"],  description: "Uninstall an application through its provider.", schema: z.object({ provider: z.string(), appId: z.string(), box, approved }) })
  async uninstall(params, context) {
    const service = await this.service();
    if (service.operationRequiresElevation(params.provider)) {
      const elevation = await this.appServer.getService("OSElevationService");
      if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["app.remove"] })) throw new Error("Administrator elevation is required.");
    }
    return service.uninstall(params.provider, params.appId, { destination: params.box, approved: params.approved });
  }

  @rpcMethod({ permission: "system-only", asksPerson: ({ provider: from }) => from === "store", description: "Update one application or all applications for a provider.", schema: z.object({ provider: z.string(), appId: z.string().optional(), box, approved, spaceConfirmed: z.boolean().optional() }) })
  async update(params, context) {
    const service = await this.service();
    if (service.operationRequiresElevation(params.provider)) {
      const elevation = await this.appServer.getService("OSElevationService");
      if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["app.install"] })) throw new Error("Administrator elevation is required.");
    }
    return service.update(params.provider, params.appId, { destination: params.box, approved: params.approved, spaceConfirmed: params.spaceConfirmed === true });
  }

  @rpcMethod({ permission: "system-only", description: "Launch an installed application through its provider.", schema: z.object({ provider: z.string(), appId: z.string() }) })
  async launch(params) { return (await this.service()).launch(params.provider, params.appId); }

  @rpcMethod({ permission: "system-only", risk: "local-write", description: "Start or stop an installed curated container.", schema: z.object({ appId: z.string(), action: z.enum(["start", "stop"]) }) })
  async controlContainer(params) { return (await this.service()).providers.get("oci").controlOci(params.appId, params.action); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read bounded logs from an installed curated container.", schema: z.object({ appId: z.string(), tail: z.number().int().min(1).max(2000).optional() }) })
  async getContainerLogs(params) { return (await this.service()).providers.get("oci").getOciLogs(params.appId, params.tail); }

  @rpcMethod({ permission: "system-only", description: "Open an interactive terminal attached to a running curated container's CLI.", schema: z.object({ appId: z.string() }) })
  async openContainerCli(params) { return (await this.service()).providers.get("oci").openOciCli(params.appId); }

  @rpcMethod({ risk: "outward", destinations: { url: "fetch" }, permission: "system-only", description: "Add or replace a provider repository.", schema: repository })
  async addRepository(params) { return (await this.service()).addRepository(params); }

  @rpcMethod({ permission: "system-only", check: "AppCenterRpc.getState", description: "Remove a provider repository.", schema: z.object({ provider: z.string(), id: z.string() }) })
  async removeRepository({ provider: providerId, id }) { return (await this.service()).removeRepository(providerId, id); }

  @rpcMethod({ permission: "system-only", check: "AppCenterRpc.getState", description: "Enable or disable a provider repository.", schema: z.object({ provider: z.string(), id: z.string(), enabled: z.boolean() }) })
  async setRepositoryEnabled(params) { return (await this.service()).setRepositoryEnabled(params.provider, params.id, params.enabled); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List apps hidden from App Center and the launcher.", schema: z.object({ provider: z.string().optional() }).optional() })
  async listHiddenApps({ provider = "all" } = {}) { return (await this.service()).getHiddenApps(provider); }

  @rpcMethod({ permission: "system-only", description: "Hide an app from App Center and the launcher.", schema: z.object({ provider: z.string(), appId: z.string() }) })
  async hideApp({ provider, appId }) { return (await this.service()).hideApp(provider, appId); }

  @rpcMethod({ permission: "system-only", description: "Restore a hidden app to App Center and the launcher.", schema: z.object({ provider: z.string(), appId: z.string() }) })
  async unhideApp({ provider, appId }) { return (await this.service()).unhideApp(provider, appId); }

  @rpcMethod({ permission: "system-only",
    description: "Signals whether App Center is currently open, so other windows (e.g. the desktop-wide progress toast) can suppress duplicating what App Center already shows.",
    schema: z.object({ open: z.boolean() })
  })
  async setAppCenterOpen({ open }) { return (await this.service()).setAppCenterOpen(open); }
}
