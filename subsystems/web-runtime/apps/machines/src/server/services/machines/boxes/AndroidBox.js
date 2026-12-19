import { access, lstat, mkdir, writeFile, readFile } from "node:fs/promises";
import { androidStandardFolders, folderGrants } from "./BoxProject.js";
import { waydroidEnvironment, writeJsonAtomic } from "@appmage/app-sdk/server";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const packages = output => (output || "").split(/\r?\n/)
  .map(line => /^packageName:\s+([A-Za-z][\w]*(?:\.[\w]+)+)$/.exec(line.trim())?.[1]).filter(Boolean);
const exists = target => access(target).then(() => true, () => false);

// Sound and the microphone reach Android only through its own restricted audio
// server (box_android_audio.py, appmage-box-audio@.service), never the person's
// PulseAudio socket: Waydroid binds $PULSE_RUNTIME_PATH/native into the container.
export function androidAudioDirectory(box, runtime = "/run/user/" + process.getuid()) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(box.id))) throw new Error("Invalid Box id");
  return runtime + "/appmage-box-" + box.id;
}

/** The Waydroid session uses the Box's audio server, not $XDG_RUNTIME_DIR/pulse. */
/**
 * The user command that starts Android's session. It names the data folder itself: the user manager's
 * XDG_DATA_HOME is the home's ~/.local/share once an account's files live in its home, while Android data
 * stays in the account's /var store (waydroidEnvironment). Without it Waydroid mounted ~/.local/share and
 * Root1 rightly refused the session ("could not verify this user's data mount", 0.3.0 test laptop, 2026-12-19).
 */
/**
 * The user command that installs an APK. `waydroid app install` copies the file into its own idea of the data
 * folder (from XDG_DATA_HOME) and asks Android to install /data/waydroid_tmp/base.apk: it must be the folder the
 * session mounted, or Android finds no file, installs nothing and the command still exits 0 (0.3.0 test laptop, 2026-12-19).
 */
export function waydroidInstallCommand(archive, quote, dataHome) {
  if (!dataHome) throw new Error("Android data folder is unknown");
  return `XDG_DATA_HOME=${quote(dataHome)} waydroid app install ${quote(archive)}`;
}

export function waydroidSessionCommand(directory, quote, dataHome) {
  if (!dataHome) throw new Error("Android data folder is unknown");
  return `XDG_DATA_HOME=${quote(dataHome)} PULSE_RUNTIME_PATH=${quote(path.join(directory, "pulse"))} waydroid session start`;
}

export function androidMedia(box) {
  const sound = box.sound !== false;
  // Root1 binds the host camera into the container only when this is on (android_camera_nodes.py).
  return { sound, microphone: sound && box.microphone === true, camera: box.camera === true };
}

/** Android has one active container per device and a private data root per user. */
export class AndroidBox {
  access() { return { clipboard: true }; }
  settings(box) {
    const check = this.lastCheck?.id === box.id ? this.lastCheck : null;
    const home = box.androidFiles === "home";
    return { icon: "android2", folderRoot: home ? "/storage/emulated/0" : "/storage/emulated/0/AppMage",
      sections: ["android-session", "android-media", ...(home && !box.androidMove ? [] : ["android-files"])],
      session: { active: this.active?.id === box.id, ...(check && { checkedAt: check.checkedAt,
        boot: check.boot, graphics: check.graphics, apps: check.apps }) } };
  }

  constructor(manager, systemctl = (args, env) => run("/usr/bin/systemctl", args, { timeout: 15_000, env })) {
    this.manager = manager;
    this.systemctl = systemctl;
    this.audioRuntime = undefined; // Tests point this at a temporary directory.
    this.log = manager.machines.log;
    this.server = manager.machines.appServer;
  }

  async defaultVariant() {
    try {
      const value = (await readFile("/var/lib/waydroid/images/current/appmage-variant", "utf8")).trim().toLowerCase();
      if (!["vanilla", "gapps"].includes(value)) throw new Error("Unknown device Android image");
      return value;
    } catch (error) {
      if (error.code === "ENOENT") return "vanilla";
      throw error;
    }
  }

  async preflight(options = {}) {
    await (await this.manager.machines.appServer.getService("AppCenterService")).assertDesktopBoxAllowed();
    return this.capacity(options);
  }

