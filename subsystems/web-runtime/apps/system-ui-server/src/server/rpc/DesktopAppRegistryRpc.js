import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { handedOn } from "../helpers/open-places.js";
import { ASSISTANT_LAUNCH_WAIT_MS, launchWithin, waitOwnWindow, waitShown, waitsForOwnWindow, waitsForShown, withShown } from "../helpers/app-shown.js";

export default class DesktopAppRegistryRpc extends BaseRpc {
  static agentScope = "global";
  @rpcMethod({ risk: "read", permission: "apps.launch",
    // Corpus run 6: "is the media app installed?" was answered from the App Center list,
    // which leaves out built-in apps, so the answer was a false "no".
    intents: ["is the app installed", "which apps are installed", "do I have the app"],
    description: "Every app on this machine, built-in ones included (Files, Media, Settings, ...) and those installed from the App Center: id, name and whether it is running.",
    ownerApps: ["org.appmage.OpenWith", "org.appmage.Settings"],
    schema: z.object({}).optional()
  })
  async listApps() {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.getApps();
  }

  // Alias used by the desktop shell client
  @rpcMethod({ risk: "read", permission: "apps.launch",
    description: "Every app on this machine, built-in ones included (the same list as listApps).",
    agent: false,
    schema: z.object({}).optional()
  })
  async getRegisteredApps() {
    return this.listApps();
  }

