import { boxRefusal } from "./BoxRefusals.js";
import { BoxRecovery, serveBoxBackups } from "./BoxBackup.js";
import { PackageCatalog, isPackageUpgrade, packageIndex, packageTransaction } from "./BoxPackages.js";
import { WineBox } from "./WineBox.js";
import { AndroidBox } from "./AndroidBox.js";
import { BoxAppIdentity } from "./BoxAppIdentity.js";
import { boxCapacity, checkBoxCapacity, desktopPlan } from "./BoxAdmission.js";
import { androidDefaultFolders, androidStandardFolders, defaultFolders, folderGrants, projectGrant, guestFolder } from "./BoxProject.js";
import { toolArchive, profilePath, installTool, assertToolIdle, assertToolStarts, toolGenerations, toolCommand, toolArgs, shellArgs } from "./BoxTools.js";
import { randomUUID } from "node:crypto";
import { serverText, withFileLock } from "@appmage/app-sdk/server";
import { LinuxBox, linuxProfiles, linuxProfile, runtimeName, sessionSocket, soundEnv } from "./LinuxBox.js";

// A change is running right now (published by the operation itself).
const WORKING = new Set(["creating", "updating", "deleting"]);

class BoxInUseError extends Error {
  constructor(id, name) {
    super("Close apps and Terminal tabs in " + name + " to continue.");
    this.boxId = id;
  }
}

export const boxNamePattern = /^[a-z][a-z0-9-]{0,47}$/;
const boxIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const folderSettings = (items = []) => items.map(({ id, mode }) => ({ id, mode }));
const folderIntent = items => items.map(({ id, mode, fingerprint }) => ({ id, mode, fingerprint }));
const initialAccess = (profile, name = profile) => ({
  // A new Android Box saves into the home's Downloads, Documents, Pictures,
  // Music and Videos, which are encrypted with the home.
  folders: name !== profile ? [] : profile === "android" ? androidDefaultFolders : defaultFolders,
  ...(profile === "android" ? { androidFiles: "home" } : {}),
  display: name === profile && Object.hasOwn(linuxProfiles, profile)
});
const iso = () => new Date().toISOString();
function networkAccess(profile, mode, current = true) {
  if (mode === undefined) return current;
  if (profile === "android" || !["on", "off"].includes(mode)) throw new Error("Unsupported network setting");
  return mode === "on";
}

const summary = c => ({ id: c.id, name: c.name, profile: c.box.profile, isDefault: c.name === c.box.profile, variant: c.box.variant, network: c.box.network ?? true, display: c.box.display, folders: folderSettings(c.box.folders), androidFiles: c.box.androidFiles, androidMove: c.box.androidMove, sound: c.box.sound !== false, microphone: c.box.microphone === true, camera: c.box.camera === true, lifecycle: c.box.lifecycle, project: c.box.project?.id, workloadId: c.workloadId, environmentId: c.environmentId });

/** Owns Box operations within the same user store and component hierarchy as Machines. */
export class BoxManager {
  constructor(machines, runtime = new LinuxBox(), identity = new BoxAppIdentity()) {
    this.machines = machines;
    this.identity = identity;
    this.runtime = runtime;
    this.android = new AndroidBox(this);
    this.recovery = new BoxRecovery(this);
    this.wine = new WineBox(this);
    this.store = machines.metadataStore;
    this.admissions = new Map();
    this.mediaNotices = new Map();
    this.idleChecks = new Map();
  }

  async exclusive(key, fn) {
    // Names are immutable. ID and name requests must share one queue, even
    // while another provider is cold-booting or installing an application.
    const name = boxIdPattern.test(key) ? (await this.find(key))?.name : key;
    if (!name) throw new Error("Box not found");
    if (!boxNamePattern.test(name)) throw new Error("Invalid Box name");
    return withFileLock(this.store.getUserDir() + "/boxes/" + name, () => this.withCapacity(fn));
  }

  get providers() { return [this.runtime, this.wine, this.android]; }

  scheduleStartup() {
    for (const provider of this.providers) provider.scheduleStartup?.();
  }

  supportsHomeExport(profile) {
    return profile === "wine" || Object.hasOwn(linuxProfiles, profile);
  }

  async startBackupEndpoint() {
    const dir = process.env.RUNTIME_DIRECTORY;
    if (dir !== "/run/appmage/sessions/" + process.getuid() || this.closeBackup) return;
    this.closeBackup = await serveBoxBackups(this, dir);
  }

  async shutdown() {
    this.closing = true;
    for (const id of this.idleChecks.keys()) this.cancelIdleCheck(id);
    this.closeBackup?.();
    this.closeBackup = null;
    for (const provider of this.providers) await provider.shutdown?.();
  }

  withCapacity(operation) { return boxCapacity.run(operation); }

  displaySocket() { return sessionSocket(this.machines.appServer); }

  async releaseSecrets(box, remove) {
    if (box.box.profile === "android" || (!remove && !box.box.display && box.box.profile !== "wine")) return;
    const keyring = await this.machines.appServer.getService("KeyringService");
    await keyring.releaseBoxSecrets(box.id, remove);
  }

  async forgetIntent(box) {
    await this.releaseSecrets(box, true);
    await this.store.deleteComponent(box.id, "user");
    this.machines.stateStore.removeComponentIntent(box.id);
    await this.refreshDesktops(box.box.profile);
    this.machines.appServer.io?.emit("boxes-changed", { id: box.id, health: "removed" });
  }

  async provision(...args) {
    // Only default workload selection and intent publication share a lock.
    // A slow image pull must not block creating an unrelated Box.
    const { intent, project, recovery, socket, shares } = await withFileLock(this.store.getUserDir() + "/boxes", () => this.createIntent(...args));
    const profile = intent.box.profile;
    this.publish(intent, "creating");
    try {
      if (profile !== "android") {
        const provider = this.provider(profile);
        let prepared;
        try {
          prepared = await provider.prepare?.(intent.box.pending.operationId);
        } catch (error) {
          // No container or home has been created. Leave the default name retryable.
          await this.forgetIntent(intent);
          throw error;
        }
        await provider.create({ ...summary(intent), grant: project, socket, shares }, { prepared });
      }
      if (recovery) await this.runtime.importHome(summary(intent), recovery);
      const ready = await this.setMutation(intent, undefined);
      this.publish(ready, "stopped");
      await this.refreshDesktops(profile);
      return ready;
    } catch (error) {
      // Once creation starts, a timeout cannot prove the runtime is absent.
      if (await this.find(intent.id)) this.publish(intent, "error");
      throw error;
    }
  }

