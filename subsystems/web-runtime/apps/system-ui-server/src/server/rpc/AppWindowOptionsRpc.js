// App window options for web apps and installed apps (2026-12-08; desktop/AppWindowOptions.js):
// a tray icon, minimize or close to the tray, start at login, start hidden in the tray. The
// person sets them from the window's menu or Settings > Apps > Startup Applications; the
// Assistant can set them too ("start Omnix at login"). The shell's window reports and the tray's
// quit are desktop plumbing.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { APP_WINDOW_OPTIONS, appTray, appWindowOptionsStore, cleanWindowOptions } from "../desktop/AppWindowOptions.js";

const appId = z.string().min(1).max(200);
const options = z.object(Object.fromEntries(APP_WINDOW_OPTIONS.map((name) => [name, z.boolean().optional()])));

export default class AppWindowOptionsRpc extends BaseRpc {
  async registry() {
    return this.appServer.getService("DesktopAppRegistryService");
  }

  /** The web apps and installed apps, each with the options that apply. */
  async apps() {
    const registry = await this.registry();
    const apps = (await registry.getApps()).filter((app) => app.launchMode === "web" || app.launchMode === "external");
    return Promise.all(apps.map(async (app) => ({ appId: app.id, name: app.name, icon: app.icon || null, kind: app.launchMode, options: await registry.appWindowOptions(app) })));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The window options of web apps and installed apps: tray icon, minimize/close to the tray, start at login, start minimized.",
    schema: z.object({ appId: appId.optional() }).optional() })
  async list({ appId: id = null } = {}) {
    const apps = await this.apps();
    return { ok: true, apps: id ? apps.filter((app) => app.appId === id) : apps };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], destinations: { options: "none" }, permission: "system-only", risk: "local-write", check: "AppWindowOptionsRpc.list",
    description: "Set a web app's or installed app's window options: tray (icon in the panel), closeToTray, minimizeToTray, autostart (start at login), startMinimized (start hidden in the tray).",
    schema: z.object({ appId, options }) })
  async set({ appId: id, options: patch }) {
    const app = (await this.apps()).find((entry) => entry.appId === id);
    if (!app) return { ok: false, error: `No web app or installed app "${id}".` };
    await appWindowOptionsStore.set(id, cleanWindowOptions(patch));
    const [updated] = (await this.apps()).filter((entry) => entry.appId === id);
    // The open window applies them at once (the desktop passes them to the shell); the tray
    // icon comes and goes with them.
    this.appServer?.io?.emit("app-window-options-changed", { appId: id, options: updated.options });
    if (appTray.windowOf(id) && appTray.report({ appId: id, windowId: appTray.windowOf(id), state: "open", tray: updated.options.tray })) this.emitTray();
    return { ok: true, appId: id, options: updated.options };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false,
    description: "The shell reports a web app's or installed app's window: open, hidden in the tray, or closed.",
    schema: z.object({ appId, windowId: z.string().min(1).max(200), state: z.enum(["open", "hidden", "closed"]), name: z.string().max(200).optional(), icon: z.string().max(400).optional() }) })
  async reportWindow({ appId: id, windowId, state, name = null, icon = null }) {
    const app = (await this.apps()).find((entry) => entry.appId === id);
    const tray = Boolean(app?.options?.tray);
    if (appTray.report({ appId: id, windowId, state, name: name || app?.name, icon: icon || app?.icon, tray })) this.emitTray();
    return { ok: true, tray };
  }

  @rpcMethod({ permission: "system-only", risk: "read", agent: false,
    description: "The tray icons of running web apps and installed apps, for the panel.",
    schema: z.object({}).optional() })
  async trayItems() {
    return { ok: true, items: appTray.items() };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false,
    description: "The tray icon's Quit: close a web app's or installed app's window, hidden or not.",
    schema: z.object({ appId }) })
  async quit({ appId: id }) {
    const windowId = appTray.windowOf(id);
    if (!windowId) return { ok: false, error: "Not running" };
    this.appServer?.io?.emit("app-window-quit", { appId: id, windowId });
    return { ok: true, windowId };
  }

  emitTray() {
    this.appServer?.io?.emit("app-tray-items-changed", { items: appTray.items() });
  }
}