  async capacity(options) {
    try { await access("/usr/bin/waydroid"); }
    catch { throw Object.assign(new Error("This system image does not include the Android runtime"), { code: "BOX_PREREQUISITE" }); }
    const ready = await Promise.all(["system", "vendor"].map(name =>
      access("/var/lib/waydroid/images/current/" + name + ".img").then(() => true, () => false)));
    if (ready.every(Boolean) && options.variant && options.variant !== await this.defaultVariant()) {
      throw new Error("This device already uses a different Android image");
    }
    return this.manager.preflightDesktop("android", { ...options, firstUse: !ready.every(Boolean) });
  }

  async request(box, operation, processService, timeout) {
    const process = processService || await this.server.getService("OSProcessService");
    const client = await this.server.getService("Root1ClientService");
    const display = process.buildUserEnvironment().WAYLAND_DISPLAY;
    if (!/^wayland-[0-9]{1,6}$/.test(display)) throw new Error("Missing Android display");
    const action = operation === "start" ? "start-" + box.variant + (androidMedia(box).camera ? "-camera" : "") : operation;
    return client.run(["android-box", action, box.id, display], { domain: "Android Box", ...(timeout ? { timeout } : {}) });
  }

  monitor(box) {
    this.touchAndroidActivity();
    this.active = box;
    if (!this.timer) {
      this.timer = setInterval(() => this.autoFreezeIdleAndroid().catch(error =>
        this.log.warn("Android idle check failed", error)), 60_000);
      this.timer.unref?.();
    }
  }

  detachAppearance() {
    this.appearance?.unsubscribe();
    this.appearance = null;
  }

  // Called under the same Box lock as start, stop and freeze. A change
  // arriving during a transition must never wake a guest or cross leases.
  async followAppearance(box) {
    if (this.appearance?.boxId === box.id && this.appearance.applied) return;
    this.detachAppearance();
    try {
      const config = await this.server.getService("OSConfigurationService");
      const binding = { boxId: box.id };
      const apply = async () => {
        if (this.appearance !== binding || this.active?.id !== box.id) return;
        const { theme } = await config.getSettings("appearance");
        if (this.appearance !== binding || theme === binding.applied || !["dark", "light"].includes(theme)) return;
        // An immediate switch back while this request is in flight must
        // queue a second check even if it matches the last known mode.
        binding.applied = null;
        const result = await this.request(box, "theme-" + theme);
        if (result.theme !== theme) throw new Error("Unconfirmed Android theme");
        binding.applied = theme;
      };
      binding.unsubscribe = config.onSettingsSaved((name, settings) => {
        if (name !== "appearance" || this.appearance !== binding || settings?.theme === binding.applied) return;
        // Re-read the committed value after acquiring the lock. A later
        // save can supersede this notification before the guest is ready.
        this.manager.exclusive("android", () => config.runAsSessionOwner(apply))
          .catch(error => this.log.warn("Android appearance update failed", error));
      });
      this.appearance = binding;
      await config.runAsSessionOwner(apply);
    } catch (error) {
      this.log.warn("Android appearance sync unavailable", error);
    }
  }

  async assertStopped(box) {
    if (this.active) throw new Error("Stop Android before changing shared folders");
    // The broker refuses release while the runtime is active or frozen.
    await this.request(box, "release");
  }

  async shareFolders(box) {
    if (!box.folders?.length) return;
    const shares = box.shares ?? await folderGrants(this.server, box.folders, (await this.manager.find(box.id)).box.folders);
    const home = box.androidFiles === "home";
    const grants = shares.map(({ id, mode, device, inode }) => ({ id, mode, device, inode,
      ...(home && Object.hasOwn(androidStandardFolders, id) ? { standard: true } : {}) }));
    const standard = grants.filter(grant => grant.standard);
    if (box.androidMove && standard.length) {
      // The person chose to move Android's saved files into the home.
      const moved = await this.request(box, "move-folders:" + JSON.stringify(standard), undefined, 16 * 60_000);
      this.log.info("Android files moved into the home", { box: box.id, moved: moved.moved, kept: moved.kept });
      if (moved.kept) throw new Error("Some Android files could not move into your home folders");
    }
    let result;
    try {
      result = await this.request(box, "folders:" + JSON.stringify(grants));
    } catch (error) {
      if (/waiting to move into your home/.test(error.message)) {
        throw new Error("Android has files in its own folders. Move them into your home in Machines to share these folders.");
      }
      throw error;
    }
    if (result.folders !== box.folders.length) throw new Error("Android shared folders unavailable");
    if (box.androidMove) {
      const record = await this.manager.find(box.id);
      if (record) await this.manager.saveBox(record, { androidMove: undefined });
      box.androidMove = undefined;
    }
  }