  // The Machines API socket can use a different graph root. Recover from
  // our own engine once at session startup, never on a launcher query.
  async restoreHealth() {
    this.closing = false;
    for (const { intent } of [...this.machines.stateStore.components.values()]) {
      if (intent.box?.pending?.action !== "packages") continue;
      try {
        await this.exclusive(intent.id, async () => {
          const current = await this.find(intent.id);
          if (current?.box.pending?.action === "packages") await this.restorePackageRoot(current);
        });
      } catch (error) { this.machines.log.warn("Cannot recover interrupted package operation", error); }
    }
    const records = [...this.machines.stateStore.components.values()].map(entry => entry.intent)
      .filter(item => item.box && !item.box.pending);
    for (const record of records.filter(item => item.box.appChange)) {
      try {
        await this.exclusive(record.id, async () => {
          const current = await this.find(record.id);
          if (!current?.box.appChange || current.box.pending) return;
          const target = summary(current);
          await this.appGenerations(target).clearInstaller?.(target);
          const container = await this.runtime.inspect(target);
          // Never wake a stopped Box for recovery. Its home is repaired
          // on first use, before a tab or application can enter.
          if (container?.running) await this.recoverApp({ ...target, container: container.id }, current);
        });
      } catch (error) { this.machines.log.warn("Cannot recover interrupted Box app operation", error); }
    }
    const android = records.find(item => item.box.profile === "android");
    if (android) {
      try {
        await this.exclusive(android.id, async () => {
          const current = this.machines.stateStore.getComponent(android.id);
          if (current?.live?.health !== "unknown" || current.intent?.box?.pending) return;
          const target = summary(current.intent);
          const health = await this.android.restore(target);
          if (health === "running" && current.intent.box.androidChange) {
            await this.android.recoverPackage(target, current.intent);
          }
          if (health) this.publish(current.intent, health);
        });
      } catch (error) { this.machines.log.warn("Cannot restore Android Box status", error); }
    }
    if (records.every(item => item === android)) return;
    try {
      const { stdout } = await this.runtime.run(["ps", "--all", "--filter", "label=io.appmage.box", "--format", "json"]);
      const containers = new Map(JSON.parse(stdout).map(item => [item.Labels?.["io.appmage.box"], item]));
      for (const record of records) {
        const current = containers.get(record.id);
        if (!current?.Names?.includes(runtimeName(record.id))) continue;
        const health = this.machines.stateStore.getComponent(record.id)?.live?.health;
        if (health === "unknown") this.publish(record, current.State === "running" ? "running" : "stopped", current.Id);
        if (["unknown", "running"].includes(health) && current.State === "running") this.armIdleCheck(record);
      }
    } catch (error) {
      this.machines.log.warn("Cannot restore Box status", error);
    }
  }

  async inventory() {
    return (await this.store.listComponents("user")).filter(c => c.box);
  }

  async list({ details = false } = {}) {
    const records = await this.inventory();
    const center = details && records.length ? await this.machines.appServer.getService("AppCenterService") : null;
    const snapshot = center ? await center.readState() : null;
    return Promise.all(records.map(async c => {
      const health = this.health(c);
      const pending = c.box.pending;
      const status = pending && !WORKING.has(health) ? "cleanup" : health;
      const result = { ...summary(c), status, homeBackup: this.supportsHomeExport(c.box.profile), ...(pending ? { pending } : {}) };
      result.icon = this.icon(c);
      if (this.desktopEntry(c)) result.desktop = true;
      if (center) {
        result.apps = await center.boxApps(c.id, snapshot);
        for (const [name, item] of Object.entries(c.box.packages || {})) {
          result.apps.push({ id: name + "@" + c.id, name, version: item.version });
        }
        const settings = this.provider(result.profile).settings?.(result);
        result.sections = settings?.sections || [];
        if (settings?.session) result.session = settings.session;
        result.access = { ...this.access(result), ...(settings?.folderRoot ? { folderRoot: settings.folderRoot } : {}) };
      }
      return result;
    }));
  }

  access({ profile, project, display, folders, network = true }) {
    const tools = Object.hasOwn(linuxProfiles, profile);
    return { network, display: !tools || Boolean(display), terminal: tools,
      ...this.provider(profile).access?.(),
      ...(folders?.length ? { folders } : {}),
      project: project ? { id: project, mode: "read-only", path: tools ? "/project" : "P:" } : null };
  }

  async installationPlan(target, profile, capacity, downloadBytes = null, shares) {
    const box = target ? summary(target) : { name: profile, profile, ...initialAccess(profile) };
    if (!target) box.folders = folderSettings(shares ?? await folderGrants(this.machines.appServer, box.folders, [], true));
    return { actions: [(target ? "use-box:" : "create-box:") + box.name],
      box: { id: box.id, name: box.name, profile: box.profile, isDefault: box.name === box.profile, create: !target, access: this.access(box) },
      capacity, downloadBytes, ...(capacity?.runtimeBytes ? { runtimeBytes: capacity.runtimeBytes } : {}) };
  }

  health(box) {
    return this.machines.stateStore.getComponent(box.id)?.live?.health || "unknown";
  }

  /** Why a Box with an unfinished change can't be used: still being worked on, or left behind by a change that failed. */
  pendingError(box) {
    const working = WORKING.has(this.health(box));
    return Object.assign(new Error(working
      ? "This Box is still being set up. Try again when it's ready."
      : "The last change to this Box didn't finish. Open Machines to repair or delete it."), { code: working ? "BOX_BUSY" : "BOX_NEEDS_CLEANUP" });
  }

