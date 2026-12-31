import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { APPLICATION_PACKAGES } from "../../client/core/application-packages.generated.js";
import { installPackageAssetHandlers } from "../helpers/app-package-assets.js";
import { extensionFrameHandler, FRAME_PATH } from "../desktop/UserExtensions.js";
import { repairStartupEntries } from "../desktop/StartupEntries.js";
import { retireLegacyApplets } from "../desktop/LegacyApplets.js";
import { tellGuestAccess } from "../desktop/GuestAccessNotice.js";
import { isComputerAdministrator } from "../helpers/machine-account-admin.js";
import { ensureUserDirectories, readUserDirectories } from "../helpers/user-dirs.js";
import { bundledWallpaperFile, DEFAULT_WALLPAPER_URL, fileExists, sendPicture } from "../helpers/default-wallpaper.js";
import { environmentMedia } from "../helpers/availability.js";
import { LOGIN_SCREEN_DIR } from "../helpers/login-screen.js";
import { scanLeftoversCleared } from "../helpers/scan-desk.js";
import { SIGN_IN_PHOTO_ROUTE, signInPhotoHandler } from "../helpers/sign-in-photo.js";
import { themeAssetHandler } from "../helpers/theme-thumbnails.js";

// Boot-timing instrumentation, common API: the same
// journald-backed helper the bash boot-path scripts call
// (appmage-boot-mark) -- one shared mechanism/permission story across
// every language this OS's boot path is written in, not a JS-specific
// reimplementation of the same file-write logic.
function bootMark(name) {
  execFile("/usr/lib/appmage/appmage-boot-mark", [name], () => {});
}

// What waits for the desktop to be drawn goes on after this long without it.
const DESKTOP_PAINT_DEADLINE_MS = 20_000;