  async restore(box) {
    const { stdout } = await this.status();
    if (!/Session:\s+RUNNING/.test(stdout)) {
      if (/(?:Session|Container):\s+STOPPED/.test(stdout)) return "stopped";
      return;
    }
    const frozen = /Container:\s+FROZEN/.test(stdout);
    if (!frozen && !/Container:\s+RUNNING/.test(stdout)) return;
    await this.request(box, "verify");
    this.monitor(box);
    if (frozen) {
      this.detachAppearance();
      this.androidLastActivityAt = 0;
    } else {
      if (!await this.probeSession(box)) return "error";
      await this.shareFolders(box);
      await this.followAppearance(box);
    }
    return frozen ? "paused" : "running";
  }

  scheduleStartup() {
    clearTimeout(this.startup);
    this.startup = setTimeout(async () => {
      try {
        const android = await this.manager.find("android");
        if (android && !android.box.pending && android.box.lifecycle === "always") {
          await this.manager.queue("start", { name: android.id });
        }
      } catch (error) { this.log.warn("Android startup failed", error); }
    }, 1000);
    this.startup.unref?.();
  }

  async shutdown() {
    this.detachAppearance();
    clearTimeout(this.startup);
    clearInterval(this.timer);
    this.timer = null;
    if (!this.active) return;
    try { await this.manager.action("stop", { name: this.active.id }); }
    catch (error) { this.log.warn("Unable to release Android session", error); }
  }

  async start(box, onTransfer) {
    await (await this.manager.machines.appServer.getService("AppCenterService")).assertDesktopBoxAllowed();
    const process = await this.server.getService("OSProcessService");
    const lease = await this.request(box, "claim", process);
    try {
      await this.ensureSession(process, action => this.request(box, action, process), onTransfer, box, lease.fresh);
      await this.request(box, "verify", process);
      await this.shareFolders(box);
      this.monitor(box);
      await this.followAppearance(box);
      return box.id;
    } catch (error) {
      // Never tear down a previously running session for a failed launch.
      if (lease.fresh) {
        try {
          await this.request(box, "stop", process);
          await this.request(box, "release", process);
          await this.audio(box, "stop");
        } catch (cleanup) {
          this.manager.machines.log.warn("Failed to release Android startup", cleanup);
        }
      }
      throw error;
    }
  }

  async stop(box, remove) {
    const processService = await this.server.getService("OSProcessService");
    await this.request(box, "claim", processService);
    const env = waydroidEnvironment(processService.buildUserEnvironment());
    const { stdout } = await run("/usr/bin/waydroid", ["status"], { timeout: 10000, env });
    if (/Session:\s+RUNNING/.test(stdout)) {
      await this.request(box, "verify", processService);
      const result = await processService.runUserCommand("waydroid session stop", { timeout: 30000 });
      if (!result.success) throw new Error("Android session did not stop");
    }
    await this.request(box, "stop", processService);
    try {
      if (remove) await this.request(box, "delete-data", processService);
    } finally {
      await this.request(box, "release", processService);
      await this.audio(box, "stop").catch(error => this.log.warn("Android sound did not stop", error));
      clearInterval(this.timer);
      this.timer = null;
      this.detachAppearance();
      this.active = null;
      this.lastCheck = null;
    }
  }

  async status(env) {
    env ||= waydroidEnvironment((await this.server.getService("OSProcessService")).buildUserEnvironment());
    return run("/usr/bin/waydroid", ["status"], { timeout: 10_000, env });
  }

  async runningVersions(box) {
    const { stdout } = await this.status();
    if (!/Session:\s+RUNNING/.test(stdout) || !/Container:\s+RUNNING/.test(stdout)) return;
    return (await this.request(box, "versions")).versions;
  }

  async packageVersion(box, id, service) {
    const { versions } = await this.request(box, "versions", service);
    if (!versions || typeof versions !== "object" || Array.isArray(versions)) throw new Error("Android package list unavailable");
    if (!Object.hasOwn(versions, id)) return undefined;
    if (!Number.isSafeInteger(versions[id]) || versions[id] < 1) throw new Error("Invalid Android package version");
    return versions[id];
  }