  async find(key) {
    return (await this.inventory()).find(c => c.id === key || c.name === key);
  }

  cancelIdleCheck(id) {
    clearTimeout(this.idleChecks.get(id));
    this.idleChecks.delete(id);
  }

  armIdleCheck(record) {
    if (this.closing || record.box.profile === "android") return;
    const { id, name } = record;
    this.cancelIdleCheck(id);
    const timer = setTimeout(() => this.checkIdle(id, name, timer).catch(error =>
      this.machines.log.warn("Unable to inspect idle Box", error)), 15 * 60_000);
    timer.unref?.();
    this.idleChecks.set(id, timer);
  }

  // Caller holds the Box lock. Recheck the PTY after inspecting processes.
  async stopIfIdle(record, valid = () => true, current) {
    const { id } = record;
    const terminal = await this.machines.appServer.getService("PtySessionService");
    if (terminal.hasLiveBoxSession(id)) return false;
    const target = summary(record);
    current ??= await this.runtime.inspect(target);
    if (!current) throw new Error("Box runtime missing during idle check");
    if (current.running) {
      if (!await this.runtime.isIdle(current.id) || terminal.hasLiveBoxSession(id) || !valid()) return false;
      this.publish(record, "stopping");
      try {
        await this.runtime.stop(target, false, current.id);
        await this.releaseSecrets(record, false);
      } catch (error) {
        this.publish(record, "error");
        throw error;
      }
    }
    this.publish(record, "stopped");
    return true;
  }

  async prepareChange(record, message, onWait) {
    const target = summary(record);
    const current = await this.runtime.inspect(target);
    if (!current?.running) return;
    if (!target.isDefault || !Object.hasOwn(linuxProfiles, target.profile)) throw new Error(message);
    if (record.box.appChange || !await this.stopIfIdle(record, undefined, current)) {
      throw new BoxInUseError(target.id, target.name);
    }
    onWait?.(null);
  }

  // Never hold the capacity or Box lock while the user finishes work.
  async withMaintenance(key, onWait, operation) {
    const until = Date.now() + 120000;
    let waiting;
    for (;;) {
      try { return await this.exclusive(key, operation); }
      catch (error) {
        if (!(error instanceof BoxInUseError) || key !== error.boxId || !onWait || Date.now() >= until) throw error;
        if (!waiting) onWait(error.message);
        waiting = true;
        await new Promise(resolve => setTimeout(resolve, 2500));
      }
    }
  }

  async checkIdle(id, name, timer) {
    if (!timer || this.idleChecks.get(id) !== timer) return;
    try {
      await this.exclusive(name, async () => {
        if (this.idleChecks.get(id) !== timer) return;
        const record = await this.find(id);
        if (!record || record.name !== name || record.box.profile === "android" || record.box.pending) {
          this.cancelIdleCheck(id);
          return;
        }
        if (record.box.appChange) return;
        await this.stopIfIdle(record, () => this.idleChecks.get(id) === timer);
      });
    } finally {
      // A launch waiting on the same lock can replace this timer.
      if (this.idleChecks.get(id) === timer) {
        this.cancelIdleCheck(id);
        const record = this.machines.stateStore.getComponent(id)?.intent;
        if (record) this.armIdleCheck(record);
      }
    }
  }

  // Session-only attribution. Never run an engine query from a metrics sample.
  processGroups() {
    const groups = new Map();
    for (const { intent, live } of this.machines.stateStore.components.values()) {
      if (!intent.box || live?.health !== "running") continue;
      const key = this.android.active?.id === intent.id ? "waydroid" : live.boxContainerId;
      if (key) groups.set(key, { id: "box:" + intent.id, name: intent.name, kind: "box", icon: this.icon(intent) });
    }
    return groups;
  }

  publish(c, health, container) {
    if (health === "stopped" || health === "deleting") this.cancelIdleCheck(c.id);
    const boxContainerId = health === "running" && /^[a-f0-9]{64}$/.test(container) ? container : null;
    this.machines.stateStore.updateComponentLive(c.id, { health, boxContainerId });
    this.machines.appServer.io?.emit("boxes-changed", { id: c.id, health });
  }

  setMutation(box, pending) {
    return this.saveBox(box, { pending });
  }

  async saveBox(box, fields) {
    const updated = await this.store.saveComponent({
      ...box, box: { ...box.box, ...fields }, updatedAt: iso()
    }, "user");
    this.machines.stateStore.setComponentIntent(updated);
    return updated;
  }

  // A grant written by an older version is stored once more, in the form that holds after a restart.
  async renewGrants(box, { shares, grant }) {
    const same = (box.box.folders || []).every(({ id, fingerprint }) => shares.find(item => item.id === id)?.fingerprint === fingerprint) &&
      (!grant || grant.fingerprint === box.box.project.fingerprint);
    return same ? box : this.saveBox(box, { folders: folderIntent(shares), ...(grant ? { project: { ...box.box.project, fingerprint: grant.fingerprint } } : {}) });
  }

