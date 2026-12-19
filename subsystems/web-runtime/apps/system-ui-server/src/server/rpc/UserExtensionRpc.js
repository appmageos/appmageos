// Widgets and panel applets a person or the Assistant writes (see desktop/UserExtensions.js).
// They are built as projects and installed by CreationRpc.deploy (check, review, the
// person's approval, a kept previous version); this class places, lists, reads and removes them.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { listInstalled, readInstalled, removeInstalled, validateFolder, wrapExtensionHtml, SETTINGS_GROUP } from "../desktop/UserExtensions.js";
import { BUILT_IN_WIDGETS, builtInWidgetFor } from "../desktop/BuiltInWidgets.js";

const id = z.string().min(2).max(48).regex(/^[a-z0-9][a-z0-9-]{1,47}$/u);
const folder = z.string().min(1).max(1024);

export default class UserExtensionRpc extends BaseRpc {
  home() {
    return this.appServer.getService("OSIdentityService").then((identity) => identity.requireCurrentUser().home);
  }

  async packages() {
    return (await this.appServer.getService("CreationService")).packages();
  }

  config() {
    return this.appServer.getService("OSConfigurationService");
  }

  changed(detail) {
    this.appServer.io?.emit?.("user-extensions-changed", detail);
  }

  /** The desktop's saved widgets of one extension (the canvas persists its layout here). */
  async desktopWidgets(extensionId, type = `ext:${extensionId}`) {
    const layout = await (await this.config()).getSettings("desktop-canvas").catch(() => null);
    return (Array.isArray(layout?.widgets) ? layout.widgets : []).filter((widget) => widget?.type === type);
  }