  // Caller holds the Box lock. Package Manager commits independently of
  // the host, so persist the intended catalog entry before changing the guest.
  async changePackage(box, change, operation) {
    const intent = await this.manager.find(box.id);
    if (!intent || intent.box.profile !== "android" || intent.box.androidChange) throw new Error("Android installation changed");
    const current = await this.packageVersion(box, change.id);
    if (current !== change.previous) throw new Error("Android package does not match the installed record");
    const pending = await this.manager.saveBox(intent, { androidChange: change });
    await operation();
    await this.manager.saveBox(pending, { androidChange: undefined });
  }

  async recoverPackage(box, intent) {
    const change = intent.box.androidChange;
    const code = await this.packageVersion(box, change.id);
    if (code !== change.previous && code !== change.next?.versionCode) {
      throw new Error("Android package version changed during recovery");
    }
    const center = await this.server.getService("AppCenterService");
    await center.providers.get("android").recover(box, change, code);
    await this.manager.saveBox(intent, { androidChange: undefined });
  }

  async install(box, appId, archive, expected, onPending) {
    const service = await this.server.getService("OSProcessService");
    const dataHome = waydroidEnvironment(service.buildUserEnvironment()).XDG_DATA_HOME;
    const result = await service.runUserCommand(waydroidInstallCommand(archive, value => service.shellQuote(value), dataHome), { transientUnit: "blocking" });
    if (!result.success) this.assertAndroidInstallResult(result, appId, false);
    onPending?.();
    const confirmed = await this.pollForAndroidPackageState(appId, true, 30, 2000, service);
    this.assertAndroidInstallResult(result, appId, confirmed);
    const code = await this.packageVersion(box, appId, service);
    if (!code || code !== expected) throw new Error("Android did not confirm the requested version");
    return code;
  }

  async remove(box, appId) {
    const service = await this.server.getService("OSProcessService");
    await this.request(box, "remove:" + appId, service);
    if (!await this.pollForAndroidPackageState(appId, false, 20, 1000, service) ||
        await this.packageVersion(box, appId, service) !== undefined) {
      throw new Error(`Android still reports ${appId} after uninstall.`);
    }
  }

  desktop() {
    return { name: "Android", icon: "phone", nativeAppIds: ["Waydroid"], nativeAppPrefixes: ["waydroid."] };
  }

  async openDesktop(box) {
    const service = await this.server.getService("OSProcessService");
    await this.request(box, "verify", service);
    const result = await service.runUserCommand("waydroid show-full-ui", {
      timeout: 15_000, transientUnit: "blocking"
    });
    if (!result.success) throw new Error(result.stderr?.trim() || result.error || "Android home could not start.");
    this.touchAndroidActivity();
  }

  async launch(box, appId) {
    const service = await this.server.getService("OSProcessService");
    await this.request(box, "verify", service);
    const result = await service.runUserCommand(`waydroid app launch ${service.shellQuote(appId)}`, {
      timeout: 15_000, transientUnit: "blocking"
    });
    if (!result.success) throw new Error(result.stderr?.trim() || result.error || `Android could not launch ${appId}.`);
  }

  assertAndroidInstallResult(result, packageId, confirmed) {
    if (!result?.success) throw new Error(result?.stderr?.trim() || result?.error || `Android rejected ${packageId}.`);
    if (!confirmed) throw new Error(`Android did not register ${packageId} after installation; no launcher was published.`);
  }

