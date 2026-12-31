import { catalogHints } from "./app-center/CatalogHints.js";
import { appByName } from "../desktop/AppNames.js";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { APPLICATION_PACKAGES } from "../../client/core/application-packages.generated.js";
import fs from "node:fs";
import { access, readdir, stat, readFile } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import os from "os";
import path from "path";
import { execFile, spawn } from "node:child_process";
import { appCommand } from "../helpers/desktop-exec.js";
import crypto from "crypto";
import chokidar from "chokidar";
import { ResidentWindows, DEFAULT_RESIDENT_BUDGET } from "../desktop/ResidentWindows.js";
import { isAssistantVoiceLaunch, openAssistantVoice } from "../desktop/AssistantVoiceSurface.js";
import { dataHomeOf, registryEntries as installedAppEntries } from "../creations/AppPackages.js";
import { forChild, usingPlaces } from "../helpers/open-places.js";
import { alsoApproved } from "../permissions/ApprovedPlaces.js";
import { mimeTable } from "../../client/core/FileTypes.js";
import { loadSystemMimeDb, opensFiles, pickDefault, rankHandlers } from "../desktop/MimeHandlers.js";
import { noAppAnswer, suggestedAppFor } from "../desktop/SuggestedApps.js";
import { serverText } from "../desktop/serverText.js";
import { checkScopeFields, discoverAppManifest, installedLocalOrigin, manifestScope, normalizeScope } from "../creations/AppScope.js";
import { appTray, appWindowOptionsStore, effectiveWindowOptions } from "../desktop/AppWindowOptions.js";
import { LaunchTickets } from "../desktop/LaunchTickets.js";
import { addressMayCarry } from "../../client/core/LaunchParameters.js";
import { chatFromLink, dialTargetFromLink, linkFromMail, mailFromLink } from "../../client/core/LinkTargets.js";
import { opensOutsideTheSystem } from "../desktop/OpenableAddress.js";
import { workspaceLaunchPlan } from "../desktop/WorkspaceLaunch.js";
/** Launch options naming one item inside an app (OSNotificationService targets): URL and app:open-tab carry them. */
const ITEM_TARGET_KEYS = ["messageId", "conversationId", "eventId"];

const FILE_MIME_TABLE = Object.freeze(mimeTable());
// Its windows open in its own process (openInBrowserProcess).
const BROWSER_APP_ID = "org.appmage.Browser";