  /** Waits (up to 6 s) for the desktop's saved layout to show `want`; the canvas saves it after it draws the change. */
  async desktopSettles(read, want) {
    for (let waited = 0; waited < 6000; waited += 300) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const now = await read();
      if (want(now)) return now;
    }
    return null;
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "UserExtensionRpc.list",
    description: "Put one of the desktop's own widgets on the workspace shown now (Clock & Weather, Calendar, World Clocks, News, System Status, System Graphs, Sticky Note, Timer, Quick Links, Search), by its name or what it shows (\"weather\" is Clock & Weather), or take it off every workspace with placed: false. Reads the desktop back. Use this, not create new, when one of these matches: build a widget only when none does. A widget only shows; it starts no timer, reminder or alarm (agent triggers create does).",
    intents: ["put a weather widget on my desktop", "add a clock widget", "put a calendar on the desktop", "add a sticky note to my desktop", "show the news on my desktop", "add a timer widget", "remove the weather widget", "take the clock off my desktop"],
    example: { widget: "weather" },
    schema: z.object({ widget: z.string().min(1).max(80), placed: z.boolean().optional() }).strict()
  })
  async placeDesktopWidget({ widget, placed = true }) {
    const match = BUILT_IN_WIDGETS[widget] ? { type: widget, title: BUILT_IN_WIDGETS[widget].title } : builtInWidgetFor(widget);
    if (!match) {
      return { ok: false, code: "NOT_BUILT_IN", error: `The desktop has no built-in "${widget}" widget.`, builtIn: Object.values(BUILT_IN_WIDGETS).map((w) => w.title),
        hint: "One of the person's own installed widgets: UserExtensionRpc.place. None of these: create new kind widget (a project)." };
    }
    const before = await this.desktopWidgets(null, match.type);
    if (placed && before.length) return { ok: true, verified: true, widget: match.title, type: match.type, observed: { onDesktop: before.length, alreadyPlaced: true } };
    if (!placed && !before.length) return { ok: true, verified: true, widget: match.title, type: match.type, observed: { onDesktop: 0 } };
    this.changed({ action: placed ? "place-widget" : "unplace-widget", type: match.type });
    const now = await this.desktopSettles(() => this.desktopWidgets(null, match.type), (list) => (placed ? list.length > 0 : list.length === 0));
    if (!now) return { ok: false, verified: false, code: "NOT_VERIFIED", error: `The desktop did not ${placed ? "add" : "remove"} the ${match.title} widget (is the desktop showing?). Read desktop.widgets.state.` };
    return { ok: true, verified: true, widget: match.title, type: match.type, observed: { onDesktop: now.length } };
  }

  /**
   * A widget is placed by the desktop itself (its own desktop.widget.create, on the workspace
   * shown now), asked through the same event an install sends; read back from the saved layout.
   */
  async placeWidget(extensionId, placed) {
    const before = await this.desktopWidgets(extensionId);
    if (!placed) {
      if (!before.length) return { ok: true, verified: true, id: extensionId, observed: { onDesktop: 0 } };
      this.changed({ action: "unplace-widget", id: extensionId });
      for (let waited = 0; waited < 6000; waited += 300) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (!(await this.desktopWidgets(extensionId)).length) return { ok: true, verified: true, id: extensionId, observed: { onDesktop: 0 } };
      }
      return { ok: false, verified: false, code: "NOT_VERIFIED", error: "The desktop did not take it off (is the desktop showing?). Read desktop.widgets.state." };
    }
    if (before.length) return { ok: true, verified: true, id: extensionId, observed: { onDesktop: before.length, alreadyPlaced: true } };
    this.changed({ action: "place-widget", id: extensionId });
    for (let waited = 0; waited < 6000; waited += 300) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const now = await this.desktopWidgets(extensionId);
      if (now.length) return { ok: true, verified: true, id: extensionId, observed: { onDesktop: now.length } };
    }
    return { ok: false, verified: false, code: "NOT_VERIFIED", error: "The desktop did not add it (is the desktop showing?). Read desktop.widgets.state." };
  }

  async placements() {
    const settings = await (await this.config()).getSettingsStrict(SETTINGS_GROUP);
    return settings.applets && typeof settings.applets === "object" && !Array.isArray(settings.applets) ? settings.applets : {};
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "Check a widget or panel applet folder (no rendering; CreationRpc.check runs the full run check): extension.json (id, name, kind widget|applet, entry, icon, size) and its one self-contained HTML file. Returns errors (must fix) and warnings (e.g. network use, which the sandbox blocks). Writes nothing.",
    intents: ["check my widget", "validate the applet", "is this widget valid"],
    example: { folder: "~/Projects/pomodoro-widget" },
    schema: z.object({ folder }).strict()
  })
  async validate({ folder: dir }) {
    return validateFolder(await this.home(), dir);
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The widgets and panel applets a person installed (written ones, not the built-in ones), with where each applet is placed in the panel.",
    intents: ["which widgets did I make", "list my custom applets", "my installed extensions"],
    schema: z.object({}).optional()
  })
  async list() {
    const [installed, placed] = await Promise.all([this.home().then(listInstalled), this.placements()]);
    return installed.map((item) => (item.kind === "applet" ? { ...item, placed: placed[item.id]?.section || null } : item));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The desktop's own read of one installed extension: its markup wrapped in the sandbox policy (no network) plus the theme colours given, for the sandboxed iframe that shows it.",
    schema: z.object({ id, themeCss: z.string().max(8192).optional() }).strict()
  })
  async read({ id: extensionId, themeCss = "" }) {
    const { extension, html } = await readInstalled(await this.home(), extensionId, await this.packages());
    return { extension, srcdoc: wrapExtensionHtml(html, themeCss.replace(/<\/?style/giu, "")) };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "UserExtensionRpc.list",
    description: "Put an installed panel applet in the panel (section left, center or right; it goes on the panel with the tray and clock), or take it out with placed: false. A widget goes on the desktop's current workspace (once; section is ignored), or comes off every workspace with placed: false. Reads the placement back.",
    intents: ["add my applet to the panel", "put the applet on the right of the panel", "remove my applet from the panel", "put my widget on the desktop", "add the widget I made to my desktop"],
    example: { id: "cpu-dot", section: "right" },
    schema: z.object({ id, section: z.enum(["left", "center", "right"]).optional(), placed: z.boolean().optional() }).strict()
  })
  async place({ id: extensionId, section = "right", placed = true }) {
    const item = (await listInstalled(await this.home())).find((entry) => entry.id === extensionId);
    if (!item || item.broken) return { ok: false, code: "NOT_FOUND", error: `No installed applet "${extensionId}"; install it first.` };
    if (item.kind === "widget") return this.placeWidget(extensionId, placed);
    const saved = await (await this.config()).updateSettingsStrict(SETTINGS_GROUP, (settings) => {
      const applets = { ...(settings.applets && typeof settings.applets === "object" ? settings.applets : {}) };
      if (placed) applets[extensionId] = { section }; else delete applets[extensionId];
      return { ...settings, applets };
    });
    const now = saved.applets?.[extensionId]?.section || null;
    const verified = placed ? now === section : now === null;
    if (verified) this.changed({ action: placed ? "placed" : "unplaced", id: extensionId, section: now });
    return { ok: verified, verified, id: extensionId, observed: { placed: now } };
  }

  @rpcMethod({ permission: "system-only", risk: "destructive", check: "UserExtensionRpc.list",
    description: "Uninstall a widget or panel applet a person installed: it leaves the desktop and the panel. Reads the list back. Built-in widgets and applets are not extensions.",
    intents: ["remove my widget", "uninstall the applet I made"],
    example: { id: "pomodoro" },
    schema: z.object({ id }).strict()
  })
  async remove({ id: extensionId }) {
    const home = await this.home();
    try {
      await removeInstalled(home, extensionId, await this.packages());
    } catch (error) {
      return { ok: false, code: error.code || "REMOVE_FAILED", error: error.message };
    }
    if ((await this.placements())[extensionId]) await (await this.config()).updateSettingsStrict(SETTINGS_GROUP, (settings) => {
      const applets = { ...(settings.applets || {}) };
      delete applets[extensionId];
      return { ...settings, applets };
    });
    const still = (await listInstalled(home)).some((entry) => entry.id === extensionId);
    if (!still) this.changed({ action: "removed", id: extensionId });
    return { ok: !still, verified: !still, removed: extensionId };
  }
}