  async pollForAndroidPackageState(packageId, expectedPresent, maxWaitSeconds, intervalMs, processService) {
    const deadline = Date.now() + maxWaitSeconds * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, intervalMs));
      try {
        const result = await processService.runUserCommand("waydroid app list", { timeout: 15_000 });
        if (result.success === false) continue;
        const installed = packages(result.stdout);
        if (installed.length && installed.includes(packageId) === expectedPresent) return true;
      } catch { /* keep polling */ }
    }
    return false;
  }

  touchAndroidActivity() {
    this.androidLastActivityAt = Date.now();
  }

  async autoFreezeIdleAndroid() {
    const ANDROID_IDLE_FREEZE_MS = 15 * 60 * 1000;
    if (!this.androidLastActivityAt || Date.now() - this.androidLastActivityAt < ANDROID_IDLE_FREEZE_MS) return;
    const boxes = this.manager;
    return boxes.exclusive("android", async () => {
      if (Date.now() - this.androidLastActivityAt < ANDROID_IDLE_FREEZE_MS) return;
      const box = await boxes.find("android");
      if (!box || box.box.pending || box.box.lifecycle === "always" || boxes.android.active?.id !== box.id) return;
      const windows = await (await this.server.getService("DesktopWindowService")).listWindows();
      const records = (await (await this.server.getService("AppCenterService")).readState()).androidApps || {};
      if (windows.some(win => [win.appId, win.nativeAppId].some(id =>
        id && (/^waydroid(?:[.-]|$)/i.test(id) || Object.hasOwn(records, id))))) {
        this.touchAndroidActivity();
        return;
      }
      const status = await this.status();
      if (/Container:\s+FROZEN/.test(status.stdout)) {
        await this.request(box, "verify");
      } else {
        if (!/Container:\s+RUNNING/.test(status.stdout)) return;
        await this.request(box, "freeze");
        const after = await this.status();
        if (!/Container:\s+FROZEN/.test(after.stdout)) throw new Error("Android suspension not confirmed");
      }
      this.detachAppearance();
      boxes.publish(box, "paused");
      this.androidLastActivityAt = 0;
      this.log.info("Suspended idle Android Box");
    });
  }

  async waitForContainer(control, onTransfer) {
    const deadline = Date.now() + 30 * 60_000;
    let measured = false;
    try {
      while (true) {
        const state = await control("check");
        if (state.ready) return;
        if (state.transfer || measured) onTransfer?.(state.transfer);
        measured = Boolean(state.transfer);
        if (Date.now() >= deadline) throw new Error("Android bootstrap timed out");
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } finally {
      if (measured) onTransfer?.();
    }
  }

  // Never probe from inventory, hover, or a frozen session. Waydroid's prop
  // and app commands may thaw a guest and can exit zero with no platform.
  async probeSession(box, env, execute = run) {
    env ||= waydroidEnvironment((await this.server.getService("OSProcessService")).buildUserEnvironment());
    const read = async args => {
      try {
        const { stdout } = await execute("/usr/bin/waydroid", args, { timeout: 5000, env });
        return stdout.trim();
      } catch { return ""; }
    };
    const boot = await read(["prop", "get", "sys.boot_completed"]) === "1";
    const [graphics, apps] = boot ? await Promise.all([
      read(["prop", "get", "init.svc.surfaceflinger"]).then(value => value === "running"),
      read(["app", "list"]).then(value => packages(value).length > 0)
    ]) : [null, null];
    this.lastCheck = { id: box.id, checkedAt: Date.now(), boot, graphics, apps };
    return boot && graphics && apps;
  }

  async waitForData(control) {
    // The cold guest can report RUNNING before /data matches. Never retry
    // ownership, display or process errors, or issue guest commands early.
    for (let attempt = 0; attempt < 4; attempt++) {
      const state = await control("check-data");
      if (state?.ready === true) return;
      if (state?.ready !== false || attempt === 3) break;
      await delay(500);
    }
    throw new Error("Android could not verify this user's data mount. Stop the Box and retry.");
  }

  async waitForSession(box, env, control, timeout, initial, fresh = false) {
    const deadline = Date.now() + timeout;
    do {
      const state = initial || await this.status(env).catch(() => null);
      initial = null;
      if (/Session:\s+RUNNING/.test(state?.stdout) && /Container:\s+RUNNING/.test(state?.stdout)) {
        if (fresh) {
          await this.waitForData(control);
          fresh = false;
        } else {
          await control("verify");
        }
        if (await this.probeSession(box, env)) return;
      }
      if (Date.now() >= deadline) break;
      await delay(1000);
    } while (Date.now() < deadline);
    const check = this.lastCheck;
    const reason = check?.id !== box.id ? "session" : !check.boot ? "startup" : !check.graphics ? "graphics" : "app service";
    throw new Error("Android " + reason + " did not become ready. Retry or stop the Box in Machines.");
  }

  // Start, reload or stop this Box's audio server. Machines' settings go to its
  // policy file first; returns the Box's runtime directory.
  async audio(box, action) {
    const directory = androidAudioDirectory(box, this.audioRuntime);
    const runtime = path.dirname(directory);
    const env = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" };
    if (action !== "stop") {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(path.join(directory, "policy.json"), { media: androidMedia(box) });
    }
    await this.systemctl(["--user", action, "appmage-box-audio@" + box.id + ".service"], env);
    if (action === "start") {
      const socket = await lstat(path.join(directory, "pulse", "native")).catch(() => null);
      if (!socket?.isSocket() || socket.uid !== process.getuid()) throw new Error("Android sound did not start");
    }
    return directory;
  }

  // Sound or Microphone changed: a running Android Box applies it at once (its
  // open streams end); a stopped one reads it at its next start.
  async applyMedia(box) {
    if (this.active?.id !== box.id) return false;
    await this.audio(box, "reload");
    return true;
  }

  async ensureSession(processService, control, onTransfer, box, fresh) {
    this.touchAndroidActivity();
    const user = processService.identity.requireCurrentUser();
    // Waydroid data stays in the /var store (user-home-persistence.md section 1b).
    const env = waydroidEnvironment(processService.buildUserEnvironment(user));

    const activeDisplay = env.WAYLAND_DISPLAY || "wayland-0";
    const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${user.uid}`;
    const displaySocket = path.join(runtimeDir, activeDisplay);
    if (!await exists(displaySocket)) {
      throw new Error(`Wayland display socket ${displaySocket} does not exist. Is the compositor running?`);
    }

    const configureDesktop = async () => {
      const marker = path.join(env.XDG_DATA_HOME, "waydroid/data/.appmage-desktop-configured-v4");
      // Machines owns both idle and always-on policy. A second display timer
      // can freeze a guest while Machines still reports a running Box.
      const disableDisplaySuspend = () => processService.runUserCommand(
        "waydroid prop set persist.waydroid.suspend false", { user, timeout: 5000 });

      const currentMultiWindow = await processService.runUserCommand("waydroid prop get persist.waydroid.multi_windows", { user, timeout: 5000 });
      const needsConfiguration = currentMultiWindow.stdout.trim().toLowerCase() !== "true";

      if (needsConfiguration || !(await exists(marker))) {
        await mkdir(path.dirname(marker), { recursive: true });
        let multiWindow, uiMode, suspend;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          multiWindow = await processService.runUserCommand("waydroid prop set persist.waydroid.multi_windows true", { user, timeout: 5000 });
          uiMode = await processService.runUserCommand("waydroid prop set persist.waydroid.ui_mode desktop", { user, timeout: 5000 });
          suspend = await disableDisplaySuspend();
          if (multiWindow.success && uiMode.success && suspend.success) break;
          if (attempt < 5) await new Promise(resolve => setTimeout(resolve, 1500));
        }
        if (!multiWindow.success || !uiMode.success || !suspend.success) {
          throw new Error(multiWindow.error || uiMode.error || suspend.error || "Unable to configure Android desktop integration.");
        }
        await control("configure");
        await writeFile(marker, "1\n", { mode: 0o600 });
      } else {
        const result = await disableDisplaySuspend();
        if (!result.success) throw new Error("Unable to set Android suspend policy");
      }
    };

    this.lastCheck = null;
    const initial = await this.status(env).catch(error => {
      if (!fresh) throw error;
      return null; // First provisioning may have no initialized image yet.
    });
    if (/Session:\s+RUNNING|Container:\s+FROZEN/.test(initial?.stdout)) {
      const frozen = /Container:\s+FROZEN/.test(initial.stdout);
      if (frozen) {
        await control("verify");
        await this.manager.preflightDesktop("android", { resume: true, data: env.XDG_DATA_HOME });
        await control("unfreeze");
      }
      // A slow service must not destroy the user's open windows.
      await this.waitForSession(box, env, control, 15_000, frozen ? null : initial);
      await configureDesktop();
      return;
    }

    // A stopped Box can outlive the original image and capacity checks.
    await this.capacity({ variant: box.variant, data: env.XDG_DATA_HOME });
    this.detachAppearance();
    const waydroidDataDir = path.join(env.XDG_DATA_HOME, "waydroid", "data");
    await mkdir(waydroidDataDir, { recursive: true });
    await run("/usr/bin/chattr", ["+C", waydroidDataDir]).catch(error => {
      this.log.warn(`Failed to set NOCOW on Waydroid data dir ${waydroidDataDir}: ${error.message}`);
    });

    await control("start");
    await this.waitForContainer(control, onTransfer);
    const launched = await processService.launchUserCommand(waydroidSessionCommand(await this.audio(box, "start"), value => processService.shellQuote(value), env.XDG_DATA_HOME));
    if (!launched.success) throw new Error(launched.error || "Unable to start the Waydroid user session.");
    // On the software renderer the first successful platform call can take over three minutes.
    await this.waitForSession(box, env, control, 300_000, null, fresh);
    await configureDesktop();
  }
}