/** The Exec line without its field codes: for lists and window matching. A launch reads the line with execCommand. */
function commandWithoutDesktopFileArguments(command) {
  return String(command || "")
    // Flatpak wraps file/URI field codes in forwarding markers. When no file
    // was requested, the whole marker group must disappear with the field
    // code; passing an empty `@@u ... @@` group makes the app exit at launch.
    .replace(/@@u?\s+%[fFuU]\s+@@/g, "")
    .replace(/%[fFuUick]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Window-reuse and tab/context switching for "component" apps -- read this
// before adding a new built-in app or wiring another one into reuse.
//
// Every "component" app runs as ONE native window per windowInstanceId (see
// desktop.rs's create_window handler). `launchPolicy` controls whether a
// normal relaunch (no explicit "New Window") reuses that one window instead
// of spawning a duplicate:
//   - "singleton" / "shared": relaunch reuses+focuses the existing window.
//     ("singleton" vs "shared" only affects other UI, e.g. dock badges --
//     both reuse identically here.) An explicit startupIntent:"new" (dock
//     right-click > New Window) always bypasses reuse, for every app.
//   - unset: every launch gets its own new window, never reused.
//
// Reuse is ALWAYS keyed by app id alone (`${launchPolicy}-${app.id}`) --
// never by launch args/context. These are single windows that manage their
// OWN tabs internally (Files, Text Editor, Office, Draw, Photos, Terminal,
// and even non-tabbed Settings, which treats its sidebar panels the same
// way) -- there is no one-window-per-document model here. Do NOT try to
// make reuse context-aware by hashing options into windowInstanceId; that
// was tried and reverted (2026-08-16) because it opens a SEPARATE native
// window per file instead of a new tab in the existing one.
//
// To deliver "open this specific file/tab" into a window that might already
// be open, an app declares `contextKey: "<launchApp option name>"` (e.g.
// "filePath", "tab") on its BUILTIN_APPS entry. Whenever that option is
// present, launchApp() emits a generic `app:open-tab` socket event:
//   { appId, windowInstanceId, [contextKey]: value }
// The app's OWN client-side component must listen for this and either
// select a matching existing tab/pane or open a new one -- the server does
// NOT touch the webview's URL or reload it (a full reload would destroy
// every other open tab). Every current tabbed app already does this two
// ways:
//   - Files (OsFileManagerApp.js) and Terminal (OsTerminalApp.js) each have
//     their own `socket.on("app:open-tab", ...)` handler.
//   - Text Editor / Office / Draw / Photos all inherit it for free from
//     OsAppShellBase's `documentMode` (see app-shell/OsAppShellBase.js) --
//     its handler calls `loadFile(filePath)`, which already dedups by path
//     (selects the existing tab instead of duplicating it).
//   - Settings (OsSettingsShell.js) has its own handler that clicks the
//     matching `[data-tab="..."]` sidebar button.
//
// When adding a new tabbed/document built-in app: set `contextKey` on its
// entry below, and either extend OsAppShellBase's documentMode (get the
// listener + dedup for free) or add your own `socket.on("app:open-tab", ...)`
// handler that dedups by whatever identifies "the same tab" for that app.
// Skipping this means relaunching the app with different args will just
// refocus whatever was already showing, silently ignoring the new args.
export const BUILTIN_APPS = [
  ...APPLICATION_PACKAGES.filter(item => item.kind === "app").map(item => item.registry),
];

/** What a site said is kept by its address; what an installed app on this machine was told, apart from that. */
const webScopeKey = (app) => (installedLocalOrigin(app) ? `installed ${app.url}` : app.url);

export default class DesktopAppRegistryService extends BaseService {
  static getAppDefaultIcon(appId) {
    if (!appId) return "application-x-executable";
    if (appId.startsWith("org.appmage.")) {
      const shortName = appId.slice("org.appmage.".length).toLowerCase();
      return `appmage-${shortName}`;
    }
    return "application-x-executable";
  }

  getAppDefaultIcon(appId) {
    return DesktopAppRegistryService.getAppDefaultIcon(appId);
  }

  constructor(appServer, config = {}) {
    super(appServer, config);
    this.apps = [];
    this.launchedNativeApps = new Map();
    this.cachedPathBinaries = [];
    this.manifestPath = config.manifestPath || DesktopAppRegistryService.MANIFEST_PATH;
    this.applicationDirs = this.resolveApplicationDirs();
    this.refreshPromise = this.refresh();
    if (this.config.watch !== false) {
      this.setupWatcher();
    }
  }

  resolveApplicationDirs() {
    let home = process.env.HOME;
    try {
      const info = os.userInfo?.();
      if (info?.homedir) {
        home = info.homedir;
      }
    } catch {}
    const dirs = [
      ...(home ? [path.join(home, ".local/share/applications")] : []),
      "/usr/share/applications",
      "/usr/local/share/applications",
      "/var/lib/flatpak/exports/share/applications",
      "/var/lib/snapd/desktop/applications"
    ];

    return dirs;
  }

  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.processService = await this.appServer.getService("OSProcessService");
    this.elevationService = await this.appServer.getService("OSElevationService");
    this.configuration = await this.appServer.getService("OSConfigurationService");
    this.scanPathBinaries();
    // AppCenterService is a deferred (non-boot-critical) service, so its
    // provider-managed app catalog isn't available during the initial
    // refresh. Re-run the registry refresh once every deferred service has
    // finished starting so store/provider apps appear without a manual
    // rescan.
    this.appServer.getEventManager?.().local?.on?.("ALL_SERVICES_READY", () => {
      this.refresh({ provider: "all" }).catch(error => this.log.warn("Provider refresh failed", error));
    });
  }

  setupWatcher() {
    const dirsToWatch = this.applicationDirs;
    if (dirsToWatch.length > 0) {
      this.log.info(`DesktopAppRegistryService: Watching XDG folders for updates: ${dirsToWatch.join(", ")}`);
      const watcher = this.applicationWatcher = chokidar.watch(dirsToWatch, { ignoreInitial: true, depth: 0 });
      watcher.on("all", (event, filePath) => {
        const provider = this.watchedExports?.get(path.dirname(filePath)) || this.watchedExports?.get(filePath);
        this.log.info(`XDG folders changed (${event}: ${filePath}). Refreshing ${provider || "registry"}...`);
        this.desktopChangeTimers ||= new Map();
        clearTimeout(this.desktopChangeTimers.get(provider));
        this.desktopChangeTimers.set(provider, setTimeout(() => {
          this.desktopChangeTimers.delete(provider);
          this.refresh({ provider }).catch(error => this.log.warn("Desktop refresh failed", error));
        }, 100));
      });
    }
  }

  async parseDesktopFile(filePath, presetContent = null) {
    try {
      const content = presetContent !== null ? presetContent : await fs.promises.readFile(filePath, "utf-8");
      const lines = content.split("\n");
      let name = "";
      let execCmd = "";
      let icon = "";
      let categories = "";
      let startupWmClass = "";
      let noDisplay = false;
      let mimeList = [];
      let keywordsList = [];
      let aliasesList = [];
      const searchWords = {};

      let currentSection = "";
      let actionConfigs = {}; // actionId -> { name, exec }
      let actionList = [];

      for (let line of lines) {
        line = line.trim();
        if (!line || line.startsWith("#")) continue;
        if (line.startsWith("[") && line.endsWith("]")) {
          currentSection = line;
          continue;
        }

        if (currentSection === "[Desktop Entry]") {
          const translated = /^(?:Name|Keywords)\[([a-z]{2})[^\]]*\]=(.+)$/u.exec(line);
          if (translated) {
            // The app's name and search words in other languages: the launcher finds it by them.
            (searchWords[translated[1]] ||= []).push(...translated[2].split(";").map(word => word.trim()).filter(Boolean));
          } else if (line.startsWith("Name=")) {
            name = line.substring(5);
          } else if (line.startsWith("Exec=")) {
            execCmd = line.substring(5);
          } else if (line.startsWith("Icon=")) {
            icon = line.substring(5);
          } else if (line.startsWith("Categories=")) {
            categories = line.substring(11);
          } else if (line.startsWith("StartupWMClass=")) {
            startupWmClass = line.substring(15).trim();
          } else if (line.startsWith("NoDisplay=true")) {
            noDisplay = true;
          } else if (line.startsWith("MimeType=")) {
            mimeList = line.substring(9).split(";").map(m => m.trim()).filter(Boolean);
          } else if (line.startsWith("Keywords=")) {
            keywordsList = line.substring(9).split(";").map(k => k.trim().toLowerCase()).filter(Boolean);
          } else if (line.startsWith("X-AppMage-Aliases=")) {
            aliasesList = line.substring(18).split(";").map(a => a.trim().toLowerCase()).filter(Boolean);
          } else if (line.startsWith("Actions=")) {
            actionList = line.substring(8).split(";").map(a => a.trim()).filter(Boolean);
          }
        } else if (currentSection.startsWith("[Desktop Action ") && currentSection.endsWith("]")) {
          const actionId = currentSection.substring(16, currentSection.length - 1).trim();
          if (!actionConfigs[actionId]) actionConfigs[actionId] = { name: "", exec: "" };
          if (line.startsWith("Name=")) {
            actionConfigs[actionId].name = line.substring(5);
          } else if (line.startsWith("Exec=")) {
            actionConfigs[actionId].exec = line.substring(5);
          }
        }
      }

      if (noDisplay || !name || !execCmd) return null;

      const rawCommand = execCmd;
      // Desktop field codes are expanded by a desktop launcher, not a shell.
      // Store a no-file launch command alongside the original command used
      // when an explicit file is supplied.
      execCmd = commandWithoutDesktopFileArguments(execCmd);

      // Normalize Categories to System/Utilities
      let category = "Utilities";
      if (categories && (categories.toLowerCase().includes("system") || categories.toLowerCase().includes("settings") || categories.toLowerCase().includes("administration"))) {
        category = "System";
      }

      const id = path.basename(filePath, ".desktop");
      // Only installed Box records can publish guest applications.
      if (/^(?:waydroid|wine)(?:[.-]|$)/i.test(id)
        || /(?:^|[\s/])(?:waydroid|wine(?:64|boot|cfg|console|file|server)?)(?:\s|$)/i.test(execCmd)) return null;

      // Build actions array for the app
      const actions = [];
      actionList.forEach(actId => {
        const actCfg = actionConfigs[actId];
        if (actCfg && actCfg.name && actCfg.exec) {
          actions.push({
            id: actId,
            name: actCfg.name,
            command: commandWithoutDesktopFileArguments(actCfg.exec)
          });
        }
      });

      return {
        id,
        name,
        icon: icon || "app",
        category,
        launchMode: "native",
        ...(startupWmClass && startupWmClass.toLowerCase() !== id.toLowerCase() ? {
          // Some apps (Chrome/Chromium-based Flatpaks in particular) report a
          // Wayland app_id that differs from their own desktop-entry id --
          // e.g. com.google.Chrome's window reports app_id "google-chrome".
          // StartupWMClass= is the freedesktop desktop-entry-spec field that
          // exists precisely to declare this, so live windows can still be
          // correlated back to the registered app (and its icon) instead of
          // falling back to the raw, unresolvable app_id.
          nativeAppIds: [startupWmClass]
        } : {}),
        command: execCmd,
        rawCommand: rawCommand,
        pinned: false,
        actions,
        mimeTypes: mimeList,
        aliases: [...new Set([...keywordsList, ...aliasesList])],
        ...(Object.keys(searchWords).length ? { searchWords } : {})
      };
    } catch (err) {
      this.log.error(`Error parsing desktop file ${filePath}:`, err);
      return null;
    }
  }

  // /usr/share/applications and /usr/local/share/applications are the only
  // applicationDirs entries under /usr — the one path a subsystem's
  // systemd-sysext merge/refresh remounts. This process's own mount
  // namespace is a snapshot from when it started, so a plain fs.readdir()
  // here never sees a subsystem's newly-appeared .desktop file (e.g.
  // Waydroid, right after installing Android) no matter how many times
  // refresh() re-runs — restarting the whole backend to pick up a fresh
  // mount view was tried and reverted (it also tears down window/session
  // state). appmage-subsystemctl's refresh_extensions() instead writes a
  // fresh listing of just these two directories here, from the privileged
  // path that already has a live view right after the remount. Everything
  // else in applicationDirs lives under /var or $HOME, untouched by any
  // sysext mount, so it's scanned live as normal.
  /**
   * The built-in app whose own package manifest declares the type: a plain text file opens in the
   * Text Editor, not in Office, whose desktop entry also lists text/plain and sorts first
   * (2026-12-08 run 041554, g.ql2.fu.open: "open it properly" opened notes.txt in Office).
   */
  static ownDefaultFor(apps, mimeType) {
    const own = BUILTIN_APPS.find(ba => ba.mimeTypes?.includes(mimeType));
    return own ? (apps || []).find(a => a.id === own.id) || null : null;
  }

  static MANIFEST_PATH = "/var/lib/appmage/desktop-files-manifest.json";
  static MANIFEST_COVERED_DIRS = new Set(["/usr/share/applications", "/usr/local/share/applications"]);

  async loadDesktopFilesManifest() {
    try {
      const raw = await fs.promises.readFile(this.manifestPath, "utf-8");
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  refresh({ provider, desktopsOnly = false } = {}) {
    // Order publication so a slower initial scan cannot overwrite an install.
    const perform = () => (provider || desktopsOnly) && this.hostApps
      ? this.publishInventory(provider, desktopsOnly) : this.scanInventory();
    // Desktop path: an app source that is still starting never holds up the list. The list is read
    // again when that source is ready (ALL_SERVICES_READY, see ServiceRegistry).
    const context = this.appServer.getContextManager?.();
    const desktopPath = () => context?.run ? context.run({ ...context.getStore?.(), desktopPath: true }, perform) : perform();
    const request = (this.inventoryQueue || Promise.resolve()).then(desktopPath);
    this.inventoryQueue = request.catch(() => {});
    return request;
  }

  async scanInventory() {
    this.log.debug("Refreshing app registry...");
    const apps = [...BUILTIN_APPS];
    const searchDirs = this.applicationDirs;
    const manifest = await this.loadDesktopFilesManifest();

    const positions = new Map(apps.map((app, index) => [app.id, index]));
    const mergeOrAddApp = (app) => {
      const existingIdx = positions.get(app.id) ?? -1;
      if (existingIdx !== -1) {
        const existing = apps[existingIdx];
        apps[existingIdx] = {
          ...existing,
          icon: (app.icon && app.icon !== "app") ? app.icon : (existing.icon || DesktopAppRegistryService.getAppDefaultIcon(existing.id)),
          category: existing.category || app.category,
          actions: [...(existing.actions || []), ...(app.actions || [])],
          mimeTypes: [...new Set([...(existing.mimeTypes || []), ...(app.mimeTypes || [])])],
          aliases: [...new Set([...(existing.aliases || []), ...(app.aliases || [])])],
          searchWords: { ...app.searchWords, ...existing.searchWords }
        };
      } else {
        if (!app.icon || app.icon === "app") {
          app.icon = DesktopAppRegistryService.getAppDefaultIcon(app.id);
        }
        positions.set(app.id, apps.length);
        apps.push(app);
      }
    };

    // Apps installed outside the OS image (local, store, side-loaded) that the runtime
    // can launch. A system app's id always wins; an installed package can never replace one.
    try {
      const home = this.findSessionUser()?.home;
      for (const app of home ? await installedAppEntries(dataHomeOf(home)) : []) {
        if (!positions.has(app.id)) mergeOrAddApp(app);
      }
    } catch (err) {
      this.log.warn(`Installed apps were not read: ${err.message}`);
    }

    for (const dir of searchDirs) {
      const manifestEntry = manifest?.[dir];
      if (DesktopAppRegistryService.MANIFEST_COVERED_DIRS.has(dir) && manifestEntry) {
        this.log.debug(`Reading .desktop files for ${dir} from manifest (live-mount-safe path)`);
        try {
          const entries = Object.entries(manifestEntry).filter(([name]) => name.endsWith(".desktop"));
          this.log.debug(`Found ${entries.length} files in ${dir} (manifest)`);
          const parsed = await Promise.all(entries.map(([name, content]) => this.parseDesktopFile(path.join(dir, name), content)));
          for (const app of parsed.filter(Boolean)) mergeOrAddApp(app);
        } catch (err) {
          this.log.error(`Failed to parse manifest entries for ${dir}:`, err);
        }
        continue;
      }
      if (await fs.promises.access(dir).then(() => true, () => false)) {
        this.log.debug(`Scanning directory for .desktop files: ${dir}`);
        try {
          const files = await fs.promises.readdir(dir);
          this.log.debug(`Found ${files.length} files in ${dir}`);
          const desktopFiles = files.filter(f => f.endsWith(".desktop"));
          const parsed = await Promise.all(desktopFiles.map(file => this.parseDesktopFile(path.join(dir, file))));
          for (const app of parsed.filter(Boolean)) mergeOrAddApp(app);
        } catch (err) {
          this.log.error(`Failed to scan directory ${dir}:`, err);
        }
      } else {
        // A search directory that is absent (no snapd, no ~/.local/share/applications yet) is normal.
        this.log.debug(`Directory does not exist: ${dir}`);
      }
    }

    this.hostApps = apps;
    return this.publishInventory();
  }

  async publishInventory(provider, desktopsOnly = false) {
    const apps = this.hostApps.map(item => ({ ...item }));
    const ids = new Set(apps.map(item => item.id));
    const commands = new Set(apps.flatMap(item => item.rawCommand?.split(/\s+/) || []));
    this.sourceApps ||= new Map();
    // Category is normalized to Title Case for consistent filter matching.
    const titleCase = s => s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "Utilities";
    try {
      const appCenter = await this.appServer.getService("AppCenterService");
      const sources = desktopsOnly ? [] : appCenter.providers.select(provider || "all").filter(source => source.definition.launcher !== false);
      const visibility = desktopsOnly ? {} : await appCenter.getHiddenApps();
      const batches = await Promise.allSettled(sources.map(async source => {
        if (this.applicationWatcher && source.desktopDirectory) {
          this.watchedExports ||= new Map();
          if (!this.watchedExports.has(source.desktopDirectory)) {
            this.applicationWatcher.add(source.desktopDirectory);
            this.watchedExports.set(source.desktopDirectory, source.definition.id);
          }
        }
        const records = await appCenter.listInstalled(source.definition.id, { includeHidden: false, visibility });
        return source.launcherRecords ? source.launcherRecords(records, this) : records;
      }));
      for (const [index, batch] of batches.entries()) {
        const id = sources[index].definition.id;
        if (batch.status === "fulfilled") this.sourceApps.set(id, batch.value);
        else {
          if (provider && provider !== "all") throw batch.reason;
          this.log.warn("Failed to refresh installed apps for " + id, batch.reason);
        }
      }
      for (const records of this.sourceApps.values()) for (const managed of records) {
        if (managed.contentType !== "app" || managed.capabilities?.launch === false) continue;
        if (managed.hidden || ids.has(managed.id) || commands.has(managed.desktopCommandId)) continue;
        ids.add(managed.id);
        apps.push({
          id: managed.id,
          name: managed.name || managed.id,
          icon: managed.icon || "application-x-executable",
          category: titleCase(managed.categories?.[0]) || "Utilities",
          launchMode: "provider",
          provider: managed.provider,
          runtimeType: managed.runtimeType,
          nativeAppIds: [...new Set([
            managed.nativeAppId,
            ...(managed.nativeAppIds || [])
          ].filter(Boolean))],
          pinned: false,
          aliases: managed.aliases || [],
          searchWords: managed.searchWords || {},
          mimeTypes: managed.mimeTypes || []
        });
      }
    } catch (error) {
      if (provider && provider !== "all") throw error;
      this.log.warn(`Unable to import provider-managed applications: ${error.message}`);
    }

    // Desktop destinations are provisioned components, never installable apps.
    // Read Machines metadata only on publication, never while typing.
    try {
      const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
      for (const entry of machines?.boxManager?.desktopEntries?.() || []) {
        if (ids.has(entry.id)) continue;
        ids.add(entry.id);
        apps.push(entry);
      }
    } catch (error) {
      this.log.warn("Unable to import Box desktops", error);
    }

    // Internal-only apps that should never appear in the launcher.
    // "appmage-tray-test" is a dev tool.
    const LAUNCHER_INTERNAL = new Set(["appmage-tray-test"]);

    // appmage.mode=live/recovery was never actually written to the kernel
    // cmdline by anything in the boot path (only documented as intended --
    // confirmed live 2026-08-19: /proc/cmdline never carries it, so this
    // gate silently hid the installer from the launcher/dock on every boot,
    // dev VM or otherwise). InstallerService.isInstalled() is the single
    // shared check for this (see its own comment for the installed.json
    // marker details) -- every other consumer of "is this system
    // installed" should call it too instead of re-deriving the marker path.
    // Defaulting this to "available" on any lookup failure was backwards
    // and dangerous: it meant a broken/missing InstallerService lookup for
    // ANY reason silently showed and auto-launched the installer even on a
    // fully installed system (confirmed live 2026-08-19, on a freshly
    // persistent-installed account: the installer appeared in the
    // launcher/dock/desktop icon AND auto-launched, crashing because
    // appmage-installerd.service correctly refuses to run once installed).
    // Fail closed (hidden) on any error instead -- worst case the installer
    // is briefly unreachable on a genuinely live system, never wrongly
    // exposed on an installed one.
    let installerAvailable = false;
    try {
      const installer = await this.appServer.getService("org.appmage.Installer::InstallerService");
      // Offered: live (not installed) and not switched off by the machine's profile (§14.4).
      installerAvailable = await installer.isOffered();
    } catch {}
    const filteredApps = apps.filter(app => {
      // Drop internal-only entries
      if (LAUNCHER_INTERNAL.has(app.id)) return false;
      if (app.id === "org.appmage.Installer" && !installerAvailable) return false;
      return true;
    });

    try {
      const configServer = await this.appServer.getService("OSConfigurationService");
      const sessionUser = this.findSessionUser();
      const config = await configServer.getSettings("launcher-apps", sessionUser);
      const hidden = new Set(config.hidden || []);
      for (const app of filteredApps) {
        app.visible = !hidden.has(app.id);
      }
    } catch (err) {
      this.log.warn(`Failed to apply launcher-apps visibility: ${err.message}`);
      for (const app of filteredApps) {
        app.visible = true;
      }
    }

    for (const app of filteredApps) {
      if (!app.icon || app.icon === "app") {
        app.icon = DesktopAppRegistryService.getAppDefaultIcon(app.id);
      }
    }

    this.apps = filteredApps.sort((a, b) =>
      (a.name || a.title || a.id || "").toLowerCase().localeCompare((b.name || b.title || b.id || "").toLowerCase()));
    catalogHints(this.appServer).published = ids;
    this.hasInventory = true;
    this.log.info(`Registry refresh complete. Total apps: ${this.apps.length}`);
    this.appServer.getEventManager().emit("desktopAppsChanged");
    // Every install/uninstall/hide/unhide across every app type (appmage,
    // OCI, CLI, Flatpak, Windows, Android apps, subsystems) already calls
    // refresh() as its one common completion step — broadcasting here, once,
    // is what makes every client (launcher, dock, anything else) stay live
    // without needing its own per-mutation-type wiring or ever scanning
    // anything itself. Previously this only reached the server-internal
    // EventManager, never actual connected clients, which is why the dock
    // and (outside the native-.desktop-file-watcher path) the launcher could
    // both go stale until the next login.
    if (this.appServer.io) this.appServer.io.emit("desktopAppsChanged");
    return this.apps;
  }

  async toggleAppVisibility(appId, visible) {
    const configServer = await this.appServer.getService("OSConfigurationService");
    const sessionUser = this.findSessionUser();
    const config = await configServer.getSettings("launcher-apps", sessionUser);
    const hidden = new Set(config.hidden || []);
    
    if (visible) {
      hidden.delete(appId);
    } else {
      hidden.add(appId);
    }
    
    config.hidden = Array.from(hidden);
    // The list says it before the setting is stored: storing tells the open pages, and they read the list at once.
    const app = this.apps?.find((one) => one.id === appId), before = app?.visible;
    if (app) app.visible = Boolean(visible);
    try {
      await configServer.saveSettings("launcher-apps", config, sessionUser);
    } catch (error) {
      if (app) app.visible = before;
      throw error;
    }

    await this.refresh();
    return { success: true, appId, visible };
  }

  async getApps() {
    if (!this.hasInventory && this.refreshPromise) await this.refreshPromise;
    return (this.apps || []).slice();
  }

  /** Whether one of the app's windows is open now (the compositor's list). */
  async _windowOpen(appId) {
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const open = (await windows?.listWindows?.().catch(() => []) || []);
    return open.some((w) => w.appId === appId || w.nativeAppId === appId);
  }

  /** The warm, hidden windows of resident apps (generic; see ResidentWindows). */
  residentWindows() {
    return this._residentWindows || (this._residentWindows = new ResidentWindows({ log: this.log }));
  }

  async _residentSettings() {
    const config = await this.appServer.getService("OSConfigurationService").catch(() => null);
    const behavior = (await config?.getSettings?.("desktop-behavior").catch(() => null)) || {};
    const disabled = String(behavior.notReadyApps || "").split(",").map((x) => x.trim()).filter(Boolean);
    return { enabled: behavior.keepAppsReady !== false, disabled, budget: DEFAULT_RESIDENT_BUDGET };
  }

  /**
   * Show a resident app's warm hidden window in a mode. The page is told first (it
   * sizes and lays itself out for the mode while still hidden, then maps itself); the window is
   * pre-placed for the mode. Returns null when the page does not answer in time (it is gone),
   * so the caller opens the app the ordinary way.
   */
  async showResident(app, { windowInstanceId, mode, size, startsMini, options = {} }) {
    const resident = this.residentWindows();
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    await windows?.prepareLaunchPlacement?.(app, { startsMini: Boolean(startsMini), reuse: false });
    const started = Date.now();
    const acked = resident.waitShown(app.id);
    this.appServer?.io?.emit?.("app:resident-show", { appId: app.id, windowInstanceId, mode, ...size, intent: options.intent || null, requestedAt: started });
    if (!(await acked)) {
      this.log.warn(`Resident window of ${app.id} did not answer; opening it normally`);
      return null;
    }
    const shownMs = Date.now() - started;
    this.log.info(`Resident ${app.id} shown in ${mode} mode in ${shownMs} ms`);
    return { success: true, mode: "component", resident: true, windowMode: mode, component: app.component, name: app.name, icon: app.icon, windowInstanceId, shownMs, ...size, ...(startsMini ? { startMode: "mini" } : {}) };
  }

  /** At login, start the resident apps the person keeps ready, hidden, within the budget. */
  async prewarmResidentApps() {
    // Web apps and installed apps the person starts at login (Settings > Apps > Startup).
    const autostarted = await this.autostartApps().catch((error) => {
      this.log.warn(`Starting apps at login failed: ${error.message}`);
      return [];
    });
    const settings = await this._residentSettings();
    if (!settings.enabled) return { ok: true, started: [], autostarted };
    const apps = await this.getApps();
    // An app already open is not prewarmed: creating its window again would raise it.
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    const open = new Set((await windows?.listWindows?.().catch(() => []) || []).flatMap((w) => [w.appId, w.nativeAppId]).filter(Boolean));
    const started = [];
    for (const app of this.residentWindows().toPrewarm(apps.filter((a) => !open.has(a.id)), settings)) {
      try {
        await this.launchApp(app.id, { startupIntent: "warm" });
        started.push(app.id);
      } catch (error) {
        this.log.warn(`Prewarming ${app.id} failed: ${error.message}`);
      }
    }
    return { ok: true, started, autostarted };
  }

  /** A resident page reports its state; windows over the budget (or turned off in
   * Settings) are let go, least recently shown first. */
  async reportResidentWindow({ appId, windowInstanceId, hidden = false, gone = false, memoryMb = null }) {
    const resident = this.residentWindows();
    const entry = resident.report({ appId, windowInstanceId, hidden, gone, memoryMb });
    if (hidden) await this.evictResidentWindows().catch((error) => this.log.warn(`Resident eviction failed: ${error.message}`));
    return { ok: true, entry: resident.get(appId) || entry };
  }

  /** Let hidden resident windows go: over budget, turned off, or all under memory pressure. */
  async evictResidentWindows({ pressure = false } = {}) {
    const settings = await this._residentSettings();
    const resident = this.residentWindows();
    const out = settings.enabled ? resident.toEvict({ ...settings, pressure }) : resident.list().filter((w) => w.hidden);
    for (const w of out) {
      resident.report({ appId: w.appId, windowInstanceId: w.windowInstanceId, gone: true });
      this.appServer?.io?.emit?.("app:resident-evict", { appId: w.appId, windowInstanceId: w.windowInstanceId });
    }
    return { ok: true, evicted: out.map((w) => w.appId) };
  }

  /**
   * The image file the native trusted frame (shell external_app.rs) shows for an installed or web
   * app: its own icon file, the site's cached icon, or the generic app icon. Never a Bootstrap
   * glyph name, which GTK cannot draw (2026-12-07: third-party frames showed no icon at all).
   */
  async frameIconPath(app) {
    const icons = await this.appServer?.getService?.("IconService")?.catch?.(() => null);
    for (const name of [app?.icon, "application-x-executable"]) {
      const file = name && icons?.resolveIcon ? await icons.resolveIcon(String(name)).catch(() => null) : null;
      if (typeof file === "string" && path.isAbsolute(file) && /\.(svg|png|jpe?g|ico)$/iu.test(file)) return file;
    }
    return null;
  }

  /**
   * A web app's scope (creations/AppScope.js): its manifest's fields, else the `app_scope` its
   * site publishes in its web manifest (AppBuilder apps do), else the whole origin. Found scopes
   * are kept for an hour; a site that does not answer in time opens with the whole origin.
   */
  async webAppScope(app) {
    let fields = app.scope || await this.appScopeOverride(app) || null;
    if (!fields) {
      this.webScopeCache ||= new Map();
      const key = webScopeKey(app);
      const cached = this.webScopeCache.get(key);
      if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
        fields = cached.fields;
      } else {
        const site = await discoverAppManifest(app.url, { ownOrigin: installedLocalOrigin(app) }).catch((error) => {
          this.log?.info?.(`No app scope found for ${app.id}: ${error.message}`);
          return null;
        });
        fields = site?.scope || null;
        this.webScopeCache.set(key, { at: Date.now(), fields, windowOptions: site?.windowOptions || {} });
      }
    }
    try {
      return normalizeScope(fields, app.url);
    } catch {
      return { scope: null, url: app.url };
    }
  }

  /**
   * The window options that apply to a web app or installed app (desktop/AppWindowOptions.js):
   * its manifest's defaults (or, for a web app, the `app_options` its site publishes), then the
   * person's own choices.
   */
  async appWindowOptions(app, store = appWindowOptionsStore) {
    let defaults = app.windowOptions || {};
    if (app.launchMode === "web" && !Object.keys(defaults).length) defaults = this.webScopeCache?.get(webScopeKey(app))?.windowOptions || {};
    return effectiveWindowOptions(defaults, await store.chosen(app.id));
  }

  /**
   * The web apps and installed apps that start at login; started hidden when they start
   * minimized. Once per session (the desktop asks again when its connection comes back), and
   * never an app already running, shown or in the tray: that would hide or raise its window.
   */
  async autostartApps() {
    if (this._autostartDone) return [];
    this._autostartDone = true;
    const started = [];
    const windows = await this.appServer?.getService?.("DesktopWindowService")?.catch?.(() => null);
    const open = new Set((await windows?.listWindows?.().catch(() => []) || []).flatMap((w) => [w.appId, w.nativeAppId]).filter(Boolean));
    for (const app of (await this.getApps()).filter((a) => a.launchMode === "web" || a.launchMode === "external")) {
      if (open.has(app.id) || appTray.windowOf(app.id)) continue;
      try {
        if (app.launchMode === "web") await this.webAppScope(app);
        if (!(await this.appWindowOptions(app)).autostart) continue;
        await this.launchApp(app.id, { startupIntent: "autostart" });
        started.push(app.id);
      } catch (error) {
        this.log.warn(`Starting ${app.id} at login failed: ${error.message}`);
      }
    }
    return started;
  }

  /**
   * The person's own scope for an app (`<data home>/appmage/app-scopes.json`, `{ "<appId>": {
   * start_url, scope, scope_exclude, sign_in, open_external } }`): until a site publishes its
   * `app_scope`, or to correct it. Ignored when malformed (AppScope.checkScopeFields).
   */
  async appScopeOverride(app) {
    let home = null;
    try {
      home = this.findSessionUser?.()?.home;
    } catch {
      return null;
    }
    if (!home) return null;
    const file = path.join(dataHomeOf(home), "appmage", "app-scopes.json");
    let all;
    try {
      all = JSON.parse(await readFile(file, "utf8"));
    } catch {
      return null;
    }
    const fields = manifestScope(all?.[app.id]);
    if (!fields) return null;
    const errors = checkScopeFields({ ...fields, url: app.url });
    if (errors.length) {
      this.log?.warn?.(`Ignoring the app scope for ${app.id} in ${file}: ${errors.join(" ")}`);
      return null;
    }
    return fields;
  }

  /** What an ordinary launch does about workspaces (desktop/WorkspaceLaunch.js); unchanged on any doubt. */
  async planWorkspaceLaunch(app, options) {
    try {
      const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
      const isolate = windows?.isolateWorkspaces ? await windows.isolateWorkspaces() : false;
      if (!isolate) return { action: "default" };
      const compositor = await this.appServer.getService("AppMageCompositorService");
      const [views, state] = await Promise.all([compositor.listViews(), compositor.getState() || compositor.refresh()]);
      return workspaceLaunchPlan({ isolate, launchPolicy: app.launchPolicy, startupIntent: options.startupIntent,
        background: options.background === true, appId: app.id, windowInstanceId: `${app.launchPolicy}-${app.id}`, views, state,
        focusTimes: windows?.viewFocusTimes?.() });
    } catch (error) {
      this.log.warn(`Workspace launch check for ${app.id} failed: ${error.message}`);
      return { action: "default" };
    }
  }

  /**
   * For an app in a process of its own, which knows nothing of one already running: true when its window is open (it is
   * brought forward) or just starting. False: the caller starts it, and until its window shows a second launch is the same one.
   */
  async ownProcessRuns(app) {
    const starting = (this.startingWindows ??= new Set());
    if (starting.has(app.id)) return true;
    const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
    if (windows?.listCompositorWindows && await this.raiseOpenWindow(app, windows)) return true;
    if (starting.has(app.id)) return true; // launched meanwhile
    starting.add(app.id);
    void Promise.resolve().then(() => windows.waitForApplicationWindow([app.id])).catch(() => {}).finally(() => starting.delete(app.id));
    return false;
  }

  /** True once the app's open window is in front, false when it has none. A window that can't be raised is an error, not a success. */
  async raiseOpenWindow(app, windows) {
    const find = async () => (await windows.listCompositorWindows()).find((win) => win.appId === app.id || win.nativeAppId === app.id);
    const open = await find();
    if (!open) return false;
    let problem = "the compositor did not find it";
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      // The compositor's own number; `compositorId` is the window bridge's name for the window and means nothing to it.
      const answer = await compositor.call("appmage/focus-view", Number.isInteger(open.viewId) ? { id: open.viewId } : { appId: app.id });
      if (answer?.focused === true) return true;
      if (answer?.error) problem = answer.error;
    } catch (error) { problem = error.message; }
    const still = await find();
    if (!still) return false; // closed meanwhile
    try {
      await windows.performWindowAction({ id: String(still.compositorId || still.id), action: "activate", ...(still.nativeIncarnation ? { expectedIncarnation: still.nativeIncarnation } : {}) });
      return true;
    } catch (error) {
      this.log.error(`The open window of ${app.id} could not be brought forward`, { focus: problem, activate: error.message });
      const t = await serverText(this.appServer);
      throw Object.assign(new Error(t("{app} is open, but its window could not be brought forward. Close it from the dock, then open it again.", { app: t(app.name || app.id) })), { code: "WINDOW_NOT_RAISED" });
    }
  }

  /** Brings a single-window app's window to the current workspace, without switching. */
  async moveWindowHere(app, { viewId, x, y }) {
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      const result = await compositor.call("vswitch/send-view", { x, y, "view-id": viewId });
      if (result?.error) throw new Error(result.error);
      await compositor.refresh().catch(() => null);
    } catch (error) {
      this.log.warn(`Moving ${app.id}'s window to this workspace failed: ${error.message}`);
    }
  }

  async launchApp(id, options = {}) {
    options.filePath = options.filePath || options.path;
    const apps = await this.getApps();
    const app = appByName(apps, id);
    if (!app) {
      throw new Error(`Application not found: ${id}`);
    }
    id = app.id;
    // "settings://<page>" names a Settings page; Settings opens pages by `tab` (a fresh window from
    // the URL, an open one through app:open-tab). Callers that passed it as `url` only ever opened
    // Settings on its last page ("Open Wi-Fi settings").
    const settingsPage = id === "org.appmage.Settings" && !options.tab && /^settings:\/\/([a-z0-9-]+)\/?$/iu.exec(String(options.url || ""));
    if (settingsPage) options = { ...options, tab: settingsPage[1].toLowerCase(), url: null };
    // Settings' Help page is the app Help since 0.4: links and saved tasks that name the page open the app.
    if (id === "org.appmage.Settings" && options.tab === "help") return this.launchApp("org.appmage.Help", { ...options, tab: "org.appmage.Settings", elevated: false, elevationToken: null });
    const profile = options.browserProfileId;
    if (profile !== undefined) {
      if (id !== BROWSER_APP_ID || typeof profile !== "string" ||
          !/^(?:default|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(profile)) {
        throw Object.assign(new Error("Invalid browser profile"), { code: "INVALID_INPUT" });
      }
      // A caller-supplied window ID could otherwise present a window belonging to a different profile.
      options = { ...options, startupIntent: "new", windowInstanceId: null };
    }
    // A file opened through the OS joins the recently opened files (Start > Recommended).
    if (options.filePath) this.noteRecentFile(options.filePath, app);
    // The Assistant's voice is a part of the system overlay, not a window (mini-mode-and-one-
    // assistant-surface.md §2): the wake word, the avatar and every voice launch open the overlay.
    if (isAssistantVoiceLaunch(app.id, options)) {
      const intent = options.intent;
      return openAssistantVoice(this.appServer, { action: "open", view: intent.view === "orb" ? "orb" : "panel", source: intent.source || "wake-word", activationId: intent.activationId, modelId: intent.modelId, notice: intent.notice || null });
    }
    if (app.launchMode === "transient") {
      const windowService = await this.appServer.getService("DesktopWindowService");
      await windowService.openTransientSurface({
        component: app.launchSurface, lane: "modal", source: { coordinateSpace: "screen" },
        anchor: {}, placement: "center",
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true },
        props: {}
      });
      return { success: true, mode: "overlay" };
    }

    const elevation = options.elevated
      ? this.requireLaunchElevation(app, options.elevationToken)
      : null;

    // A web app opens its pinned https page in its own window. The shell gives a remote
    // page none of the desktop bridge and storage of its own (shell/src/web_app.rs).
    if (app.launchMode === "web") {
      const windowInstanceId = `web-${app.id}`;
      // Only the app stays in its window; its website, docs and other sites open in the browser.
      const { scope, url } = await this.webAppScope(app);
      // Tray icon, close/minimize to the tray, start at login (desktop/AppWindowOptions.js).
      const appOptions = await this.appWindowOptions(app);
      const hidden = options.startupIntent === "autostart" && appOptions.startMinimized;
      this.appServer?.io?.emit("desktop-launch-app", { id: app.id, component: "web-app", name: app.name, icon: app.icon, windowInstanceId,
        url, scope, webApp: true, trust: app.trust, width: app.width, height: app.height, iconPath: await this.frameIconPath(app), appOptions,
        ...(hidden ? { visible: false } : {}) });
      return { success: true, mode: "web", windowInstanceId, url, name: app.name, scope, appOptions };
    }

    // An installed app opens on its own origin with an app-scoped session; the desktop
    // asks the gateway for its token (OsDesktopRoot.openExternalApp).
    if (app.launchMode === "external") {
      const windowInstanceId = `app-${app.id}`;
      const appOptions = await this.appWindowOptions(app);
      const hidden = options.startupIntent === "autostart" && appOptions.startMinimized;
      // A listing picture (AppStoreService.captureAppWindows) opens a scene the app declares
      // (app.json screenshots, ?scene=<id> -> showScene) and/or a size of its own.
      const scene = typeof options.scene === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(options.scene) ? options.scene : null;
      const size = (n, max) => (Number.isInteger(n) && n >= 320 && n <= max ? n : null);
      const width = size(options.size?.width, 3840) || app.width;
      const height = size(options.size?.height, 2160) || app.height;
      this.appServer?.io?.emit("desktop-launch-app", { id: app.id, name: app.name, icon: app.icon, windowInstanceId,
        externalApp: true, width, height, iconPath: await this.frameIconPath(app), appOptions, ...(scene ? { scene } : {}),
        ...(hidden ? { visible: false } : {}),
        ...(app.scope ? { scope: normalizeScope(app.scope, "http://app.localhost/").scope } : {}) });
      return { success: true, mode: "external", windowInstanceId, name: app.name };
    }

    if (app.launchMode === "box-desktop") {
      if (options.filePath || elevation) throw new Error("A Box desktop cannot open files or run elevated");
      const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
      const receipt = await machines.boxManager.queue("desktop", { name: app.boxId });
      return { ...receipt, success: true, mode: "provider", id: app.id };
    }

    if (app.launchMode === "provider") {
      const appCenter = await this.appServer.getService("AppCenterService");
      return appCenter.launch(app.provider, app.id, { filePath: options.filePath });
    }

    if (app.launchMode === "native") {
      const command = await appCommand(this.appServer, app, app.rawCommand || app.command, options.filePath || options.url || null);
      const result = await this.processService.launchUserCommand(command, elevation ? { secretEnv: { APPMAGE_ELEVATION_TOKEN: options.elevationToken } } : {});
      if (!result.success) this.log.error(`Failed to start ${app.id}:`, result.error);
      this.launchedNativeApps.set(app.id, app);
      return { success: true, mode: "native", elevated: Boolean(elevation) };
    }

    if (app.launchMode === "component" && app.route) {
      // Shared and singleton apps get one stable native window id derived
      // from its own app id, instead of a fresh random one per launch — the
      // native shell's create_window is already idempotent on id (presents/
      // focuses an existing window rather than creating a duplicate), so this
      // is enough to make "launch an already-open shared app" behave like
      // clicking its dock icon again: focus, don't stack a second window.
      // launchPolicy sets the DEFAULT (singleton apps focus their one window
      // on a normal relaunch, to save memory) -- it was never meant to make
      // "New Window" physically impossible for singleton apps, just unlikely
      // to be needed. An explicit startupIntent:"new" (dock right-click >
      // New Window) always wins regardless of policy, for every app.
      //
      // App identity is the ONLY reuse key -- these are all single native
      // windows, not one-window-per-document. Files/Text Editor/Office/
      // Draw/Photos/Terminal each manage their OWN tabs inside that one
      // window (confirmed live: OsFileManagerApp/OsTerminalApp and the
      // shared OsAppShellBase all already have a `socket.on("app:open-tab")`
      // listener, and OsAppShellBase's loadFile() already dedups by path --
      // select the existing tab instead of duplicating it). The one piece
      // that was actually missing was the SERVER side of that: nothing ever
      // emitted "app:open-tab" at all, so relaunching with a specific
      // filePath/tab silently did nothing once the window already existed.
      // See the `app:open-tab` emit below for the fix; `app.contextKey`
      // names which launch option (filePath, tab, ...) identifies the
      // specific tab/pane to deliver into the reused window.
      // With the workspace-local dock on, a launch never takes the person to another workspace: a
      // multi-window app whose window is elsewhere opens a new one here, a single-window app's window moves here.
      let focusViewId = null;
      if (!options.windowInstanceId && !elevation && (app.launchPolicy === "singleton" || app.launchPolicy === "shared")) {
        const plan = await this.planWorkspaceLaunch(app, options);
        if (plan.action === "new") options = { ...options, startupIntent: "new" };
        else if (plan.action === "move") await this.moveWindowHere(app, plan);
        else if (plan.action === "focus") {
          // A multi-window app's window on this workspace (the one used last): that window, not the app's first one.
          options = { ...options, windowInstanceId: plan.windowInstanceId };
          focusViewId = plan.viewId;
        }
      }
      const contextValue = app.contextKey ? options[app.contextKey] : undefined;
      const reuseWindow = options.startupIntent !== "new"
        && (app.launchPolicy === "singleton" || app.launchPolicy === "shared");
      const windowInstanceId = options.windowInstanceId
        || (reuseWindow ? `${app.launchPolicy}-${app.id}` : `window-${crypto.randomUUID()}`);
      const startupIntent = ["default", "new", "restore", "warm"].includes(options.startupIntent) ? options.startupIntent : "default";
      const routeUrl = new URL(this.resolveAppRoute(app.route));
      routeUrl.searchParams.set("windowInstanceId", windowInstanceId);
      routeUrl.searchParams.set("startup", startupIntent);
      // A fresh window gets its context too (the app:open-tab event below reaches only a page
      // that is already listening), e.g. the Assistant opened on one conversation. What names a page
      // of the app goes in the address; what the app should open or do goes with a launch ticket.
      const target = {};
      if (options.tab) target.tab = String(options.tab);
      if (options.filePath) target.file = String(options.filePath);
      if (app.contextKey && app.contextKey !== "filePath" && app.id !== BROWSER_APP_ID && typeof contextValue === "string") target[app.contextKey] ??= contextValue;
      if (options.mail) target.mail = options.mail;
      if (options.chat) target.chat = options.chat;
      if (Object.entries(target).every(([name, value]) => addressMayCarry(name, value))) {
        for (const [name, value] of Object.entries(target)) routeUrl.searchParams.set(name, value);
      } else {
        this.launchTickets ??= new LaunchTickets();
        routeUrl.searchParams.set("launchTicket", this.launchTickets.issue({ appId: app.id, windowInstanceId, intent: target }));
      }
      // The Open With chooser is placed over the window it was opened from (the one in front now).
      if (app.id === "org.appmage.OpenWith") {
        const opener = await this.frontWindowExcept(app.id);
        if (Number.isInteger(opener?.viewId)) routeUrl.searchParams.set("openerView", String(opener.viewId));
        if (opener?.windowInstanceId) routeUrl.searchParams.set("openerWindow", String(opener.windowInstanceId).slice(0, 256));
      }
      // An item inside the app to open at (a notification's target: a mail, a conversation, an event).
      for (const key of ITEM_TARGET_KEYS) {
        if (typeof options[key] === "string" && options[key] && !routeUrl.searchParams.has(key)) routeUrl.searchParams.set(key, options[key]);
      }
      if (profile !== undefined) routeUrl.searchParams.set("browserProfileId", profile);
      if (app.id === "org.appmage.Browser" && options.url) {
        routeUrl.searchParams.set("initialUrl", options.url);
      }
      if (options.incognito || options.tab === "incognito") {
        routeUrl.searchParams.set("incognito", "true");
        routeUrl.searchParams.set("startup", "new");
      }
      if (options.intent) {
        if (options.intent.type) routeUrl.searchParams.set("intent", options.intent.type);
        if (options.intent.activationId) routeUrl.searchParams.set("activationId", options.intent.activationId);
        if (options.intent.source) routeUrl.searchParams.set("source", options.intent.source);
      }

      // The installer renders blank when loaded through OsWindowManager's
      // in-shell overlay window (confirmed live 2026-08-19: both the
      // desktop-icon and launcher paths reproduced it) -- its /install route
      // is a full standalone page (the same one the old --app-mode process
      // loaded directly), not a fragment meant for the shell's embedded
      // overlay webview. Every other component app (Settings, Files, ...)
      // works fine through this path; only the installer is forced onto the
      // always-native, process-isolated route below, same as an elevated
      // launch, until its page is made to work as an in-shell overlay too.
      const forceNative = app.id === "org.appmage.Installer";
      // A voice launch (wake word, avatar) of an app with a mini window opens at its
      // mini size, so the window never shows full size first and then shrinks.
      // The mode the window shows in, from the app's declared modes (launch.window.modes;
      // the older launch.mini is its mini mode). A voice launch asks for mini; any other, normal.
      const modes = ResidentWindows.modesOf(app);
      const requestedMode = typeof options.mode === "string" && modes[options.mode] ? options.mode
        : options.intent?.type === "voice" && modes.mini ? "mini" : "normal";
      const startsMini = requestedMode === "mini" && Boolean(modes.mini);
      const size = startsMini ? { width: modes.mini.width, height: modes.mini.height } : { width: app.width, height: app.height };
      const warm = startupIntent === "warm" && ResidentWindows.isResident(app);
      // Started for a command that needs no window on screen (an app command marked background:
      // the Assistant's "play some focus music"): the window is created hidden and never placed,
      // focused or raised; the person opens the app when they want it (2026-12-10).
      const background = options.background === true && !elevation && !forceNative && app.id !== BROWSER_APP_ID;
      if (ResidentWindows.isResident(app)) routeUrl.searchParams.set("resident", "1");
      if (warm) routeUrl.searchParams.set("warm", "1");
      routeUrl.searchParams.set("mode", requestedMode);
      // A resident app whose window is already warm and hidden is shown, not started:
      // the page applies the mode's size and layout while hidden, then maps itself.
      if (!warm && !background && !elevation && !forceNative && this.residentWindows().hiddenWindow(app.id, windowInstanceId)) {
        const shown = await this.showResident(app, { windowInstanceId, mode: requestedMode, size, startsMini, options });
        if (shown) return shown;
      }

      // Where the window goes, given to the compositor before it exists (remembered places,
      // restored layouts, a mini start's corner), so it never appears elsewhere first.
      if (!elevation && !forceNative) {
        const windows = await this.appServer.getService("DesktopWindowService").catch(() => null);
        // An ordinary launch (launcher, panel applet, hotkey, dock) means the normal
        // window: an open mini window goes back to normal, a closed one's mode is forgotten.
        if (!warm && !background && !startsMini && modes.mini) {
          await windows?.windowModes?.().forLaunch(windowInstanceId, { appId: app.id, width: app.width, height: app.height })
            .catch((error) => this.log.warn(`Normal-mode launch for ${app.id} failed: ${error.message}`));
        }
        if (!warm && !background) await windows?.prepareLaunchPlacement?.(app, { startsMini: Boolean(startsMini), reuse: reuseWindow });
      }

      if (!elevation && !forceNative) {
        this.log.info(`Launching ${app.id} via main desktop shell process...`);
        if (reuseWindow && !warm && !background) {
          // xdg-shell has no client-side "unminimize" request -- the GTK
          // shell process calling present()/show() on a minimized window's
          // toplevel cannot bring it back on its own; only the compositor
          // can clear minimized state. Ask Wayfire directly via its
          // focus_raise_view() (unminimizes, switches workspace, raises,
          // focuses) rather than relying on GTK present() alone.
          try {
            const compositor = await this.appServer.getService("AppMageCompositorService");
            await compositor.call("appmage/focus-view", focusViewId ? { id: focusViewId } : { appId: app.id });
          } catch (error) {
            this.log.warn(`Compositor focus-view failed for ${app.id}: ${error.message}`);
          }
        }
        // The Browser's windows open in the Browser's own process when
        // desktop-behavior browserProcess is "own"; otherwise in the desktop shell, as before.
        const ownProcess = app.id === BROWSER_APP_ID && !warm
          && await this.openInBrowserProcess({ windowInstanceId, url: routeUrl.toString(), title: app.name, ...size });
        if (this.appServer?.io) {
          // A background start of an app whose window is open already leaves that window as it is
          // (re-creating it hidden would hide it).
          const alreadyOpen = background && await this._windowOpen(app.id);
          if (!ownProcess && !alreadyOpen) this.appServer.io.emit("desktop-launch-app", {
            id: app.id,
            component: app.component,
            name: app.name,
            icon: app.icon,
            windowInstanceId,
            startupIntent,
            intent: options.intent || null,
            tab: options.tab,
            url: routeUrl.toString(),
            file: options.filePath,
            ...size,
            ...(startsMini ? { startMode: "mini" } : {}),
            ...(warm || background ? { visible: false } : {})
          });
          // Delivers the requested tab/pane into an already-running window's
          // component instance (each of Files/Text Editor/Office/Draw/
          // Photos/Terminal/Settings already listens for this and either
          // switches to a matching existing tab or opens a new one -- see
          // the comment on `contextValue` above). Safe to always emit
          // alongside desktop-launch-app rather than only on reuse: on a
          // genuinely fresh window the component's own startup already
          // handles its initial file/tab from the URL, and every listener
          // dedups by path/tab so a redundant delivery is a harmless no-op.
          if (contextValue !== undefined || options.tab || options.filePath || options.url || options.contactId || options.to || options.mail || options.chat || ITEM_TARGET_KEYS.some((key) => options[key])) {
            // The launch options, minus what is the caller's own (its identity and any elevation
            // token: this goes to every page), and the window it is for last -- a caller's empty
            // windowInstanceId used to overwrite it, so windows that match on it (Browser)
            // ignored the request.
            const { context: _context, elevationToken: _token, ...delivered } = options;
            this.appServer.io.emit("app:open-tab", {
              appId: app.id,
              ...delivered,
              ...(app.contextKey && contextValue !== undefined ? { [app.contextKey]: contextValue } : {}),
              windowInstanceId
            });
          }
        }
        return {
          success: true,
          // "process": the window is already open in the Browser's own process; a caller that
          // re-dispatches desktop-launch-app for "component" (dock, launcher) must not open a
          // second one in the desktop shell.
          mode: ownProcess ? "process" : "component",
          id: app.id,
          component: app.component,
          name: app.name,
          icon: app.icon,
          windowInstanceId,
          url: routeUrl.toString(),
          ...size,
          ...(startsMini ? { startMode: "mini" } : {}),
          ...(background ? { background: true } : {})
        };
      }

      // The Installer has one window, also when a new one is asked for: two could both start an installation.
      const single = !elevation && (reuseWindow || app.launchPolicy === "singleton");
      if (single && await this.ownProcessRuns(app)) return { success: true, mode: "native", elevated: false, reused: true, windowInstanceId };

      // Elevated windows remain process-isolated so their short-lived token is
      // never injected into the ordinary desktop shell. --client-decorated
      // tells GTK to draw no native titlebar at all: the page draws the same
      // OsAppShellBase title bar as an in-shell window, and its window
      // buttons, drag and resize reach this process's own GTK window through
      // the shared AppMageWindow bridge (supervisor.rs setup_window_bridge).
      // The installer draws it too since 2026-12-16 (it must look like
      // one of our apps while staying its own process); until then it hid its
      // bar and took a GTK header bar instead.
      const command = ["/usr/bin/shell", "--app-mode", "--client-decorated", "--app-id", app.id, "--window-instance", String(windowInstanceId), "--app-url", routeUrl.toString()];
      const result = await this.processService.launchUserCommand(command);
      if (!result.success) {
        if (single) this.startingWindows.delete(app.id);
        this.log.error(`Failed to run shell app window ${app.id}:`, result.error);
      }
      this.launchedNativeApps.set(app.id, { ...app, command: "/usr/bin/shell" });
      return { success: true, mode: "native", elevated: Boolean(elevation), windowInstanceId };
    }

    return {
      success: true,
      mode: app.launchMode,
      component: app.component,
      name: app.name,
      icon: app.icon,
      elevated: Boolean(elevation)
    };
  }

  /**
   * Where Browser windows run: "own" (appmage-browser.service, the default since
   * 0.3) or "shell" (the desktop shell; also the fallback when the own process
   * cannot be reached).
   */
  async browserProcessMode() {
    const config = await this.appServer?.getService?.("OSConfigurationService").catch(() => null);
    const behavior = (await config?.getSettings?.("desktop-behavior").catch(() => null)) || {};
    return behavior.browserProcess === "own" ? "own" : "shell";
  }

  /**
   * Opens (or brings forward) a Browser window in the Browser's own process: starts
   * appmage-browser.service when needed (Type=dbus: ready once it owns its name), then a
   * launcher forwards the window to it and exits (shell/src/browser_process.rs). False when the
   * setting says "shell" or the process could not be reached: the desktop shell opens it then.
   */
  async openInBrowserProcess({ windowInstanceId, url, title, width, height }) {
    if (await this.browserProcessMode() !== "own") return false;
    const run = (command) => Promise.resolve(this.processService?.runUserCommand?.(command, { timeout: 20_000 }))
      .catch((error) => ({ success: false, error: error?.message }));
    let result = await run(["systemctl", "--user", "start", "appmage-browser.service"]);
    if (result?.success) {
      result = await run(["/usr/bin/shell", "--browser-mode", "--window-instance", String(windowInstanceId), "--app-url", String(url), "--title", String(title || "Browser"),
        "--width", String(Math.round(Number(width) || 1200)), "--height", String(Math.round(Number(height) || 800))]);
    }
    if (!result?.success) {
      this.log.warn(`Browser process unavailable; opening ${windowInstanceId} in the desktop shell: ${result?.error || result?.stderr || "no process service"}`);
      return false;
    }
    this.log.info(`Opened Browser window ${windowInstanceId} in the Browser process.`);
    return true;
  }

  /** What a window was opened to do, once, for the ticket in its address (LaunchTickets.js). */
  redeemLaunchTicket({ ticket, windowInstanceId }) {
    const redeemed = this.launchTickets?.redeem({ ticket, windowInstanceId });
    if (!redeemed) throw Object.assign(new Error("This launch request is no longer available"), { code: "NOT_FOUND" });
    return redeemed;
  }

  requireLaunchElevation(app, elevationToken) {
    if (!app.allowElevatedLaunch) {
      throw new Error(`App does not allow elevated launch: ${app.id}`);
    }
    const elevation = this.elevationService.verifyElevationToken(elevationToken, {
      appId: app.id,
      scopes: app.elevatedScopes || ["app.launch.elevated"]
    });
    if (!elevation) {
      throw new Error("Valid app launch elevation is required.");
    }
    return elevation;
  }

  async listRunningApps() {
    const result = [];
    for (const [id, app] of this.launchedNativeApps.entries()) {
      const running = await this.isNativeAppRunning(app);
      if (running) {
        result.push({ id, running: true, mode: "native" });
      } else {
        this.launchedNativeApps.delete(id);
      }
    }
    return result;
  }

  isNativeAppRunning(app) {
    const executable = this.getExecutableName(app.command);
    if (!executable) return Promise.resolve(false);
    const sessionUser = this.findSessionUser();
    const found = (flag, pattern) => new Promise((resolve) => {
      execFile("pgrep", ["-u", sessionUser.name, flag, "--", pattern], { env: childEnvironment() }, (err) => resolve(!err));
    });
    return found("-x", executable).then((running) => running || found("-f", app.command));
  }

  getExecutableName(command) {
    if (!command) return "";
    const trimmed = command.trim();
    const match = trimmed.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    const executable = match?.[1] || match?.[2] || match?.[3] || "";
    return path.basename(executable);
  }

  findSessionUser() {
    if (this._cachedSessionUser) return this._cachedSessionUser;

    const contextUser = this.contextManager.get("osUser");
    if (contextUser?.username) {
      this._cachedSessionUser = { ...contextUser, name: contextUser.username };
      return this._cachedSessionUser;
    }

    // The session server runs as the session's own user, so its process identity IS the
    // session user. (This used to shell out to `getent passwd` via spawnSync, which the
    // async-I/O migration left un-imported: every call threw, was logged, and fell through.)
    const preferredUser = process.env.APPMAGE_DESKTOP_USER || "appmage";
    try {
      const info = os.userInfo();
      if (info?.username) {
        this._cachedSessionUser = { name: info.username, username: info.username, uid: String(info.uid), home: info.homedir };
        return this._cachedSessionUser;
      }
    } catch (err) {
      this.log.warn("Unable to resolve the session user from the process identity.", err);
    }
    const name = process.env.USER || preferredUser;
    this._cachedSessionUser = { name, username: name, uid: process.getuid?.().toString() || "1000", home: process.env.HOME || `/home/${preferredUser}` };
    return this._cachedSessionUser;
  }

  findWaylandDisplay(runtimeDir) {
    if (process.env.WAYLAND_DISPLAY) return process.env.WAYLAND_DISPLAY;
    try {
      const sockets = fs.readdirSync(runtimeDir).filter(name => /^wayland-\d+$/.test(name)); // sync-ok: one tmpfs readdir while building a launch environment
      if (sockets.length > 0) return sockets[0];
    } catch {
      // Fall through to the common compositor default.
    }
    return "wayland-0";
  }

  /** Run a program (it and its arguments, as a list) as the person, with their desktop's environment; {success, stdout, stderr, error}. */
  runUserCommand(argv, options) {
    return this.processService.runUserCommand(argv, options);
  }

  resolveAppRoute(route) {
    if (/^https?:\/\//.test(route)) return route;
    // Route app views through the gateway on port 7070 so that their WebSockets
    // connect to the gateway and get correctly relayed to the user's session.
    const port = process.env.APPMAGE_GATEWAY_PORT || "7070";
    return `http://localhost:${port}${route.startsWith("/") ? route : `/${route}`}`;
  }

  // Helper to ensure paths and tildes are expanded safely
  resolveFilePath(filePath) {
    if (!filePath || typeof filePath !== "string") return filePath;
    const user = this.identity?.getCurrentUser();
    const userHome = user?.home || process.env.HOME || `/home/${user?.username || process.env.USER || "appmage"}`;
    return path.resolve(filePath.replace(/^~(?=$|\/|\\)/, userHome));
  }

  // --- File Associations & Open Handling ---

  async resolveMimeType(filePath) {
    const fileManager = await this.appServer.getService("FileManagerService");
    const resolvedPath = this.resolveFilePath(filePath);
    const archiveInfo = await fileManager.findArchiveSegment(resolvedPath);

    // One shared table (client/core/FileTypes.js), the same the Files app labels types with.
    const extToMime = FILE_MIME_TABLE;

    if (archiveInfo && archiveInfo.virtualPath) {
      try {
        const files = await usingPlaces(async (places) => fileManager.getArchiveFiles({ path: archiveInfo.archivePath, at: (await places.file(archiveInfo.archivePath, { inside: resolvedPath })).at }));
        const normalizedVirtual = archiveInfo.virtualPath.replace(/\/$/, "");
        const exactMatch = files.find(f => f.name === normalizedVirtual || f.name === normalizedVirtual + "/");
        if (exactMatch && exactMatch.isDir) {
          return "inode/directory";
        }
        const hasChildren = files.some(f => f.name.startsWith(normalizedVirtual + "/"));
        if (hasChildren) {
          return "inode/directory";
        }
      } catch (err) {
        // Ignore and fallback to extension check
      }

      const ext = path.extname(archiveInfo.virtualPath).slice(1).toLowerCase();
      if (extToMime[ext]) {
        return extToMime[ext];
      }
      return "application/octet-stream";
    }

    try {
      const statVal = await stat(resolvedPath);
      if (statVal.isDirectory()) {
        return "inode/directory";
      }
    } catch {
      // If stat fails (e.g. non-existent file), fall back to extension lookup
    }

    const ext = path.extname(resolvedPath).slice(1).toLowerCase();
    if (extToMime[ext]) {
      return extToMime[ext];
    }
    // Fallback to running file --mime-type -b <path>
    return usingPlaces(async (places) => {
      const { args, stdio } = forChild(["--dereference", "--mime-type", "--brief", "--", (await places.file(resolvedPath)).at]);
      const child = spawn("file", args, { env: childEnvironment(), stdio: ["ignore", "pipe", "ignore", ...stdio] });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      const code = await new Promise((resolve) => { child.once("error", () => resolve(-1)); child.once("close", resolve); });
      return code === 0 && text.trim() ? text.trim() : "application/octet-stream";
    }).catch((error) => { if (String(error.code).startsWith("PLACE_")) throw error; return "application/octet-stream"; });
  }

  /** Adds a file to the recent files list without holding up the launch (folders are skipped there). */
  noteRecentFile(filePath, app) {
    Promise.resolve(this.appServer?.getService?.("RecentFilesService"))
      .then((recent) => recent?.record?.(this.resolveFilePath(filePath), { app: app?.name || app?.id }))
      .catch((err) => this.log.warn("Recent file not recorded", { error: err?.message }));
  }

  async openFile(filePath, options = {}) {
    const fileManager = await this.appServer.getService("FileManagerService");
    const resolvedPath = this.resolveFilePath(filePath);
    const archiveInfo = await fileManager.findArchiveSegment(resolvedPath);
    let targetPath = resolvedPath;

    if (archiveInfo && archiveInfo.virtualPath) {
      if (!(await fileExistsSafe(archiveInfo.archivePath))) {
        throw new Error(`Archive not found: ${archiveInfo.archivePath}`);
      }
      targetPath = await usingPlaces(async (places) => {
        const { at } = await places.file(archiveInfo.archivePath, { inside: resolvedPath });
        return fileManager.extractVirtualFile({ path: archiveInfo.archivePath, at }, archiveInfo.virtualPath);
      });
      alsoApproved(targetPath);
    } else {
      if (!(await fileExistsSafe(resolvedPath))) {
        throw new Error(`File not found: ${resolvedPath}`);
      }
      targetPath = resolvedPath;
    }

    const mimeType = await this.resolveMimeType(targetPath);
    this.log.info(`DesktopAppRegistryService: Opening file ${targetPath} with MIME ${mimeType}`);

    // 1-2. The person's saved choice for the type (or a parent type), else the best app that opens it
    // (its own type or a parent: text/x-log opens in the Text Editor through text/plain).
    const handlers = await this.fileHandlers(mimeType);
    let appId = handlers.defaultAppId;

    // 3. Fall back to system defaults via xdg-mime query
    if (!appId) {
      try {
        appId = await this.queryXdgMimeDefault(mimeType);
        // An old choice for an app that says itself that it doesn't open this type: as if there was none.
        if (handlers.otherApps.some((app) => app.id === appId)) appId = null;
      } catch (err) {
        // ignore
      }
    }

    // 4. Launch the application
    if (appId) {
      try {
        return await this.launchApp(appId, { ...options, filePath: targetPath });
      } catch (err) {
        this.log.error(`Failed to launch default app ${appId} for ${targetPath}: ${err.message}. Falling back to Open With.`);
      }
    }

    // 5. Fallback: Open With application
    try {
      this.log.info(`No default app or launch failed. Launching Open With for ${targetPath}`);
      const chooser = await this.launchApp("org.appmage.OpenWith", { ...options, filePath: targetPath });
      return !appId && handlers.suggestedApp ? { ...chooser, ...noAppAnswer(handlers.suggestedApp) } : chooser;
    } catch (err) {
      this.log.error(`Failed to launch Open With for ${targetPath}: ${err.message}. Falling back to xdg-open.`);
    }

    // 6. Ultimate fallback: xdg-open
    const result = await this.processService.launchUserCommand(["xdg-open", targetPath]);
    return { success: result.success, mode: "fallback", error: result.error };
  }

  async openUrl(url, options = {}) {
    if (!url || typeof url !== "string") throw new Error("A valid URL is required");

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`Invalid URL format: ${url}`);
    }

    // A web address opens in the Browser, which never shows the system's own pages (shell/src/
    // tab_policy.rs); script and inline documents are not addresses of anything to open.
    if (!opensOutsideTheSystem(parsedUrl)) throw Object.assign(new Error("This address cannot be opened"), { code: "INVALID_INPUT" });

    const scheme = parsedUrl.protocol.replace(/:$/, "").toLowerCase();
    const mimeType = `x-scheme-handler/${scheme}`;
    // The scheme only: a mail link carries addresses and text.
    this.log.info(`Opening a ${scheme} address`);
    if (!["http", "https", "file"].includes(scheme)) return this.openAppLink(parsedUrl.href, scheme, options);

    // 1. Check user configured default associations (desktop.associations)
    let appId = null;
    try {
      const config = await this.configuration.getSettings("desktop.associations");
      if (config && (config[mimeType] || config["x-scheme-handler/https"] || config["x-scheme-handler/http"])) {
        appId = config[mimeType] || config["x-scheme-handler/https"] || config["x-scheme-handler/http"];
      }
    } catch (err) {
      // ignore
    }

    // 2. Default to org.appmage.Browser if no custom association exists
    if (!appId) {
      const apps = await this.getApps();
      const browserApp = apps.find(a => a.id === "org.appmage.Browser");
      if (browserApp) {
        appId = browserApp.id;
      }
    }

    // 3. Fall back to system xdg-mime query for default browser
    if (!appId) {
      try {
        appId = await this.queryXdgMimeDefault(mimeType);
      } catch {
        try {
          appId = await this.queryXdgMimeDefault("x-scheme-handler/https");
        } catch {}
      }
    }

    // 4. Launch the application with URL context
    if (appId) {
      try {
        return await this.launchApp(appId, { ...options, url, startupIntent: options.startupIntent || "new" });
      } catch (err) {
        this.log.error(`Failed to launch ${appId} for an address (${scheme}): ${err.message}`);
      }
    }

    // 5. Standards Fallback 1: D-Bus org.freedesktop.portal.OpenURI (XDG Desktop Portal)
    try {
      const dbusCmd = ["busctl", "--user", "call", "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.OpenURI", "OpenURI", "ssa{sv}", "", url, "0"];
      const dbusRes = await this.processService.launchUserCommand(dbusCmd);
      if (dbusRes.success) {
        return { success: true, mode: "portal-openuri" };
      }
    } catch {}

    // 6. Standards Fallback 2: gio open / xdg-open
    try {
      const gioRes = await this.processService.launchUserCommand(["gio", "open", url]);
      if (gioRes.success) {
        return { success: true, mode: "gio-open" };
      }
    } catch {}

    const xdgRes = await this.processService.launchUserCommand(["xdg-open", url]);
    return { success: xdgRes.success, mode: "xdg-open", error: xdgRes.error };
  }

  /**
   * A link that is not a web page (mailto:, tel:, another app's own scheme) opens in the app for that
   * scheme: the person's saved choice, else the app that declares it. Never in the Browser, which can
   * only show an error for it (CON-6, BRW-3). A link never sends or dials: it fills in what the
   * person then sends or dials (client/core/LinkTargets.js).
   */
  async openAppLink(url, scheme, options = {}) {
    let delivered = { url };
    if (scheme === "mailto") {
      const mail = mailFromLink(url);
      delivered = { url: linkFromMail(mail), mail: { ...mail, linkId: crypto.randomUUID() } };
    } else if (["tel", "sip", "sips"].includes(scheme)) {
      const target = dialTargetFromLink(url);
      if (!target) throw Object.assign(new Error("This link has no phone number that can be called"), { code: "INVALID_INPUT" });
      delivered = { url: target.startsWith("sip:") ? target : `tel:${target}` };
    }
    const mimeType = `x-scheme-handler/${scheme}`;
    const appId = (await this.fileHandlers(mimeType)).defaultAppId || await this.queryXdgMimeDefault(mimeType).catch(() => null);
    if (!appId) throw Object.assign(new Error("No app on this computer opens this kind of link"), { code: "NO_LINK_HANDLER" });
    if (appId === "org.appmage.Chat") {
      const chat = scheme === "whatsapp" ? chatFromLink(url) : null;
      if (!chat) throw Object.assign(new Error("Chat can't open this kind of link"), { code: "INVALID_INPUT" });
      delivered = { chat: { ...chat, linkId: crypto.randomUUID() } };
    }
    return this.launchApp(appId, { ...options, ...delivered });
  }

  queryXdgMimeDefault(mimeType) {
    return new Promise((resolve, reject) => {
      execFile("xdg-mime", ["query", "default", mimeType], { env: childEnvironment() }, (err, stdout) => {
        if (err) return reject(err);
        const app = stdout.trim();
        if (!app) return reject(new Error("No app registered"));
        // Strip extension (.desktop)
        resolve(app.replace(/\.desktop$/, ""));
      });
    });
  }

  /** `exceptAppId`: the app that asks for others, because it can't show this file or would damage it. */
  async getAssociationsForFile(filePath, { exceptAppId = null } = {}) {
    const fileManager = await this.appServer.getService("FileManagerService");
    const resolvedPath = this.resolveFilePath(filePath);
    const archiveInfo = await fileManager.findArchiveSegment(resolvedPath);

    if (archiveInfo) {
      if (!(await fileExistsSafe(archiveInfo.archivePath))) {
        throw new Error(`Archive not found: ${archiveInfo.archivePath}`);
      }
    } else {
      if (!(await fileExistsSafe(resolvedPath))) {
        throw new Error(`File not found: ${resolvedPath}`);
      }
    }

    const mimeType = await this.resolveMimeType(resolvedPath);
    const handlers = await this.fileHandlers(mimeType);
    const brief = (a) => ({ id: a.id, name: a.name, icon: a.icon });
    return {
      mimeType,
      apps: handlers.apps.map(brief),
      // Apps that take a file but don't declare this type: the chooser's "Other apps", never App Center or Settings.
      otherApps: handlers.otherApps.map(brief),
      defaultAppId: handlers.defaultAppId,
      defaultSource: handlers.defaultSource,
      savedFor: handlers.savedFor,
      // An app in App Center for this type, while no app here (other than the one that asks) opens it; else null.
      suggestedApp: exceptAppId ? suggestedAppFor(mimeType, handlers.apps.filter((app) => app.id !== exceptAppId)) : handlers.suggestedApp
    };
  }

  /** The window in front other than `exceptAppId`'s own (the active one, else the next open one); null when none. */
  async frontWindowExcept(exceptAppId) {
    const windows = await this.appServer?.getService?.("DesktopWindowService").catch(() => null);
    const open = ((await windows?.listWindows?.().catch(() => [])) || []).filter((w) => w?.appId && w.appId !== exceptAppId && !w.minimized);
    return open.find((w) => w.active) || open[0] || null;
  }

  /** Saved defaults (Settings > Default apps, "Always use"): { mimeType: appId }. */
  async savedAssociations() {
    try {
      const config = await this.configuration.getSettings("desktop.associations");
      return config && typeof config === "object" && !Array.isArray(config) ? config : {};
    } catch {
      return {};
    }
  }

  /**
   * The one answer to "which apps open this type, and which one by default" (desktop/MimeHandlers.js):
   * openFile, the Open With chooser and "Always use" all ask here.
   */
  async fileHandlers(mimeType) {
    const [apps, db, saved] = await Promise.all([this.getApps(), loadSystemMimeDb(), this.savedAssociations()]);
    const builtinIds = new Set(BUILTIN_APPS.map((ba) => ba.id));
    const ownerOf = (type) => BUILTIN_APPS.find((ba) => ba.mimeTypes?.includes(type))?.id || null;
    const ranked = rankHandlers(apps, mimeType, { db, builtinIds, ownerOf });
    const chosen = pickDefault(ranked, mimeType, saved, { db });
    // A saved choice naming an app that cannot open the type is ignored, never reported as the default.
    const defaultSource = chosen.source === "app" && builtinIds.has(chosen.appId) ? "builtin" : chosen.source;
    const { appId: defaultAppId, savedFor } = chosen;
    const handlerIds = new Set(ranked.map((a) => a.id));
    const otherApps = apps.filter((a) => !handlerIds.has(a.id) && a.id !== "org.appmage.OpenWith" && opensFiles(a));
    return { mimeType, apps: ranked, otherApps, defaultAppId, defaultSource, savedFor, suggestedApp: suggestedAppFor(mimeType, ranked), db };
  }

  async setFileAssociation(mimeType, appId) {
    const apps = await this.getApps();
    const app = apps.find(candidate => candidate.id === appId);
    if (!app) {
      throw Object.assign(new Error(`Registered application not found: ${appId}`), { code: "APP_NOT_FOUND" });
    }
    // The app may open the type itself or one of its parents (Text Editor for text/x-log through text/plain).
    const handlers = await this.fileHandlers(mimeType);
    if (!handlers.apps.some((candidate) => candidate.id === appId)) {
      throw Object.assign(new Error(`Application ${appId} does not declare support for ${mimeType}`), { code: "MIME_NOT_SUPPORTED" });
    }

    const config = { ...(await this.savedAssociations()) };
    config[mimeType] = appId;
    await this.configuration.saveSettings("desktop.associations", config);
    const persisted = (await this.configuration.getSettings("desktop.associations")) || {};
    if (persisted[mimeType] !== appId) {
      throw Object.assign(new Error("Default application association verification failed"), { code: "ASSOCIATION_VERIFY_FAILED" });
    }
    return { success: true, mimeType, defaultAppId: appId, verified: true };
  }

  async scanPathBinaries() {
    const paths = (process.env.PATH || "").split(":");
    const binaries = new Set();
    for (const p of paths) {
      try {
        const stat = await fs.promises.stat(p).catch(() => null);
        if (stat && stat.isDirectory()) {
          const files = await fs.promises.readdir(p).catch(() => []);
          for (const f of files) {
            try {
              const full = path.join(p, f);
              const fStat = await fs.promises.stat(full).catch(() => null);
              if (fStat && fStat.isFile() && (fStat.mode & 0o111)) {
                binaries.add(f);
              }
            } catch {}
          }
        }
      } catch {}
    }
    this.cachedPathBinaries = Array.from(binaries);
  }

  async autocompletePath(query) {
    if (!query) return [];
    
    if (query.startsWith("/") || query.startsWith("~") || query.startsWith("./") || query.startsWith("../")) {
      let resolvedDir = "";
      let searchPart = "";
      if (query.startsWith("~")) {
        const home = this.identity?.getCurrentUser()?.home || os.homedir();
        const subPath = query.slice(1);
        const lastSlash = subPath.lastIndexOf("/");
        if (lastSlash === -1) {
          resolvedDir = home;
          searchPart = subPath;
        } else {
          resolvedDir = path.join(home, subPath.slice(0, lastSlash));
          searchPart = subPath.slice(lastSlash + 1);
        }
      } else {
        const lastSlash = query.lastIndexOf("/");
        if (lastSlash === -1) {
          resolvedDir = process.cwd();
          searchPart = query;
        } else {
          resolvedDir = query.slice(0, lastSlash) || "/";
          searchPart = query.slice(lastSlash + 1);
        }
      }
      
      const results = [];
      try {
        const dirStat = await fs.promises.stat(resolvedDir).catch(() => null);
        if (dirStat && dirStat.isDirectory()) {
          const files = await fs.promises.readdir(resolvedDir).catch(() => []);
          const matchingFiles = files.filter(file => file.toLowerCase().startsWith(searchPart.toLowerCase()));
          
          for (const file of matchingFiles.slice(0, 30)) {
            const fullPath = path.join(resolvedDir, file);
            let isDir = false;
            let isExe = false;
            try {
              const stat = await fs.promises.stat(fullPath).catch(() => null);
              if (stat) {
                isDir = stat.isDirectory();
                isExe = !isDir && Boolean(stat.mode & 0o111);
              }
            } catch {}
            
            let displayPath = fullPath;
            const home = this.identity?.getCurrentUser()?.home || os.homedir();
            if (displayPath.startsWith(home)) {
              displayPath = "~" + displayPath.slice(home.length);
            }
            
            results.push({
              type: "path",
              label: displayPath + (isDir ? "/" : ""),
              path: fullPath,
              isDir,
              isExe
            });
            if (results.length >= 15) break;
          }
        }
      } catch (err) {
        // ignore
      }
      return results.slice(0, 15);
    } else {
      const lowerQuery = query.toLowerCase().trim();
      const results = [];
      if (lowerQuery && this.cachedPathBinaries) {
        const matched = this.cachedPathBinaries.filter(b => b.toLowerCase().startsWith(lowerQuery));
        for (const b of matched.slice(0, 15)) {
          results.push({
            type: "binary",
            label: b,
            path: b,
            isDir: false
          });
        }
      }
      return results;
    }
  }
}