  // Resident apps (launch.window.resident) -- kept warm and hidden so they open instantly.
  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Start the resident apps the person keeps ready (Settings: Default Apps), hidden, within the resident budget. Called by the desktop at login.",
    agent: false,
    schema: z.object({}).optional()
  })
  async prewarmResidentApps() {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.prewarmResidentApps();
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "A resident app's page reports its warm window: hidden (warm or closed to the background), shown, or gone.",
    agent: false,
    schema: z.object({
      appId: z.string().min(1).max(200),
      windowInstanceId: z.string().min(1).max(200),
      hidden: z.boolean().optional(),
      gone: z.boolean().optional(),
      memoryMb: z.number().min(0).max(65536).optional()
    })
  })
  async reportResidentWindow(params) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.reportResidentWindow(params);
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Which apps are kept ready in the background (resident): keepAppsReady says whether keeping apps ready is on at all; each app says whether it is keptReady and hidden now.",
    schema: z.object({}).optional()
  })
  async listResidentApps() {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    // "Are any apps kept ready?" with the setting off was answered "the Agent app is": its
    // window was only open (2026-12-08 run 041554, g.today.resident.read-off). With the
    // setting off, closing a window closes it; nothing is kept ready.
    const settings = await service._residentSettings();
    const apps = service.residentWindows().list().map((w) => ({ ...w, keptReady: settings.enabled && !settings.disabled.includes(w.appId) }));
    return { ok: true, keepAppsReady: settings.enabled, apps, ...(settings.enabled ? {} : { note: "Keeping apps ready is off, so no app is kept ready; these windows are only open now." }) };
  }

  @rpcMethod({ permission: "system-only",
    description: "Refresh the desktop application registry.",
    schema: z.object({}).optional()
  })
  async refresh() {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.refresh();
  }

  @rpcMethod({ returns: "own", paths: { filePath: "read", path: "read" }, destinations: { url: "fetch" }, permission: "apps.launch", check: "DesktopWindowRpc.listWindows", intents: ["open the app", "launch", "start the app", "open files", "open my email", "show me my folder", "open the file"],
    description: "Open an app by its id or name (app: \"settings\", \"text editor\"), optionally at something: tab opens one page of it (Settings: {app: \"settings\", tab: \"display\"}; the pages are settings.panels); filePath opens a folder or file (Files, Photos, Office, Draw), url a web page (Browser: a site the user names needs its url, e.g. {app: \"browser\", url: \"https://en.wikipedia.org\"}; without it only the browser opens; not sure of the address: web search first), tab a page (Settings, Calendar), contactId a contact, threadId a conversation (the Assistant). An already open app goes there. Several apps at once: apps: [\"files\", \"text editor\"].",
    ownerApps: ["org.appmage.OpenWith", "org.appmage.Settings"],
    schema: z.object({
      app: z.string().max(256).optional(),
      apps: z.array(z.string().min(1).max(256)).min(1).max(6).optional(),
      id: z.string().optional(),
      appId: z.string().optional(),
      elevated: z.boolean().optional(),
      elevationToken: z.string().optional().nullable(),
      startupIntent: z.enum(["default", "new", "restore"]).optional(),
      windowInstanceId: z.string().optional(),
      tab: z.string().optional(),
      filePath: z.string().optional(),
      path: z.string().optional(),
      url: z.string().url().optional(),
      incognito: z.boolean().optional(),
      browserProfileId: z.string().regex(/^(?:default|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/).optional(),
      threadId: z.string().regex(/^[\w.-]{1,120}$/u).optional()
    })
  })
  async launchApp({ app, apps, id, appId, elevated = false, elevationToken = null, startupIntent = "default", windowInstanceId = null, tab = null, filePath = null, path = null, url = null, incognito = false, browserProfileId, threadId = null }, context) {
    const targetId = id || appId || app;
    if (browserProfileId !== undefined && (!targetId || apps?.length)) {
      throw Object.assign(new Error("A browser profile requires a single Browser launch."), { code: "INVALID_INPUT" });
    }
    // "open files and the text editor" is one call, not two of a voice turn's two
    // actions (2026-12-07 test laptop, g.pair.*: the second app was refused).
    if (Array.isArray(apps) && apps.length) return this._launchSeveral([...new Set([...(targetId ? [targetId] : []), ...apps])], { startupIntent }, context);
    // A web address written as the file is the page to open (2026-12-07 test laptop g.web.site5: the
    // Browser opened on its start page with filePath "https://www.openstreetmap.org").
    if (!url && /^https?:\/\//iu.test(String(filePath || path || ""))) { url = filePath || path; filePath = null; path = null; }
    // A web address alone means "open this page": the default browser, as a link click would.
    if (!targetId && url) return this.openUrl({ url }, context);
    // A file alone opens in its default app, as a double-click would (g.web.link5: "Say which app").
    if (!targetId && (filePath || path)) return this.openFile({ filePath: filePath || path }, context);
    if (!targetId) throw Object.assign(new Error("Say which app: app (a name like \"settings\"), its id, or apps for several."), { code: "INVALID_INPUT" });
    const service = await this.appServer.getService("DesktopAppRegistryService");
    const targetFile = await handedOn(filePath || path);
    // When the launch was asked for, so the speed budget can time it to the app's first frame.
    const launchedAt = Date.now();
    const assistant = Boolean(currentActor() || actorFrom(context?.actor));
    const launch = service.launchApp(targetId, { elevated, elevationToken, startupIntent, windowInstanceId, tab, filePath: targetFile, url, incognito, ...(browserProfileId !== undefined ? { browserProfileId } : {}), ...(threadId ? { threadId } : {}), context });
    const launched = assistant ? await launchWithin(launch, targetId, ASSISTANT_LAUNCH_WAIT_MS, (error) => this.log.warn("Assistant launch failed after the wait", { app: targetId, error: error?.message })) : await launch;
    if (launched?.starting) return launched;
    if (!launched || typeof launched !== "object" || Array.isArray(launched)) return launched;
    const result = { ...launched, launchedAt, serverMs: Date.now() - launchedAt };
    // For the Assistant, "opened" means the window is up (app-shown.js); a person's click returns at once.
    if (!assistant) return result;
    if (waitsForOwnWindow(result)) {
      const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
      if (!windows?.listWindows) return result;
      const own = await waitOwnWindow(() => windows.listWindows(), { windowInstanceId: result.windowInstanceId, appId: result.appId || targetId, name: result.name || null });
      this.log.info("Assistant launch: own window", { app: targetId, shown: own.shown, ms: own.ms });
      return own.shown ? { ...result, shown: true, verified: true, shownMs: own.ms } : result;
    }
    if (!waitsForShown(result)) return result;
    const controller = await this.appServer.getService("UiControllerService").catch(() => null);
    if (!controller) return result;
    const seen = await waitShown(() => controller.allTargets(), { windowInstanceId: result.windowInstanceId, appId: result.appId || null });
    this.log.info("Assistant launch: window shown", { app: targetId, shown: seen.shown, ms: seen.ms });
    return withShown(result, seen, result.name || targetId);
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "A window that just opened exchanges the one-time ticket in its address for what it was opened to do (a file, a Terminal command, a recipient).",
    agent: false,
    schema: z.object({
      ticket: z.string().regex(/^[\w-]{43}$/u),
      windowInstanceId: z.string().min(1).max(256)
    })
  })
  async redeemLaunchTicket(params) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.redeemLaunchTicket(params);
  }

  /** Each app in turn; the result says which opened and which did not. */
  async _launchSeveral(names, { startupIntent }, context) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    const launched = [];
    const starting = [];
    const failed = [];
    const assistant = Boolean(currentActor() || actorFrom(context?.actor));
    for (const name of names) {
      try {
        const launch = service.launchApp(name, { startupIntent, context });
        const result = assistant ? await launchWithin(launch, name, ASSISTANT_LAUNCH_WAIT_MS, (error) => this.log.warn("Assistant launch failed after the wait", { app: name, error: error?.message })) : await launch;
        if (result?.starting) starting.push(name);
        else if (result?.success === false) failed.push({ app: name, error: result.error || "did not open" });
        else launched.push(name);
      } catch (error) {
        failed.push({ app: name, error: error.message });
      }
    }
    return { success: failed.length === 0, launched, ...(starting.length ? { starting, note: "These are still starting and open by themselves when ready." } : {}), ...(failed.length ? { failed, error: `Did not open: ${failed.map((f) => f.app).join(", ")}` } : {}) };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Return lightweight running state for known native applications.",
    schema: z.object({}).optional()
  })
  async listRunningApps() {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.listRunningApps();
  }

  @rpcMethod({ returns: "own", paths: { filePath: "read" }, permission: "apps.launch",
    ownerApps: ["org.appmage.Files"],
    // What "open the file" means after it was read out or previewed (2026-12-07 test laptop run
    // 160108, g.ql2.fu.open: "open it properly" after Quick Look read the file out again).
    description: "Open a file in its default app, as a double-click does (a text file in the Text Editor, a picture in Photos). Reading it out is files read; a preview over the desktop is Quick Look. With NO_APP_FOR_FILE_TYPE nothing opened: the result names the app in App Center that can.",
    intents: ["open this file", "open the text file", "open the file in its app", "open the actual file", "open it in the editor", "open this document", "open the file with its default app", "open it fully, not a preview"],
    schema: z.object({
      filePath: z.string()
    })
  })
  async openFile({ filePath }, context) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.openFile(await handedOn(filePath), { context });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], returns: "own", destinations: { url: "fetch" }, permission: "apps.launch",
    description: "Open a URL in the default browser using system standards (D-Bus OpenURI / xdg-mime / DesktopAppRegistry).",
    schema: z.object({
      url: z.string()
    })
  })
  async openUrl({ url }, context) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.openUrl(url, { context });
  }

  @rpcMethod({ risk: "read", paths: { filePath: "read" }, permission: "apps.launch",
    description: "Get all registered applications supporting a file's MIME type.",
    ownerApps: ["org.appmage.OpenWith"],
    schema: z.object({
      filePath: z.string(),
      exceptAppId: z.string().min(1).max(255).optional().describe("Suggest an app as if this one was not there")
    })
  })
  async getAssociationsForFile({ filePath, exceptAppId }) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.getAssociationsForFile(await handedOn(filePath), { exceptAppId });
  }

  @rpcMethod({ permission: "system-only",
    description: "Set default application for a specific MIME type.",
    ownerApps: ["org.appmage.OpenWith", "org.appmage.Settings"],
    schema: z.object({
      mimeType: z.string().min(3).max(255).regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]*\/[A-Za-z0-9][A-Za-z0-9.+_-]*$/),
      appId: z.string().min(1).max(255)
    })
  })
  async setFileAssociation({ mimeType, appId }) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.setFileAssociation(mimeType, appId);
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Autocomplete folder/file paths or command names.",
    schema: z.object({
      query: z.string()
    })
  })
  async autocompletePath({ query }) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.autocompletePath(query);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    description: "Toggle the visibility of a registered application in the launcher.",
    intents: ["hide an app from the launcher"],
    schema: z.object({
      appId: z.string(),
      visible: z.boolean()
    })
  })
  async toggleAppVisibility({ appId, visible }) {
    const service = await this.appServer.getService("DesktopAppRegistryService");
    return service.toggleAppVisibility(appId, visible);
  }
}