export default class OSDesktopInitService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.shellModes = config.shellModes || ["login", "lock", "desktop", "terminal"];
    this.defaultMode = config.defaultMode || "desktop";
    this._desktopPainted = Promise.withResolvers();
    this.isLive = config.isLive || (async () => (await environmentMedia()) === "live");
  }

  // Resolves at the desktop page's first painted frame: true, or false when it wasn't drawn in time.
  async desktopPainted({ deadlineMs = DESKTOP_PAINT_DEADLINE_MS } = {}) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, deadlineMs, false); });
    try {
      return await Promise.race([this._desktopPainted.promise, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Direct request/response accessor for ThemeRpc.getReadySurfaces() -- see
  // that method for why this replaced the push-only replay-on-connect below
  // as the primary mechanism client-side gates rely on.
  getReadySurfaces() {
    return this._surfacesReady ?? new Set();
  }

  // The services nobody waits for start once the panel is drawn. In a live session, without a graphics card or from a
  // stick, they took processor time from a desktop that wasn't drawn yet (measured 2026-12-25), so there they wait for
  // both. On an installed system ten sign-ins with each order showed no difference (measured 2026-12-26).
  // SessionServer starts them after a while anyway, for a session without these pages.
  async startLaterServices() {
    if (this._deferredKicked || !this._surfacesReady.has("panel")) return;
    if (!this._surfacesReady.has("desktop") && await this.isLive().catch(() => false)) return;
    if (this._deferredKicked) return;
    this._deferredKicked = true;
    this.appServer.startDeferredServices?.();
  }

  // On a live boot the installer opens by itself on its Try or Install first screen,
  // once per live boot: Try closes it to the desktop, whose Installer icon opens it again.
  // InstallerService.claimTryOrInstall() decides (it asks isOffered, the availability resolver's
  // feature:installer, plus a once-per-boot marker in the live home). desktop-launch-app is a
  // fire-and-forget socket emit, so this runs once the shell's own client has connected
  // (confirmed live 2026-08-19: emitting earlier dropped it). Gated on the home alone: the
  // live account has a system-range uid; the greeter (HOME="/") is excluded.
  async openInstallerOnLiveBoot({ registry, home: runtimeHome }) {
    // Its window takes several seconds of processor time, so it starts after the desktop is drawn.
    // Before the claim, which counts once per boot: a restart in between must not lose it.
    await this.desktopPainted();
    let claim = { show: false };
    try {
      const installer = await this.appServer.getService("org.appmage.Installer::InstallerService");
      claim = await installer.claimTryOrInstall({ home: runtimeHome });
    } catch (error) {
      this.log.warn("Installer availability failed; not opening it", { code: error?.code || "INSTALLER_UNAVAILABLE" });
    }
    if (claim?.show) {
      bootMark("installer-auto-launch");
      registry.launchApp("org.appmage.Installer", { tab: "first-run" }).catch(err => {
        this.log.warn("OSDesktopInitService: failed to auto-launch installer:", err);
      });
    }
  }

  async initialize() {
    this.log.info("OSDesktopInitService: Initializing AppMageOS Desktop layout, assets, and sockets.");

    const ptySessionService = await this.appServer.getService("PtySessionService");
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    // The greeter runtime intentionally has no HOME and must never provision
    // desktop directories. os.userInfo() resolves the account database rather
    // than falling back to "/" when HOME is absent.
    const runtimeUid = typeof process.getuid === "function" ? process.getuid() : -1;
    const runtimeHome = os.userInfo().homedir;
    // uid range: the home of the live session is gone at its end; no folders are set up in it
    if (runtimeUid >= 1000 && runtimeHome && runtimeHome !== "/") {
      // User folders U3/U4 (user-home-persistence.md): create the standard folders, repair entries of
      // ~/.config/user-dirs.dirs that point at home itself, keep customised ones, never move or delete files.
      try {
        await ensureUserDirectories(runtimeHome, { log: this.log });
        await readUserDirectories(runtimeHome);
      } catch (error) {
        this.log.warn("OSDesktopInitService: standard user folders could not be checked", { message: error?.message, code: error?.code });
      }

      // Scanned pages can be private papers: nobody can reach those of an ended session any more.
      const pictures = await readUserDirectories(runtimeHome).then(folders => folders.pictures, () => null);
      await scanLeftoversCleared({ folder: pictures && path.join(pictures, "Scans"), log: this.log });

      // Start-at-login entries of 0.3.0 and before held the environment they were written in.
      try {
        const { rewritten, failed } = await repairStartupEntries(path.join(runtimeHome, ".config", "autostart"));
        if (rewritten.length) this.log.info("Startup entries made plain", { files: rewritten });
        if (failed.length) this.log.warn("Startup entries could not be checked", { failed });
      } catch (error) {
        this.log.warn("The startup entries could not be read", { code: error?.code });
      }

      // appmage-userctl (run at account-creation time, or by
      // appmage-firstboot's provision-storage step) already tries to
      // point rootless Podman's storage at a plain, non-idmapped directory
      // (/var/lib/appmage/containers/<username>) instead of the default
      // ~/.local/share/containers/storage inside the systemd-homed-managed
      // home -- Podman's own nested UID/GID namespace remapping does not
      // compose with homed's idmapped home mount, and unpacking any image
      // layer fails with EOVERFLOW otherwise. But at account-creation time
      // the home directory is often not yet activated/mounted
      // (`homectl create` leaves new accounts in "inactive" state until
      // first login), so appmage-userctl's `[[ -d "$home_dir" ]]` guard
      // silently skips writing this file. The storage directory itself is
      // still created and chowned unconditionally by appmage-userctl, so by
      // the time this session is running (home is guaranteed active) it's
      // safe to just write the config here too, idempotently, with no
      // privilege escalation needed -- it's entirely inside the user's own
      // home.
      const containersConfigDir = path.join(runtimeHome, ".config", "containers");
      const storageConfPath = path.join(containersConfigDir, "storage.conf");
      if (!(await fs.promises.access(storageConfPath).then(() => true, () => false))) {
        try {
          const username = os.userInfo().username;
          await fs.promises.mkdir(containersConfigDir, { recursive: true });
          await fs.promises.writeFile(
            storageConfPath,
            `[storage]\ndriver = "overlay"\ngraphroot = "/var/lib/appmage/containers/${username}"\n`
          );
        } catch (e) {
          this.log.warn("OSDesktopInitService: failed to write rootless Podman storage.conf:", e);
        }
      }
    }

    // Register PTY socket events on WebSocket connection
    this.appServer.io.on("connection", async socket => {
      ptySessionService.registerSocket(socket);

      // Replay already-ready surfaces to this new connection. Without this,
      // a surface that connects/hydrates AFTER another one has already
      // broadcast its own "shell-surface-ready" (the common case: desktop
      // typically first-paints before panel does) would register its
      // listener too late to ever see that event, and any client-side gate
      // waiting on it (e.g. panel's own reveal-mask, index.html) would
      // always fall through to its timeout instead of the fast path.
      for (const surface of this._surfacesReady ?? []) {
        socket.emit("shell-surface-ready", { surface });
      }

      // Boot-timing instrumentation: first socket connection is
      // the earliest reliable proxy for "the desktop shell's own WebKit
      // client actually connected", i.e. close to real first-paint --
      // written once per process lifetime, not per connection/reconnect.
      // Gated on runtimeHome, not just "any connection": this service also backs the
      // greeter's own login-mode shell instance (shellModes includes
      // "login"), which is a SEPARATE process/account (greeter, HOME="/")
      // from any real desktop session -- confirmed live 2026-08-19 this
      // marker was being written by the greeter's own connection first,
      // polluting the real desktop-session timing with a stale/wrong
      // value from an entirely different account.
      if (runtimeHome && runtimeHome !== "/" && !this._bootTimingMarked) {
        this._bootTimingMarked = true;
        bootMark("desktop-shell-connected");
      }

      // Client-side boot phase marks (from index.html / ApplicationClient
      // bootMark). Logged so a slow desktop/panel hydration can be traced
      // per-surface with server timestamps.
      socket.on("boot:mark", (data = {}) => {
        try {
          this.log.info(`boot-timing (client): ${data.surface || "shell"} ${data.name} +${data.ms ?? "?"}ms`);
          // Let the primary desktop hold its loader until sibling shell
          // surfaces (panel, dock) have actually painted -- no pop-in / shift.
          if (data.name === "first-paint" && data.surface) {
            this._surfacesReady = this._surfacesReady || new Set();
            this._surfacesReady.add(data.surface);
            this.appServer.io?.emit?.("shell-surface-ready", { surface: data.surface });
            // The sign-in sound, once per login, when the desktop has painted (feedback
            // sounds; off by default). Not for the greeter's own shell (HOME="/").
            // The desktop page's first painted frame, once per session: the boot
            // splash handoff (appmage-plymouth-handoff.service) quits Plymouth on
            // this marker. Not for the greeter (HOME="/"; it reports its own).
            if (data.surface === "desktop" && runtimeHome && runtimeHome !== "/" && !this._desktopFirstPaintMarked) {
              this._desktopFirstPaintMarked = true;
              bootMark("desktop-first-paint");
              this._desktopPainted.resolve(true);
            }
            if (data.surface === "desktop" && runtimeHome && runtimeHome !== "/" && !this._loginSoundTried) {
              this._loginSoundTried = true;
              Promise.resolve(this.appServer.getService("AudioEngineService"))
                .then((audio) => audio?.playEventOncePerLogin?.("desktop-login"))
                .catch((error) => this.log.debug("Login sound not played", { error: error?.message }));
            }
            // Questions of root's services (is this file to be quarantined, may this go on) reach the desktop through
            // this one, so it doesn't wait for its turn among the deferred services below.
            if (data.surface === "panel" && !this._questionsWatched) {
              this._questionsWatched = true;
              Promise.resolve(this.appServer.getService("RootInteractionService"))
                .catch((error) => this.log.warn("Questions of the system can't be shown yet", { error: error?.message }));
            }
            this.startLaterServices();
          }
        } catch { /* ignore */ }
      });

      // Not awaited: the page's own requests on this connection wait until this handler is done.
      if (runtimeHome && runtimeHome !== "/" && !this.installerAutoLaunched) {
        this.installerAutoLaunched = true;
        this.openInstallerOnLiveBoot({ registry, home: runtimeHome });
      }
    });

    // Register custom static handlers on the file server
    const fileServer = this.appServer.getFileServer();
    installPackageAssetHandlers(fileServer, {
      appsRoot: path.resolve(this.appServer.getAppCodeRoot(), "../.."),
      catalog: APPLICATION_PACKAGES,
      clientIndex: path.join(this.appServer.getAppCodeRoot(), "client/index.html"),
      development: this.appServer.isDevelopment?.() === true,
      log: this.log
    });

    // 1. Terminal assets
    const terminalAssets = new Map([
      ["/terminal-assets/xterm.mjs", "node_modules/@xterm/xterm/lib/xterm.mjs"],
      ["/terminal-assets/xterm.css", "node_modules/@xterm/xterm/css/xterm.css"],
      ["/terminal-assets/addon-fit.mjs", "node_modules/@xterm/addon-fit/lib/addon-fit.mjs"],
      ["/terminal-assets/addon-search.mjs", "node_modules/@xterm/addon-search/lib/addon-search.mjs"],
      ["/terminal-assets/addon-unicode11.mjs", "node_modules/@xterm/addon-unicode11/lib/addon-unicode11.mjs"],
      ["/terminal-assets/addon-webgl.mjs", "node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs"]
    ]);
    for (const [route, relativePath] of terminalAssets) {
      fileServer.registerHandler(route, { access: "session", bytes: "system" }, async (req, res) => {
        const appRoot = path.dirname(this.appServer.getAppCodeRoot());
        const assetPath = path.join(appRoot, relativePath);
        if (!(await fileExists(assetPath))) return res.status(404).send("Terminal asset unavailable");
        res.set("Cache-Control", this.appServer.isDevelopment?.() ? "no-store" : "public, max-age=31536000, immutable");
        return res.sendFile(assetPath);
      });
    }

    // The frame of a widget or applet the person installed.
    fileServer.registerHandler(FRAME_PATH, { access: "session", bytes: "user" }, extensionFrameHandler({
      // This process is the person's; a request over HTTP carries no socket session to ask.
      home: async () => (await this.appServer.getService("OSIdentityService")).getDaemonUser().home,
      packages: async () => (await this.appServer.getService("CreationService")).packages(),
      log: this.log,
    }));

    // 1b. Brand logo -- so the HTML boot splash in index.html can show the
    // same AppMageOS logo the native login/desktop loaders use (they load it
    // via file:///; an http:// page can't).
    fileServer.registerHandler("/brand/logo.png", { access: "login", bytes: "system" }, async (req, res) => {
      const logoPath = "/usr/share/appmage/logo.png";
      if (!(await fileExists(logoPath))) return res.status(404).send("logo unavailable");
      res.set("Cache-Control", "public, max-age=86400");
      res.set("Content-Type", "image/png");
      return res.sendFile(logoPath);
    });

    // 2. Wallpaper & components headers
    fileServer.registerHandler("/components", { access: "login", bytes: "system" }, (req, res, next) => {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.set("Pragma", "no-cache");
      res.set("Expires", "0");
      next();
    });

    // No route serves panel applets. The legacy `custom/` applets (files from the home
    // folder run inside the panel page) are retired; see desktop/LegacyApplets.js.

    const resolveWallpaperFile = async (req, res, selectUserHome = false) => {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      let userHome = os.homedir();
      if (selectUserHome) {
        try {
          const identity = await this.appServer.getService("OSIdentityService");
          const users = identity.readPasswdUsers().filter(u => identity.isRegularLoginUser(u));
          for (const u of users) {
            const testPath = path.join(u.home, ".config", "desktop-config", "current-desktop-wallpaper.jpg");
            if (await fileExists(testPath)) {
              userHome = u.home;
              break;
            }
          }
        } catch (e) {
          this.log.warn("Failed to get current user for desktop wallpaper path:", e);
        }
      }

      const cachedPath = path.join(userHome, ".config", "desktop-config", "current-desktop-wallpaper.jpg");
      if (await fileExists(cachedPath)) return sendPicture(res, cachedPath);

      const bundled = await bundledWallpaperFile(path.dirname(this.appServer.getAppCodeRoot()));
      if (bundled) return sendPicture(res, bundled);
      res.status(404).send("Wallpaper not found");
    };

    fileServer.registerHandler("/assets/current-desktop-wallpaper.jpg", { access: "session", bytes: "user" }, (req, res) => resolveWallpaperFile(req, res, true));
    fileServer.registerHandler("/assets/current-wallpaper.jpg", { access: "login", bytes: "user" }, (req, res) => resolveWallpaperFile(req, res, true));

    fileServer.registerHandler("/assets/current-login-wallpaper.jpg", { access: "login", bytes: "user" }, async (req, res) => {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      const cachedPath = path.join(LOGIN_SCREEN_DIR, "wallpaper", "current-login-wallpaper.jpg");
      if (await fileExists(cachedPath)) return sendPicture(res, cachedPath);

      const bundled = await bundledWallpaperFile(path.dirname(this.appServer.getAppCodeRoot()));
      if (bundled) return sendPicture(res, bundled);
      res.status(404).send("Login wallpaper not found");
    });

    fileServer.registerHandler(SIGN_IN_PHOTO_ROUTE, { access: "login", bytes: "user" }, signInPhotoHandler());

    // The default wallpaper: always the bundled picture, never a remote one (default-wallpaper.js).
    fileServer.registerHandler(DEFAULT_WALLPAPER_URL, { access: "login", bytes: "system" }, async (req, res) => {
      const bundled = await bundledWallpaperFile(path.dirname(this.appServer.getAppCodeRoot()));
      if (bundled) return sendPicture(res, bundled);
      res.status(404).send("Wallpaper not found");
    });

    // A theme's own files (wallpapers, sounds): only paths its manifest names (themes spec §3).
    fileServer.registerHandler("/assets/themes/:id/:rel(*)", { access: "login", bytes: "user" }, themeAssetHandler(() => this.appServer.getService("ThemeService")));

    // 3. Hot-reload listener for component changes
    this.appServer.getEventManager().local.on("fileChanged:component", async (filePath) => {
      const componentName = path.basename(filePath, ".js");
      this.appServer.io.to("appCodeChanged").emit("reloadComponent", { name: componentName, type: "component" });
    });

    // 4. Registry initialization on APP_INITIALIZED
    this.appServer.getEventManager().local.on("APP_INITIALIZED", () => {
      this.retireLegacyApplets().catch((error) => this.log.warn("Could not retire legacy panel applets:", error));
      this.tellGuestAccess().catch((error) => this.log.warn("Could not read whether the firewall's defaults changed:", error));
    });
    this.appServer.getEventManager().local.on("APP_INITIALIZED", async () => {
      await registry.refresh();
      this.log.info("Desktop app registry initialized", {
        appCount: registry.getApps().length,
        shellModes: this.shellModes
      });
    });
  }

  async tellGuestAccess() {
    const identity = await this.appServer.getService("OSIdentityService");
    const user = identity.getDaemonUser();
    if (!user?.home || !identity.isRegularLoginUser(user)) return;
    const [config, notifications, firewall] = await Promise.all(["OSConfigurationService", "OSNotificationService", "FirewallService"].map((name) => this.appServer.getService(name)));
    await tellGuestAccess({ user, config, administrator: () => isComputerAdministrator(this.appServer),
      policy: () => firewall.getPolicy(), notify: (notice) => notifications.addNotification(notice) });
  }

  /** Once per session start, drop `custom/` applets from the panel layout and tell the person. */
  async retireLegacyApplets() {
    // At start there is no request context: the session's owner is the runtime's own account. The
    // greeter and other system accounts have no panel of their own.
    const identity = await this.appServer.getService("OSIdentityService");
    const user = identity.getDaemonUser();
    if (!user?.home || !identity.isRegularLoginUser(user)) return;
    const config = await this.appServer.getService("OSConfigurationService");
    const notifications = await this.appServer.getService("OSNotificationService");
    const done = await retireLegacyApplets({ home: user.home, user, config, notify: (notice) => notifications.addNotification(notice) });
    if (done.removedFromLayout.length || done.notified.length) this.log.info("Retired legacy panel applets", done);
  }
}