  async createIntent(profile, name, workloadId, projectId, variant, operationId = randomUUID(), id = randomUUID(), recovery, folders, planned, network) {
    if (name === "default") throw new Error("The name default is reserved. Omit the name to create the default Box.");
    if (["ubuntu", "arch", "android", "wine", "windows"].includes(name) && (profile !== name || (projectId && profile !== "wine"))) {
      throw new Error("Use a separate name for a custom Box");
    }
    const project = projectId ? await projectGrant(this.machines.appServer, projectId) : undefined;
    if (!boxNamePattern.test(name) || boxIdPattern.test(name)) throw new Error("Use a lowercase Box name with letters, digits and hyphens");
    const android = profile === "android";
    const wine = profile === "wine";
    if (variant !== undefined && (!android || !["vanilla", "gapps"].includes(variant))) throw new Error("Invalid Android image");
    if (android) variant ||= await this.android.defaultVariant();
    if ((android || wine) && (name !== profile || (projectId && android))) throw new Error("This provider requires its default Box");
    const definition = android ? null : wine ? this.wine : linuxProfile(profile);
    if (await this.find(name)) throw new Error("Box name already in use");
    if (android || wine) await this.provider(profile).preflight({ variant, homeBytes: recovery?.size });
    else await this.runtime.preflight(definition, true, recovery?.size);
    const access = initialAccess(profile, name);
    access.network = networkAccess(profile, network);
    const selection = planned ? folderSettings(planned) : folders ?? access.folders;
    const shares = await folderGrants(this.machines.appServer, selection, planned, !planned && folders === undefined);
    access.folders = folderIntent(shares);
    const socket = access.display ? await this.displaySocket() : undefined;
    let workload;
    if (workloadId) {
      workload = await this.store.getWorkload(workloadId, "user");
      if (!workload) throw new Error("Workload not found");
    } else {
      const env = await this.machines.environmentManager.ensureDefaultEnvironment();
      workload = (await this.store.listWorkloads("user")).find(w => w.environmentId === env.id && w.labels?.["io.appmage.boxes"] === "default");
      if (!workload) workload = await this.machines.workloadManager.createWorkload({
        environmentId: env.id, name: "Boxes", labels: { "io.appmage.boxes": "default" }
      });
    }
    const intent = await this.store.saveComponent({
      id, name, environmentId: workload.environmentId, workloadId: workload.id,
      runtimeType: android ? "android-box" : "podman-container", runtimeName: runtimeName(id),
      source: android ? { type: "none" } : { type: "oci", reference: definition.image },
      hardware: { gpu: { type: "none" } }, lifecyclePolicy: { restartPolicy: "no" },
      security: { nesting: false }, box: { profile, ...access, variant, pending: { action: "create", operationId }, lifecycle: android ? "balanced" : undefined, project: project && { id: project.id, fingerprint: project.fingerprint } }, createdAt: iso(), updatedAt: iso()
    }, "user");
    this.machines.stateStore.setComponentIntent(intent);
    return { intent, project, recovery, socket, shares };
  }

  async withRunning(key, fn, { createDefault = false, purpose = "linux", onTransfer, operationId } = {}) {
    return this.exclusive(key, async () => {
      let box = await this.find(key);
      if (!box && createDefault && key === (purpose === "linux" ? "ubuntu" : purpose)) {
        box = await this.provision(key, key, undefined, undefined, undefined, operationId);
      }
      if (!box) throw new Error("Box not found");
      if (box.box.pending) throw this.pendingError(box);
      const target = summary(box);
      const runtime = this.provider(target.profile);
      if (purpose !== "lifecycle" && purpose !== (runtime === this.runtime ? "linux" : target.profile)) throw new Error("Incompatible Box destination");
      if (target.display) target.socket = await this.displaySocket();
      target.shares = await folderGrants(this.machines.appServer, target.folders, box.box.folders);
      if (target.project) target.grant = await projectGrant(this.machines.appServer, target.project, box.box.project.fingerprint);
      box = await this.renewGrants(box, target);
      this.publish(box, "starting");
      // The camera portal knows the Box only by its own app ID (BoxAppIdentity.js).
      if (target.profile !== "android") {
        await this.identity.ensure(target).catch(error => this.machines.log.warn("Box app identity unavailable", error));
      }
      let container;
      try {
        container = await runtime.start(target, onTransfer);
        if (box.box.androidChange) await runtime.recoverPackage(target, box);
        if (box.box.appChange) await this.recoverApp({ ...target, container }, box);
      }
      catch (error) { this.publish(box, "error"); throw error; }
      this.publish(box, "running", container);
      try { return await fn({ ...target, container }, runtime); }
      finally { this.armIdleCheck(box); }
    });
  }

  desktopEntry(record) {
    if (!record?.box || record.box.pending) return null;
    const runtime = this.provider(record.box.profile);
    const descriptor = runtime.openDesktop && runtime.desktop?.(summary(record));
    if (!descriptor?.nativeAppIds?.length) return null;
    return {
      ...descriptor, id: "org.appmage.BoxDesktop." + record.id, boxId: record.id,
      category: "Desktops", launchMode: "box-desktop", pinned: false
    };
  }

