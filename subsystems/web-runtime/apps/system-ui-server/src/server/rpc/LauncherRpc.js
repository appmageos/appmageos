// The launcher's own pinned apps, apart from the dock's (like Windows Start pins versus
// taskbar pins). Stored as launcher-apps.pinnedAppIds; the first read copies the dock's pins,
// which the launcher's Pinned section showed until now, so nothing a person saw disappears.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const appId = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u);
const GROUP = "launcher-apps";
const MAX_PINS = 64;

export default class LauncherRpc extends BaseRpc {
  async config() {
    return this.appServer.getService("OSConfigurationService");
  }

  /** The stored list; on first use, the dock's pins (what the Pinned section showed before). */
  async pins() {
    const config = await this.config();
    const current = await config.getSettingsStrict(GROUP);
    if (Array.isArray(current.pinnedAppIds)) return current.pinnedAppIds.filter((id) => typeof id === "string");
    const dock = await (await this.appServer.getService("DesktopWindowService")).getPinnedAppIds().catch(() => []);
    const seeded = (Array.isArray(dock) ? dock : []).slice(0, MAX_PINS);
    await config.updateSettingsStrict(GROUP, (settings) => (Array.isArray(settings.pinnedAppIds) ? settings : { ...settings, pinnedAppIds: seeded }));
    return seeded;
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The apps pinned in the launcher (the start menu / app menu), in order. Not the dock: the dock's pins are DesktopWindowRpc.getPinnedAppIds (\"pinned anywhere\" reads both).",
    intents: ["what's pinned in the launcher", "what's pinned in the start menu", "launcher pins in the app menu", "is the calendar pinned anywhere"],
    schema: z.object({}).optional()
  })
  async getPinnedApps() {
    return { pinnedAppIds: await this.pins() };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "LauncherRpc.getPinnedApps",
    description: "Pin or unpin one app in the launcher (the start menu / app menu, its Pinned section), or move it before another pinned app. Only the launcher: the dock is DesktopWindowRpc.setAppPinned. Reads the list back.",
    intents: ["pin to the start menu", "pin in the launcher", "pin app to the app menu", "unpin from the start menu", "remove from the launcher's pinned apps", "unpin from the launcher", "pin calculator to the launcher"],
    example: { appId: "org.appmage.Calculator", pinned: true },
    schema: z.object({ appId, pinned: z.boolean(), beforeAppId: appId.optional() }).strict()
  })
  async setAppPinnedInLauncher({ appId: id, pinned, beforeAppId }) {
    if (beforeAppId !== undefined && (!pinned || beforeAppId === id)) return { ok: false, code: "INVALID_COMMAND_INPUT", error: "beforeAppId moves a pinned app before another one." };
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const apps = await registry?.getApps?.().catch?.(() => null);
    if (pinned && Array.isArray(apps) && !apps.some((a) => a.id === id && a.visible !== false))
      return { ok: false, code: "APP_NOT_FOUND", error: `No app ${id} in the launcher; nothing was pinned.` };
    await this.pins();
    const saved = await (await this.config()).updateSettingsStrict(GROUP, (settings) => {
      const ids = (Array.isArray(settings.pinnedAppIds) ? settings.pinnedAppIds : []).filter((x) => x !== id);
      if (pinned) {
        const at = beforeAppId !== undefined ? ids.indexOf(beforeAppId) : -1;
        if (beforeAppId !== undefined && at < 0) throw Object.assign(new Error("The app to move before is not pinned"), { code: "STALE_TARGET" });
        if (at >= 0) ids.splice(at, 0, id); else ids.push(id);
      }
      if (ids.length > MAX_PINS) throw Object.assign(new Error("Launcher pin limit reached"), { code: "CONTROL_NOT_ACTIONABLE" });
      return { ...settings, pinnedAppIds: ids };
    });
    const pinnedAppIds = [...saved.pinnedAppIds];
    const verified = pinnedAppIds.includes(id) === pinned && (beforeAppId === undefined || pinnedAppIds.indexOf(id) + 1 === pinnedAppIds.indexOf(beforeAppId));
    if (!verified) return { ok: false, code: "VERIFICATION_FAILED", error: "The launcher's pinned list did not change." };
    this.appServer?.io?.emit("launcher-pins-updated", pinnedAppIds);
    // The dock keeps its own pins. A launcher pin says where else the app is still
    // pinned, so "put it in the start menu instead" is not reported done while the dock pin stays
    // (2026-12-07 run 170113, g.pins.*.to-launcher-instead).
    if (pinned) {
      const dock = await (await this.appServer.getService("DesktopWindowService"))?.getPinnedAppIds?.().catch?.(() => null);
      if (Array.isArray(dock) && dock.includes(id)) {
        return { ok: true, verified: true, appId: id, pinned, pinnedAppIds, alsoPinnedIn: ["dock"], remaining: "still pinned on the dock; unpin it there with DesktopWindowRpc.setAppPinned (pinned false)" };
      }
    }
    return { ok: true, verified: true, appId: id, pinned, pinnedAppIds };
  }

  // The recently opened files the Start menu recommends (RecentFilesService).
  async recent() {
    return this.appServer.getService("RecentFilesService");
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The files opened most recently, newest first: the start menu's Recommended files. Hidden, credential and excluded-folder files are never listed; enabled false when Settings > File search > Recent files is off (then files is empty).",
    intents: ["recent files", "what did I open recently", "recommended files in the start menu", "my last opened documents"],
    schema: z.object({ limit: z.number().int().min(1).max(50).optional() }).optional()
  })
  async getRecentFiles({ limit } = {}) {
    return (await this.recent()).list({ limit: limit ?? 12 });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only", risk: "local-write", everyday: true, check: "LauncherRpc.getRecentFiles",
    description: "Remove one file from the recent files (the start menu's Recommended list). The file itself is not touched.",
    intents: ["remove from recommended", "remove this file from recent files", "take a file off my recent files but keep it", "hide this from the start menu's recent list"],
    example: { path: "~/Documents/report.pdf" },
    schema: z.object({ path: z.string().min(1).max(4096) }).strict()
  })
  async removeRecentFile({ path }) {
    const recent = await this.recent();
    const home = await recent.home();
    const resolved = path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
    const result = await recent.remove(resolved);
    this.appServer?.io?.emit("launcher-recent-files-updated", {});
    return result;
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "LauncherRpc.getRecentFiles",
    description: "Clear the whole recent files history (the start menu's Recommended list, shared with GTK apps). Files themselves are not touched. To stop keeping it, set file-index.recentFiles to false.",
    intents: ["clear recent files", "clear my file history", "forget recently opened files"],
    schema: z.object({}).optional()
  })
  async clearRecentFiles() {
    const result = await (await this.recent()).clear();
    this.appServer?.io?.emit("launcher-recent-files-updated", {});
    return result;
  }
}