  desktopEntries() {
    const entries = [];
    for (const { intent } of this.machines.stateStore.components.values()) {
      const entry = this.desktopEntry(intent);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  async refreshDesktops(profile) {
    if (!this.provider(profile).desktop) return;
    try {
      const registry = await this.machines.appServer.getService("DesktopAppRegistryService");
      await registry.refresh({ desktopsOnly: true });
    } catch (error) {
      this.machines.log.warn("Box desktop inventory refresh failed", error);
    }
  }

  async openDesktop(name, onTransfer) {
    const record = await this.find(name);
    const entry = this.desktopEntry(record);
    if (!entry) throw new Error("This Box does not provide a desktop");
    const windows = await this.machines.appServer.getService("DesktopWindowService");
    return windows.openBoxDesktop(entry, () => this.withRunning(record.id, async (target, runtime) => {
      await runtime.openDesktop(target);
    }, { purpose: "lifecycle", onTransfer }));
  }

  icon(record) {
    return this.provider(record.box.profile).settings?.(summary(record))?.icon || "box-seam";
  }

  provider(profile) {
    if (profile === "android") return this.android;
    if (profile === "wine") return this.wine;
    linuxProfile(profile);
    return this.runtime;
  }

  installWindows(app, archive, args, previous, publish, targetId, report, operationId) {
    if (previous && !previous.boxId) throw new Error("Missing Wine Box");
    const id = previous?.boxId || targetId;
    return this.withRunning(id || "wine", (box, provider) => {
      report?.("Installing " + app.name, "install");
      return provider.install(box, app, archive, args, previous, publish);
    }, { purpose: "wine", createDefault: !id, operationId });
  }

  launchWindows(record, args, filePath) {
    return this.withRunning(record.boxId, (box, provider) => provider.launch(box, record, args, filePath), { purpose: "wine" });
  }

  removeWindows(record, unpublish) {
    return this.withRunning(record.boxId, (box, provider) =>
      provider.remove(box, record, unpublish), { purpose: "wine" });
  }

  withAndroid(operation, createDefault = false, targetId, onTransfer) {
    return this.withRunning(targetId || "android", operation, { createDefault: createDefault && !targetId, purpose: "android", onTransfer });
  }

  // The host's installed locales and paths are not the guest's. Keep a UTF-8
  // guest locale and pass only the message language and supported GTK variants.
  async launchPreferences(box) {
    const service = await this.machines.appServer.getService("OSProcessService");
    const { GTK_THEME, LANGUAGE } = service.nativePreferences();
    const options = box ? soundEnv(box) : [];
    if (["Adwaita", "Adwaita:dark"].includes(GTK_THEME)) options.push("--env", "GTK_THEME=" + GTK_THEME);
    if (typeof LANGUAGE === "string" && /^[a-z]{2,3}(?:[_-][a-zA-Z]{2,4})?$/.test(LANGUAGE)) {
      options.push("--env", "LANG=C.UTF-8", "--env", "LANGUAGE=" + LANGUAGE);
    }
    return options;
  }

  async terminalArgs(id) {
    return this.withRunning(id, async box => {
      const center = await this.machines.appServer.getService("AppCenterService");
      const state = await center.readState();
      return shellArgs(box, Object.values(state.boxTools || {}), await this.launchPreferences(box));
    });
  }

  async launchPackage(id, profile, name) {
    return this.withRunning(id, async (box, runtime) => {
      const app = this.installedPackages(profile).find(item => item.boxId === id && item.name === name);
      if (!box.display || box.profile !== profile || !app?.desktop || !app.commands.includes(app.desktop.executable)) {
        throw new Error("No verified application with display access");
      }
      await runtime.run(["exec", "--detach", ...await this.launchPreferences(box), box.container, app.desktop.executable]);
      return app.desktop.nativeIds;
    });
  }

  async packageArgs(id, profile, name) {
    return this.withRunning(id, async box => {
      const app = this.installedPackages(profile).find(item => item.boxId === id && item.name === name);
      const entry = "/usr/bin/" + name;
      if (box.profile !== profile || !app?.commands.includes(entry)) throw new Error("Package has no verified command");
      return ["--remote=false", "exec", "-it", ...await this.launchPreferences(box), "--workdir", box.grant ? "/project" : linuxProfile(profile).home,
        box.container, entry];
    });
  }

  async catalogSetup(profile) {
    const base = linuxProfile(profile);
    if (await this.find(profile)) throw new Error("Check the existing Box in Machines before setting up this catalog.");
    const capacity = await this.withCapacity(() => this.runtime.preflight(base, true));
    return { ...await this.installationPlan(null, profile, capacity), runtimeBytes: base.layerBytes };
  }

  async searchPackages(profile, query, limit, publish, onUpdated) {
    // Capacity belongs to the worker, even if a cached response returns first.
    this.catalog ||= new PackageCatalog(this.runtime, this.runtime.scratch + "/catalog",
      (runtime, distro, progress) => this.withCapacity(async () => {
        const started = performance.now();
        try { return await packageIndex(runtime, distro, progress); }
        finally {
          this.machines.log?.info?.("Package index refresh finished", {
            profile: distro, durationMs: Math.round(performance.now() - started)
          });
        }
      }));
    return this.catalog.search(profile, query, limit, publish, onUpdated);
  }

  isPackageUpgrade(profile, installed, candidate) {
    return isPackageUpgrade(profile, installed, candidate);
  }

  installedPackages(profile) {
    linuxProfile(profile);
    const records = [];
    for (const { intent } of this.machines.stateStore.components.values()) {
      if (intent.box?.profile !== profile || (intent.box.pending && intent.box.pending.action !== "packages")) continue;
      for (const [name, item] of Object.entries(intent.box.packages || {})) {
        records.push({ ...item, name, display: Boolean(intent.box.display), boxId: intent.id, boxName: intent.name });
      }
    }
    return records;
  }

  async packageTarget(record) {
    linuxProfile(record.box.profile);
    const { project, packageImage, packages } = record.box;
    const grant = project && await projectGrant(this.machines.appServer, project.id, project.fingerprint);
    const shares = await folderGrants(this.machines.appServer, folderSettings(record.box.folders), record.box.folders);
    return { ...summary(record), shares, packageImage, packages, grant, socket: record.box.display ? await this.displaySocket() : undefined };
  }

  async restorePackageRoot(record) {
    const box = await this.packageTarget(record);
    await this.runtime.clearInstaller(box);
    await this.runtime.replaceStopped(box, this.runtime);
    const restored = await this.setMutation(record, undefined);
    this.publish(restored, "stopped");
  }

  async changePackage(key, request, operationId = randomUUID()) {
    return this.withMaintenance(key, request.onWait, async () => {
      request.signal?.throwIfAborted();
      const record = await this.find(key);
      const creating = !record && key === request.profile && request.operation === "install";
      if (!creating && (!record || record.box.pending)) throw new Error("Choose a ready Linux Box");
      const box = creating ? { id: randomUUID(), profile: key, prospective: true, ...initialAccess(key) } : await this.packageTarget(record);
      if (creating) box.shares = await folderGrants(this.machines.appServer, box.folders, [], true);
      if (request.profile !== box.profile) throw new Error("Incompatible package format");
      const profile = linuxProfile(box.profile);
      if (!creating && (request.approved !== undefined || !box.isDefault)) {
        request.signal?.throwIfAborted();
        await this.prepareChange(record, "Stop the Box before package maintenance", request.onWait);
      }
      const scratch = request.operation === "uninstall" ? 0 : 256 * 1024 * 1024;
      const budget = plan => this.runtime.preflight(profile, creating, scratch + plan.downloadBytes + 2 * plan.installedBytes);
      await this.runtime.preflight(profile, creating, scratch);
      if (request.approved === undefined) {
        const plan = await packageTransaction(this.runtime, box, request);
        // A package preview ran inside the pinned image. Even when the
        // default Box is new, the runtime is already local.
        const capacity = { ...await budget(plan), firstUse: false };
        return { ...await this.installationPlan(record, box.profile, capacity, plan.downloadBytes, box.shares), transaction: plan };
      }
      let pending;
      let replacing = false;
      try {
        // Bind an absent default to the plan's pinned base. If a Box appeared
        // after preview its real id changes the digest and nothing is applied.
        const { packageImage, packages } = await packageTransaction(this.runtime, box, request, budget, async () => {
          const target = record || await this.provision(key, key, undefined, undefined, undefined, operationId, box.id, undefined, undefined, box.shares);
          pending = await this.setMutation(target, { action: "packages", operationId });
          this.publish(pending, "updating");
        });
        replacing = true;
        await this.runtime.replaceStopped({ ...box, packageImage, socket: creating && box.display ? await this.displaySocket() : box.socket }, this.runtime);
        const next = { ...pending, box: { ...pending.box, packageImage, packages } };
        const ready = await this.setMutation(next, undefined);
        this.publish(ready, "stopped");
        return { id: box.id, packages };
      } catch (error) {
        // The durable intent still names the last verified root. Do not repeat a package script.
        if (replacing) await this.restorePackageRoot(pending);
        else if (pending) {
          await this.setMutation(pending, undefined);
          this.publish(pending, "stopped");
        }
        throw error;
      }
    });
  }

  // Sound (default on) and Microphone (default off) for an Android, Wine or
  // graphical Linux Box; the camera for Wine or graphical Linux. Applies at once
  // to a running Box and ends its open streams.
  async configureMedia(box, sound, microphone, camera) {
    const value = sound ?? microphone ?? camera;
    const android = box.box.profile === "android";
    if (!["on", "off"].includes(value) || !(android || box.box.profile === "wine" || (Object.hasOwn(linuxProfiles, box.box.profile) && box.box.display))) {
      throw new Error(camera === undefined ? "Sound settings need an Android or Wine Box or a Linux Box with display access"
        : "Camera settings need an Android or Wine Box or a Linux Box with display access");
    }
    const fields = sound !== undefined ? { sound: value === "on" } : microphone !== undefined ? { microphone: value === "on" } : { camera: value === "on" };
    if (fields.microphone && box.box.sound === false) throw new Error("Turn on sound for this Box first");
    const updated = await this.saveBox(box, fields);
    const target = summary(updated);
    const provider = this.provider(target.profile);
    await (provider.applyMedia ? provider.applyMedia(target) : provider.engine.applyMedia(target));
    this.machines.appServer.io?.emit("boxes-changed", { id: box.id });
    return target;
  }

  // A Box app asked for a device that is off (box_audio.py). Tell the person
  // once a minute, with a button that turns it on for this Box.
  async mediaRequest(boxId, device) {
    if (!["microphone", "camera"].includes(device) || !boxIdPattern.test(String(boxId))) throw new Error("Unsupported device request");
    const box = await this.find(boxId);
    if (!box || box.box[device] === true || (device === "microphone" && box.box.sound === false)) return { notified: false };
    const now = Date.now();
    const key = boxId + ":" + device;
    if (now - (this.mediaNotices.get(key) || 0) < 60_000) return { notified: false };
    this.mediaNotices.set(key, now);
    const notifications = await this.machines.appServer.getService("OSNotificationService");
    const t = await notifications.text();
    await notifications.addNotification({
      title: device === "camera" ? t("{box} wants the camera", { box: box.name }) : t("{box} wants the microphone", { box: box.name }),
      text: device === "camera" ? t("The camera is off for this Box. Allow it to let its apps use the camera.")
        : t("The microphone is off for this Box. Allow it to let its apps record."),
      appName: t("Machines"), icon: device === "camera" ? "camera-video" : "mic", category: "device",
      actions: [{ id: "allow", label: t("Allow"), rpc: "MachinesComponentRpc.allowBoxDevice", params: { boxId, device } }]
    });
    return { notified: true };
  }

  allowBoxDevice(boxId, device) {
    if (!["microphone", "camera"].includes(device)) throw new Error("Unsupported device");
    return this.queue("configure", { name: boxId, [device]: "on" });
  }

  // One-time step for an Android Box from before 0.3: from now on its
  // standard folders are the home folders, and at its next start the files
  // Android already saved there move into the home (never overwriting).
  async moveAndroidFilesHome(box, androidFiles) {
    if (box.box.profile !== "android" || androidFiles !== "home") throw new Error("Unsupported Android files setting");
    if (box.box.androidFiles === "home" && !box.box.androidMove) return summary(box);
    await this.android.assertStopped(summary(box));
    const standard = new Set(Object.keys(androidStandardFolders));
    const kept = folderSettings(box.box.folders).filter(({ id }) => !standard.has(id) &&
      ![...standard].some(name => id.startsWith(name + "/")));
    const previous = box.box.folders || [];
    const shares = [...await folderGrants(this.machines.appServer, kept, previous),
      ...await folderGrants(this.machines.appServer, androidDefaultFolders, previous.filter(({ id }) => standard.has(id)), true)];
    const updated = await this.saveBox(box, { folders: folderIntent(shares), androidFiles: "home", androidMove: true });
    this.machines.appServer.io?.emit("boxes-changed", { id: box.id });
    return summary(updated);
  }

  async configureAccess(box, project, display, operationId, folders, network) {
    const profile = box.box.profile;
    if (project !== undefined && (profile === "android" || (box.name === profile && profile !== "wine"))) {
      throw new Error("Project access requires a named Linux Box or Wine");
    }
    if (display !== undefined && (!Object.hasOwn(linuxProfiles, profile) || !["on", "off"].includes(display))) {
      throw new Error("Unsupported display setting");
    }
    const online = networkAccess(profile, network, box.box.network);
    const shares = await folderGrants(this.machines.appServer, folders ?? folderSettings(box.box.folders), box.box.folders);
    if (profile === "android") {
      await this.android.assertStopped(summary(box));
      const updated = await this.saveBox(box, { folders: folderIntent(shares) });
      this.machines.appServer.io?.emit("boxes-changed", { id: box.id });
      return summary(updated);
    }
    const enabled = display === undefined ? box.box.display : display === "on";
    const socket = enabled ? await this.displaySocket() : undefined;
    const grant = project === undefined ? box.box.project && await projectGrant(this.machines.appServer, box.box.project.id, box.box.project.fingerprint)
      : project === null ? null : await projectGrant(this.machines.appServer, project);
    const target = { ...summary(box), shares, folders: folderSettings(shares), network: online, display: enabled, socket, project: grant?.id, grant, packageImage: box.box.packageImage };
    await this.prepareChange(box, "Stop this Box before changing access");
    const provider = this.provider(profile);
    if (profile === "wine") await provider.preflight();
    else await this.runtime.preflight(linuxProfile(profile));
    const pending = await this.setMutation(box, { action: "configure", operationId });
    this.publish(pending, "creating");
    try {
      await this.runtime.replaceStopped(target, provider);
      const next = { ...pending, box: { ...pending.box, folders: folderIntent(shares), network: online, display: enabled, project: grant ? { id: grant.id, fingerprint: grant.fingerprint } : undefined } };
      const ready = await this.setMutation(next, undefined);
      this.publish(ready, "stopped");
      if (display !== undefined && Object.keys(ready.box.packages || {}).length) {
        try { await (await this.machines.appServer.getService("AppCenterService")).inventoryChanged(profile, ready.id); }
        catch (error) { this.machines.log.warn("Cannot refresh package inventory", error); }
      }
      return summary(ready);
    } catch (error) {
      // Keep startup blocked until a retry has verified a replacement.
      this.publish(pending, "error");
      throw error;
    }
  }

  async action(action, { name, profile, workloadId, restore, project, display, folders, network, lifecycle, androidFiles, sound, microphone, camera, variant, installationId, windowsVersion, onTransfer, onWait, operationId = randomUUID() }) {
    if (action === "configure" && (installationId !== undefined || windowsVersion !== undefined)) {
      if (!boxIdPattern.test(installationId) || !windowsVersion ||
          [project, display, folders, network, lifecycle].some(value => value !== undefined)) throw new Error("Choose one app setting");
      return this.withRunning(name, (box, provider) => provider.configureApp(box, installationId, windowsVersion), { purpose: "wine" });
    }
    if (action === "desktop") return this.openDesktop(name, onTransfer);
    if (action === "start") return this.withRunning(name, ({ id }) => ({ id, status: "running" }), { purpose: "lifecycle", onTransfer });
    if (action === "enter") {
      const target = await this.find(name);
      if (!target || target.box.pending || !Object.hasOwn(linuxProfiles, target.box.profile)) throw new Error("Box terminal unavailable");
      const terminal = await this.machines.appServer.getService("PtySessionService");
      return terminal.openBoxTab(target.id, undefined, target.name);
    }
    return this.withMaintenance(name || profile, action === "configure" && boxIdPattern.test(name) ? onWait : undefined, async () => {
      if (action === "create") {
        if (restore && (project || !this.supportsHomeExport(profile))) throw new Error("Restore requires a fresh Box without a project");
        const recovery = restore ? await this.recovery.resolve(restore, profile) : undefined;
        return summary(await this.provision(profile, name || profile, workloadId, project, variant, operationId, undefined, recovery, folders, undefined, network));
      }
      const box = await this.find(name);
      if (!box) throw new Error("Box not found");
      const retry = action === "configure" && (project !== undefined || display !== undefined || folders !== undefined || network !== undefined) && box.box.pending?.action === "configure";
      if (box.box.pending && action !== "delete" && !retry) throw this.pendingError(box);
      if (box.box.pending && name !== box.id) throw new Error("Confirm cleanup with the Box ID");
      if (action === "configure") {
        if ([project, display, folders, network, lifecycle, androidFiles, sound, microphone, camera].filter(value => value !== undefined).length !== 1) throw new Error("Change one setting at a time");
        if (androidFiles !== undefined) return this.moveAndroidFilesHome(box, androidFiles);
        if (sound !== undefined || microphone !== undefined || camera !== undefined) return this.configureMedia(box, sound, microphone, camera);
        if (project !== undefined || display !== undefined || folders !== undefined || network !== undefined) return this.configureAccess(box, project, display, operationId, folders, network);
        if (box.box.profile !== "android" || !["always", "balanced"].includes(lifecycle)) {
          throw new Error("Unsupported lifecycle setting for this Box");
        }
        const updated = await this.saveBox(box, { lifecycle });
        this.machines.appServer.io?.emit("boxes-changed", { id: box.id, lifecycle });
        const target = summary(updated);
        if (lifecycle === "always" || this.android.active) {
          await this.android.start(target);
          this.publish(updated, "running");
        }
        return target;
      }
      if (!["stop", "delete"].includes(action)) throw new Error("Unsupported Box operation");
      const remove = action === "delete";
      if (remove) {
        const center = await this.machines.appServer.getService("AppCenterService");
        if (Object.keys(box.box.packages || {}).length || (await center.boxApps(box.id)).length) throw new Error("Remove installed apps before deleting this Box");
        await this.setMutation(box, { action: "delete", operationId });
      }
      this.publish(box, remove ? "deleting" : "stopping");
      try {
        await this.provider(box.box.profile).stop(summary(box), remove);
        if (remove) {
          await this.identity.remove(box.id).catch(error => this.machines.log.warn("Box app identity not removed", error));
          await this.forgetIntent(box);
        } else {
          await this.releaseSecrets(box, false);
          this.publish(box, "stopped");
        }
        return { id: box.id, status: remove ? "removed" : "stopped" };
      } catch (error) { this.publish(box, "error"); throw error; }
    });
  }

  async preflightDesktop(profile, options = {}) {
    const platform = await this.machines.appServer.getService("PlatformCapabilityService");
    const plan = desktopPlan(profile, await platform.getState(), {
      data: process.env.XDG_DATA_HOME || process.env.HOME,
      ...options
    });
    return { ...await checkBoxCapacity(plan), installerBytes: plan.installerBytes, firstUse: Boolean(options.firstUse) };
  }

  toolArchive(url, size) { return toolArchive(url, size).href; }

  async preflightTool(target, stagingBytes = 0) {
    if (target?.box.pending) throw this.pendingError(target);
    return this.runtime.preflight(linuxProfile(target?.box.profile || "ubuntu"), !target, Math.max(stagingBytes, 512 * 1024 * 1024));
  }

  appGenerations(box) {
    if (box.profile === "wine") return this.wine;
    linuxProfile(box.profile);
    return toolGenerations(this.runtime);
  }

  async finishApp(box, intent, selected) {
    const provider = this.appGenerations(box);
    const { id, previous, next } = intent.box.appChange;
    if (!next && !selected) await provider.removeProfiles?.(box, id);
    for (const generation of [previous, next]) {
      if (generation && generation !== selected) await provider.discard(box, generation);
    }
    await this.saveBox(intent, { appChange: undefined });
  }

  async recoverApp(box, intent) {
    const provider = this.appGenerations(box);
    const { id, previous, next } = intent.box.appChange;
    const center = await this.machines.appServer.getService("AppCenterService");
    const record = provider.published(await center.readState(), id);
    const selected = record?.boxId === box.id ? record.generation : undefined;
    if ((record && !selected) || (selected !== previous && selected !== next)) {
      throw new Error("Cannot reconcile Box app with its published installation");
    }
    await provider.activate?.(box, id, selected);
    await this.finishApp(box, intent, selected);
  }

  // The Box lock spans staging, the command switch, provider publication
  // and cleanup. Only the provider's atomic record decides which copy wins.
  async changeApp(box, change, stage, publish) {
    const intent = await this.saveBox(await this.find(box.id), { appChange: change });
    try {
      const result = await stage?.();
      await this.appGenerations(box).activate?.(box, change.id, change.next);
      await publish(result);
    } catch (error) {
      await this.recoverApp(box, intent);
      throw error;
    }
    await this.finishApp(box, intent, change.next);
  }

  async installTool(record, url, key, save, options) {
    return this.withCapacity(async () => {
      await this.preflightTool(await this.find(key || "ubuntu"), options?.stagingBytes);
      return this.withRunning(key || "ubuntu", (box, runtime) => {
        // Permission may have changed since the provider prepared the plan.
        options?.checkAccess?.(box);
        const change = { id: record.id, previous: options?.previous?.generation, next: randomUUID() };
        return this.changeApp(box, change, async () => {
          // Before the download, so that a tool that stays open doesn't fetch its update again and again.
          if (change.previous && options.onlyIdle) await assertToolIdle(runtime, box, change.previous);
          const target = await installTool(runtime, box, record, url, { ...options, generation: change.next });
          if (change.previous) {
            await assertToolStarts(runtime, box, record.command, change);
            // Again, because the download takes a while and the version before is deleted right after.
            if (options.onlyIdle) await assertToolIdle(runtime, box, change.previous);
          }
          return target;
        }, save);
      }, { createDefault: !key });
    });
  }

  async removeTool(record, unpublish) {
    return this.withRunning(record.boxId, box =>
      this.changeApp(box, { id: record.id, previous: record.generation }, null, unpublish));
  }

  async removeProfile(record, accountId) {
    if (!accountId) throw new Error("Missing CLI account");
    return this.withRunning(record.boxId, (box, runtime) =>
      runtime.run(["exec", box.container, "/bin/rm", "-rf", "--", profilePath(box, record, accountId)]));
  }

  async toolArgs(record, interactive = false, accountId, cwd) {
    return this.withRunning(record.boxId, async (box, runtime) => {
      const command = toolCommand(box, record);
      const home = accountId && profilePath(box, record, accountId);
      if (home) await runtime.run(["exec", box.container, "mkdir", "-p", "-m", "700", "--", home]);
      return toolArgs(command, interactive, home, await guestFolder(box.grant, cwd), await this.launchPreferences(box));
    });
  }

  async queue(action, params) {
    let desktop;
    if (action === "desktop") {
      desktop = this.desktopEntry(await this.find(params.name));
      if (!desktop) throw new Error("This Box does not provide a desktop");
      params = { ...params, name: desktop.boxId };
    }
    const runner = this.machines.taskRunner || await this.machines.appServer.getService("TaskRunnerService");
    const key = JSON.stringify([action, params.name || params.profile, params.profile, params.project !== undefined, params.project,
      params.variant, params.workloadId, params.lifecycle, params.androidFiles, params.sound, params.microphone, params.camera, params.folders, params.network, params.display, params.restore, params.installationId, params.windowsVersion]);
    if (this.admissions.has(key)) return { taskId: this.admissions.get(key) };
    const task = runner.createTask("box-" + action, "Box " + action + " · " + (desktop?.name || params.name || params.profile),
      { appId: "org.appmage.Machines", providerId: "machines", status: "running",
        ...(desktop ? { launchTargetId: desktop.id } : {}) });
    this.admissions.set(key, task.id);
    this.action(action, { ...params, operationId: String(task.id), onWait: message => runner.updateTask(task, { phase: "waiting-for-box", message }), onTransfer: value => runner.reportRuntimeTransfer(task, value) }).then(
      result => runner.updateTask(task, { status: "completed", progress: 100, result, endTime: Date.now() }),
      async error => {
        this.machines.log?.warn("Work on a Box failed", { action, code: error.code, error: error.message, cause: String(error.cause?.message || error.cause || "") });
        const message = (await serverText(this.machines.appServer))(boxRefusal(error));
        if (task.status !== "cancelled") runner.updateTask(task, { status: "failed", error: message, message, endTime: Date.now() });
      }
    ).finally(() => {
      this.admissions.delete(key);
      runner.broadcastTasks();
    }).catch(error => this.machines.log.error("Box task notification failed", error));
    return { taskId: task.id };
  }
}
