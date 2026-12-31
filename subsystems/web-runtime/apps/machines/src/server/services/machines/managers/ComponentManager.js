import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { incusAddress, wouldLoseDisk } from "@appmage/app-sdk/compute";
import { ComponentDevices } from "./ComponentDevices.js";
import { assertUserScope } from "./ScopeGuard.js";
import { assertGiven } from "./MachineParts.js";
import { deleteVolumes, ownDataOf, ownVolumes } from "./OwnVolumes.js";
import { OpenPorts, REPLACES, isOf, keptImage, leftOf, openContainerPorts, openProxyPorts, replacementName, settleCopies } from "./OpenPorts.js";
import { deleteReplaced } from "./Replaced.js";
import { HardwareSpecsSchema } from "../types/MachinesTypes.js";

/** True only for the provider's authoritative "no such instance" answer; a socket or transport failure is NOT absence. */
export function isProviderNotFound(error) {
  return error?.statusCode === 404 || error?.notFound === true;
}

const onIncus = (comp) => comp?.runtimeType === "incus-vm" || comp?.runtimeType === "incus-container";

/** Somebody chose to have this one erased when it stops. A record that is only `ephemeral` comes from an old default. */
const isThrowaway = (comp) => comp?.throwaway === true;

/** What the engine creates for a record: erased when it stops only if somebody chose a throwaway, never from an old default. */
const engineSpec = (comp) => ({ ...comp, ephemeral: isThrowaway(comp), name: comp.runtimeName });

/** In a component's live state and on the refusal: the engine has no instance for it any more, so what was in it is gone. */
const DISK_MISSING = "DISK_MISSING";
const missingDisk = (comps) => Object.assign(new Error(`${comps.map(comp => `'${comp.name}'`).join(", ")}: the disk is missing (the engine has no such machine any more), so nothing was started and no new one was made. Restore it from a backup, or reset it to get a new, empty one from its image.`), { code: DISK_MISSING });

/** A guest gets its address some seconds after it runs, and the engine sends no news about it: when to look again. */
const ADDRESS_LOOKS_MS = [1000, 2000, 3000, 5000, 5000, 10_000, 15_000, 20_000, 30_000, 30_000, 60_000];

/** Merge a size patch so the patched field wins and a stale companion (bytes vs text) cannot override it. */
// What an environment may allow its machines together. The sentences are translation keys: the window shows them in the person's language.
const LIMITS = [
  ["maxCpuCores", hardware => hardware.cpu?.cores || 0, "This needs more CPU cores than its environment allows. Choose fewer, or change the environment's policies."],
  ["maxMemoryBytes", hardware => hardware.memory?.sizeBytes || 0, "This needs more memory than its environment allows. Choose less, or change the environment's policies."],
  ["maxDiskBytes", (hardware, runtimeType) => (runtimeType === "podman-container" ? 0 : hardware.disk?.sizeBytes || 0), "This needs more disk space than its environment allows. Choose less, or change the environment's policies."]
];
const GPU_REFUSED = "Its environment doesn't allow 3D graphics. Turn them off for this machine, or change the environment's policies.";
const overLimit = message => Object.assign(new Error(message), { code: "ENVIRONMENT_LIMIT" });

function mergeSized(current = {}, patch = {}) {
  const merged = { ...current, ...patch };
  if (patch.sizeBytes !== undefined && patch.sizeString === undefined) delete merged.sizeString;
  if (patch.sizeString !== undefined && patch.sizeBytes === undefined) delete merged.sizeBytes;
  return merged;
}

/**
 * Ask the engine whether an instance exists. `true`/`false` only for an authoritative answer: a found instance, or the
 * provider's explicit not-found (HTTP 404 or an error envelope carrying 404). Anything else (transport failure, timeout,
 * empty or error envelope without a not-found code) is ambiguous and throws so callers never act on a guess.
 */
async function instanceExists(provider, runtimeName) {
  let found;
  try {
    found = await provider.getInstance(runtimeName);
  } catch (error) {
    if (isProviderNotFound(error)) return false;
    if (error?.code === "INSTANCE_DAMAGED") return true;   // it can still be deleted or reset
    throw error;
  }
  if (found && typeof found === "object" && found.error) {
    if ([found.error_code, found.status_code, found.statusCode].includes(404)) return false;
    throw Object.assign(new Error(`Provider answered with an error envelope: ${String(found.error).slice(0, 160)}`), { ambiguous: true });
  }
  if (!found) throw Object.assign(new Error("Provider returned no answer for the instance lookup"), { ambiguous: true });
  return true;
}

/**
 * ComponentManager — Dispatches Component Actions to Appropriate Engine Providers
 */
export class ComponentManager {
  constructor({ metadataStore, stateStore, eventBus, incusProvider, podmanProvider, taskRunner, onIncusActivity, onPodmanActivity, availability, storage }) {
    this.storage = storage;
    this.metadataStore = metadataStore;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.incusProvider = incusProvider;
    this.podmanProvider = podmanProvider;
    this.taskRunner = taskRunner || null;
    this.onIncusActivity = onIncusActivity || null;
    this.onPodmanActivity = onPodmanActivity || null;
    this.log = Logger.getLogger("machines-component-manager");
    // In-flight creation leases (not a second registry: only ids whose provider create has not authoritatively settled).
    this._turns = new Map();
    this._making = new Set();   // [workload, name] of machines that are being made
    this._leases = new Map();
    this._tidied = new Set();   // ids of which what a power cut left was looked at since this program started
    // Sizes that passed the environment's limits and are not in the state store yet.
    this._claims = new Set();
    // Machines whose address is being waited for: id -> the timer of the next look.
    this._addressLooks = new Map();
    this.addressLooksMs = ADDRESS_LOOKS_MS;
    this.devices = new ComponentDevices({ componentManager: this, availability });
  }

  destroy() {
    for (const timer of this._addressLooks.values()) clearTimeout(timer);
    this._addressLooks.clear();
  }

  /** Look for the address of a machine that has just started, until it has one, stops, or two or three minutes are over. */
  followAddress(id) {
    const wanted = () => { const entry = this.stateStore.getComponent(id); return entry && onIncus(entry.intent) && entry.live.health === "running" && !entry.live.ipv4 ? entry : null; };
    if (this._addressLooks.has(id) || !wanted()) return;
    const look = (turn) => {
      if (turn >= this.addressLooksMs.length) { this._addressLooks.delete(id); return; }
      const timer = setTimeout(async () => {
        const entry = wanted();
        let ipv4 = null;
        // An engine that doesn't answer now may answer at the next look; the reading of the list says when it is gone.
        try { if (entry) ipv4 = incusAddress(await this.incusProvider.getInstanceState(entry.intent.runtimeName)); } catch (error) { this.log.debug("The address of a machine could not be read", { error: error.message }); }
        if (this._addressLooks.get(id) !== timer) return;   // the service was stopped meanwhile
        if (!wanted()) { this._addressLooks.delete(id); return; }
        if (!ipv4) { look(turn + 1); return; }
        this._addressLooks.delete(id);
        this.stateStore.updateComponentLive(id, { ipv4 }, "incus");
        this.eventBus.publish("component.updated", { environmentId: entry.intent.environmentId, workloadId: entry.intent.workloadId, componentId: id, source: "incus", ipv4 });
      }, this.addressLooksMs[turn]);
      timer.unref?.();
      this._addressLooks.set(id, timer);
    };
    look(0);
  }

  isLeased(id) { return this._leases.has(id); }

  /** External lifecycle effects are refused before any provider call while a component is still being created. */
  _assertSettled(id, { allowUnsettled = false } = {}) {
    if (this.stateStore.getComponent(id)?.intent?.box) throw new Error("Use the Box controls for this component");
    const lease = this._leases.get(id);
    if (!lease || (allowUnsettled && lease.unsettled)) return;
    throw Object.assign(new Error(lease.unsettled
      ? "This component's creation has not settled yet; the engine may still be completing it"
      : "This component is still being created"), { code: "COMPONENT_BUSY" });
  }

  _getProvider(runtimeType) {
    if (runtimeType === "podman-container") {
      return this.podmanProvider;
    }
    if (runtimeType === "incus-container" || runtimeType === "incus-vm") {
      return this.incusProvider;
    }
    throw new Error(`Unsupported runtime type: ${runtimeType}`);
  }

  /** SAVE a machine's size once it is within the environment's limits; until it is saved, another one asked for at the same moment counts it. */
  async _saveWithinLimits({ environmentId, hardware, runtimeType, id, before }, save) {
    this._assertWithinLimits(environmentId, hardware, runtimeType, { id, before });
    const claim = { environmentId, hardware, runtimeType, id };
    this._claims.add(claim);
    try {
      const saved = await save();
      this.stateStore.setComponentIntent(saved);
      return saved;
    } finally { this._claims.delete(claim); }
  }

  /** What an environment's policies allow all its machines together. Refused before anything is made or changed; what exists stays. */
  _assertWithinLimits(environmentId, hardware, runtimeType, { id, before } = {}) {
    const quotas = this.stateStore.environments?.get(environmentId)?.intent?.policies?.quotas;
    if (!quotas) return;
    if (quotas.allowGpuPassthrough === false && hardware.gpu.type !== "none" && hardware.gpu.type !== before?.gpu.type) throw overLimit(GPU_REFUSED);
    const claimed = new Set([...this._claims].map(claim => claim.id).filter(Boolean));
    const others = [...[...this.stateStore.components.values()].map(comp => comp.intent).filter(comp => !comp.box && !claimed.has(comp.id)), ...this._claims]
      .filter(comp => comp.environmentId === environmentId && !(id && comp.id === id));
    for (const [limit, read, message] of LIMITS) {
      const wanted = read(hardware, runtimeType);
      if (!quotas[limit] || !wanted || (before && wanted <= read(before, runtimeType))) continue;
      if (others.reduce((sum, comp) => sum + read(comp.hardware || {}, comp.runtimeType), wanted) > quotas[limit]) throw overLimit(message);
    }
  }

  _makeRuntimeName(id, name) {
    const cleanName = name.toLowerCase().replace(/[^a-z0-9-]/g, "-").substring(0, 20);
    return `am-${id.substring(0, 8)}-${cleanName}`;
  }

  /**
   * Asked twice for the same machine while the first is still being made, it makes one. The name stays taken after our own wait
   * has ended (`endUnknown` in the answer) until the engine's instance is seen or the component is deleted.
   */
  async createComponent(data, scope = "user", uid) {
    assertUserScope(scope);
    const key = JSON.stringify([data.workloadId, data.name]);
    if (this._making.has(key)) throw Object.assign(new Error(`"${data.name}" is already being made. Wait for it, don't start it again.`), { code: "ALREADY_CREATING" });
    const open = [...this._leases].find(([, lease]) => lease.key === key)?.[0];
    if (open) throw Object.assign(new Error(`"${data.name}" may still be being made by the engine (component ${open}). Look at it; delete it first if you want to start again.`), { code: "ALREADY_CREATING" });
    this._making.add(key);
    const done = () => this._making.delete(key);
    try { return await this._createComponent(data, scope, uid, done, key); } catch (error) { done(); throw error; }
  }

  async _createComponent(data, scope, uid, done, key) {
    if (data.runtimeType === "android-box" || data.runtimeName?.startsWith("am-box-") || data.labels?.["io.appmage.box"] || data.box) throw new Error("Reserved Box identity");
    assertGiven(data);
    const asked = { ...(data.hardware || {}) };
    // Nobody chose graphics for it, so the environment's rule decides. A choice that is not allowed is refused, not changed.
    if (!asked.gpu && this.stateStore.environments?.get(data.environmentId)?.intent?.policies?.quotas?.allowGpuPassthrough === false) asked.gpu = { type: "none" };
    if (onIncus(data)) {
      await this.devices.assertParts({ ...data, hardware: HardwareSpecsSchema.parse(asked) });   // with the graphics it gets when nobody chose
      await this.devices.assertUsbFree((data.usbDevices || []).map(item => `${item.vendorId}:${item.productId}`));
      data = { ...data, mounts: await this.devices.ownFolders(data.mounts || []) };
      if (data.source && data.source.type !== "none" && !data.source.isoPath) await this.storage?.assertFits(data.source, { vm: data.runtimeType === "incus-vm", makes: true });
    }
    const id = data.id || crypto.randomUUID();
    const runtimeName = data.runtimeName || this._makeRuntimeName(id, data.name);

    const componentIntent = {
      id,
      environmentId: data.environmentId,
      workloadId: data.workloadId,
      name: data.name,
      runtimeType: data.runtimeType,
      runtimeName,
      source: data.source,
      hardware: asked,
      environmentVariables: data.environmentVariables || {},
      resourceIds: data.resourceIds || [],
      dependencies: data.dependencies || [],
      labels: data.labels || {},
      ports: data.ports || [],
      // Programs in a machine only read the person's folders, unless changing them was chosen.
      mounts: (data.mounts || []).map(mount => ({ ...mount, readOnly: mount.readOnly !== false })),
      usbDevices: data.usbDevices || [],
      sysexts: data.sysexts || [],
      // Asking for an ephemeral instance is the explicit choice of a throwaway one.
      ephemeral: Boolean(data.ephemeral),
      throwaway: Boolean(data.ephemeral) && onIncus(data),
      networkMode: data.networkMode,
      security: data.security || {},
      devices: data.devices || [],
      command: data.command,
      lifecyclePolicy: data.lifecyclePolicy || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Save intent metadata
    const saved = await this._saveWithinLimits({ environmentId: data.environmentId, hardware: HardwareSpecsSchema.parse(asked), runtimeType: data.runtimeType },
      () => this.metadataStore.saveComponent(componentIntent, scope, uid));
    this._leases.set(saved.id, { since: Date.now(), unsettled: false, key });   // from now until the provider create settles

    // Provision instance via provider
    const provider = this._getProvider(saved.runtimeType);
    if (saved.runtimeType === "incus-vm" || saved.runtimeType === "incus-container") {
      this.onIncusActivity?.();
    } else if (saved.runtimeType === "podman-container") this.onPodmanActivity?.();
    this.stateStore.updateComponentLive(saved.id, { health: "creating" });

    // TaskRunner background registration
    let task = null;
    if (this.taskRunner) {
      const isVm = saved.runtimeType === "incus-vm";
      const isGui = isVm && saved.hardware?.gpu?.type === "virgl";
      const typeDesc = isVm ? (isGui ? "GUI Virtual Machine" : "Virtual Machine") : "System Container";
      task = this.taskRunner.createTask(
        "machines-provision",
        `Provisioning ${typeDesc}: ${saved.name}`,
        {
          hidden: false,
          componentId: saved.id,
          name: saved.name,
          runtimeType: saved.runtimeType,
          metadata: { componentId: saved.id, name: saved.name, runtimeType: saved.runtimeType }
        }
      );
      if (task) {
        task.appId = "org.appmage.Machines";
        task.providerId = "machines";
        task.status = "running";
        task.progress = 20;
        this.taskRunner.broadcastTasks();
      }
    }

    const runProvisioning = async () => {
      try {
        if (task) {
          this.taskRunner.updateTask(task, {
            progress: 35,
            message: `Creating ${saved.name} (checking local image cache / lazy-pulling)...`
          });
          this.taskRunner.broadcastTasks();
        }

        await provider.createInstance(engineSpec(saved), { onDownload: () => {
          if (task) { this.taskRunner.updateTask(task, { message: `Downloading the image for ${saved.name}` }); this.taskRunner.broadcastTasks(); }
        } });
        this._leases.delete(saved.id);
        // Announced before it is started: from here on the machine exists, whatever its first start does.
        if (!data.startWhenReady) this.stateStore.updateComponentLive(saved.id, { health: "stopped" });

        this.eventBus.publish("component.created", {
          environmentId: saved.environmentId,
          workloadId: saved.workloadId,
          componentId: saved.id,
          source: "machines",
          payload: { component: saved }
        });
        let startError = null;
        if (data.startWhenReady) {
          if (task) { this.taskRunner.updateTask(task, { progress: 85, message: `Starting ${saved.name}` }); this.taskRunner.broadcastTasks(); }
          // Its health and reason are kept by startComponent. The machine itself is there, so this is no failed creation.
          await this.startComponent(saved.id, scope, uid).catch(error => { startError = error; });
        }
        if (task) {
          this.taskRunner.updateTask(task, startError
            ? { status: "failed", progress: 100, error: startError.message, message: `${saved.name} was created, but it could not be started: ${startError.message}`, endTime: Date.now() }
            : { status: "completed", progress: 100, message: data.startWhenReady ? `${saved.name} is running` : `Successfully provisioned ${saved.name}`, endTime: Date.now() });
          this.taskRunner.broadcastTasks();
        }
        if (startError) this.log.warn(`Component ${saved.id} was created but not started`, { code: startError.code, error: startError.message });
        this.eventBus.publish("component.updated", {
          componentId: saved.id,
          health: this.stateStore.getComponent(saved.id)?.live?.health || "stopped"
        });
      } catch (err) {
        if (err?.code === "OPERATION_PENDING") {
          // Observation timed out but the daemon may still be completing the create: keep the lease, report unknown, not failed.
          this._leases.set(saved.id, { since: this._leases.get(saved.id)?.since || Date.now(), unsettled: true, key });
          this.stateStore.updateComponentLive(saved.id, { health: "unknown", providerStatus: "creating", error: err.message });
          this.log.warn(`Creation of component ${saved.id} has not settled`, { error: err.message });
          if (task) {
            this.taskRunner.updateTask(task, { status: "running", message: "Still being created by the engine", progress: 90 });
            this.taskRunner.broadcastTasks();
          }
          return { endUnknown: true };
        }
        // Certain that nothing was made: Start may then try again, because there is no disk that could have been lost.
        if (await instanceExists(provider, saved.runtimeName).catch(() => null) === false) {
          await this._saveNeverMade(saved.id, true, uid).catch(error => this.log.warn(`Component ${saved.id} could not be marked as never made`, { error: error.message }));
        }
        this._leases.delete(saved.id);
        this.stateStore.updateComponentLive(saved.id, { health: "error", error: err.message });
        this.log.error(`Failed to create provider instance for component ${saved.id}`, { error: err.message });

        if (task) {
          this.taskRunner.updateTask(task, {
            status: "failed",
            progress: 100,
            error: err.message,
            message: `Failed to provision ${saved.name}: ${err.message}`,
            endTime: Date.now()
          });
          this.taskRunner.broadcastTasks();
        }
        this.eventBus.publish("component.updated", {
          componentId: saved.id,
          health: "error",
          error: err.message
        });
        if (!data.asyncProvisioning) {
          throw err;
        }
      }
    };

    if (data.asyncProvisioning) {
      // Return immediately so the client UI dialog can close and not block user input
      runProvisioning().catch(err => {
        this.log.error(`Background provisioning error for ${saved.id}: ${err.message}`);
      }).finally(done);
      return saved;
    }

    const outcome = await runProvisioning();
    done();
    return outcome?.endUnknown ? { ...saved, endUnknown: true } : saved;
  }

  /** NEVERMADE: creating the instance failed and left nothing. Taken back before the engine is asked again, so it is never true of one that has a disk. */
  async _saveNeverMade(id, neverMade, uid) {
    const current = await this.metadataStore.getComponent(id, "user", uid);
    if (!current || current.neverMade === neverMade) return;
    this.stateStore.setComponentIntent(await this.metadataStore.saveComponent({ ...current, neverMade }, "user", uid));
  }

  /** Is there an instance to run? A reset that was cut off is finished here. An ambiguous answer throws: nothing is decided on a guess. */
  async _hasInstance(provider, comp) {
    if (comp.runtimeType === "podman-container") {
      const { present, intact, closed } = await settleCopies(provider, comp);
      if (closed) await this._savePortsClosed(comp);
      // The image holds everything that was in the container: it goes only when that container is there with all its files.
      else if (comp.closingPorts && intact) await this.podmanProvider.deleteOwnImage(keptImage(comp.id)).catch((error) => this.log.warn(`What closing the ports of '${comp.runtimeName}' had begun was not deleted`, { error: error.message }));
      return present;
    }
    return await instanceExists(provider, comp.runtimeName) || await this._finishReplacement(provider, comp);
  }

  _savePortsClosed(comp, scope = "user", uid) {
    return this.saveIntent(comp.id, { closingPorts: false, ports: (comp.ports || []).map(port => ({ ...port, openToNetwork: false })) }, scope, uid);
  }

  /** Before several components are stopped or started together: refuse as a whole if one of them has lost its disk. */
  async assertDisksPresent(comps) {
    const missing = [];
    for (const comp of comps) {
      if (comp.box || comp.neverMade || this.isLeased(comp.id)) continue;
      if (onIncus(comp)) this.onIncusActivity?.();
      if (!await this._hasInstance(this._getProvider(comp.runtimeType), comp)) missing.push(comp);
    }
    for (const comp of missing) this._markDiskMissing(comp);
    if (missing.length) throw missingDisk(missing);
  }

  _markDiskMissing(comp) {
    this.stateStore.updateComponentLive(comp.id, { health: "error", providerStatus: "Missing", pid: null, error: missingDisk([comp]).message, errorCode: DISK_MISSING }, onIncus(comp) ? "incus" : "podman");
  }

  async startComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    await this.assertReady([comp]);
    this.stateStore.updateComponentLive(id, { health: "starting" });

    try {
      if (onIncus(comp)) this.onIncusActivity?.();
      if (!await this._hasInstance(provider, comp)) {
        // One whose disk is gone is never made anew under the same name: it would look as if everything in it had been erased.
        if (!comp.neverMade) throw missingDisk([comp]);
        await this._saveNeverMade(id, false, uid);
        try { await provider.createInstance(engineSpec(comp)); } catch (error) {
          if (await instanceExists(provider, comp.runtimeName).catch(() => null) === false) await this._saveNeverMade(id, true, uid).catch(() => {});
          throw error;
        }
      }
      await provider.startInstance(comp.runtimeName);
      this.stateStore.updateComponentLive(id, { health: "running" });
      this.followAddress(id);
      return true;
    } catch (err) {
      if (err.code === DISK_MISSING) this._markDiskMissing(comp);
      else this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
      throw err;
    }
  }

  /** Stopping a throwaway erases it, so that is a deletion: only deleteComponent, which is always asked about, does it. */
  assertStopKeepsDisk(comps) {
    const names = comps.filter(isThrowaway).map(comp => `'${comp.name}'`);
    if (names.length) throw Object.assign(new Error(`${names.join(", ")} would be erased by stopping (throwaway). Nothing was stopped. Delete it instead if that is wanted.`), { code: "THROWAWAY_STOP" });
  }

  async stopComponent(id, force = false, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);
    this.assertStopKeepsDisk([comp]);

    const provider = this._getProvider(comp.runtimeType);
    this.stateStore.updateComponentLive(id, { health: "stopping" });

    try {
      if (comp.runtimeType === "podman-container") {
        await this._stopContainer(provider, comp, force);
      } else await provider.stopInstance(comp.runtimeName, force);
      this.stateStore.updateComponentLive(id, { health: "stopped" });
      return true;
    } catch (err) {
      this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
      throw err;
    }
  }

  /** Stopping loses nothing: if two copies can't be brought back to one, for whatever reason, whichever runs is stopped. */
  async _stopContainer(provider, comp, force) {
    const names = [comp.runtimeName];
    try { await this._hasInstance(provider, comp); } catch (error) {
      this.log.warn(`The copies of '${comp.runtimeName}' stay as they are`, { code: error.code, error: error.message });
      const next = replacementName(comp.runtimeName);
      const ours = await provider.getInstance(next).then(box => isOf(box, comp.id), () => false);
      if (ours) names.push(next);
    }
    const failed = (await Promise.all(names.map(name => provider.stopInstance(name, force).then(() => null, error => error)))).filter(Boolean);
    const problem = failed.find(error => !isProviderNotFound(error)) || (failed.length === names.length && failed[0]);
    if (problem) throw problem;
  }

  /** Before machines start, start again or are stopped for that: what they use of this computer is there and free (ComponentDevices). */
  async assertReady(comps) {
    for (const comp of comps) if (onIncus(comp)) await this.devices.assertReady(comp);
  }

  async restartComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    await this.assertReady([comp]);
    this.stateStore.updateComponentLive(id, { health: "starting" });

    try {
      if (!await this._hasInstance(provider, comp)) return await this.startComponent(id, scope, uid);

      await provider.restartInstance(comp.runtimeName);
      this.stateStore.updateComponentLive(id, { health: "running", ipv4: null });
      this.followAddress(id);
      return true;
    } catch (err) {
      if (err.code === DISK_MISSING) this._markDiskMissing(comp);
      else this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
      throw err;
    }
  }

  async pauseComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    await provider.pauseInstance(comp.runtimeName);
    this.stateStore.updateComponentLive(id, { health: "paused" });
    return true;
  }

  async unpauseComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    await provider.unpauseInstance(comp.runtimeName);
    this.stateStore.updateComponentLive(id, { health: "running" });
    return true;
  }

  /**
   * Make a component again from its image and start it; everything in the old one is deleted (also its snapshots). The old one
   * stays until the new one exists: when the image can't be fetched or the disk is full, nothing is lost and it runs on.
   * BACKGROUND answers at once; the task and the component's health then say how it went.
   */
  async resetComponent(id, scope = "user", uid, { background = false } = {}) {
    assertUserScope(scope);
    this._assertSettled(id);
    let comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);
    await this.assertReady([comp]);
    this._assertSettled(id);   // another window may have started one meanwhile

    // Until it is settled nothing else may stop, start or delete it, and a throwaway is not taken for one that has gone.
    this._leases.set(id, { since: Date.now(), unsettled: false });
    const previous = this.stateStore.getComponent(id)?.live?.health;
    this.stateStore.updateComponentLive(id, { health: "creating", error: null });
    const announce = (live) => {
      this.stateStore.updateComponentLive(id, live);
      this.eventBus.publish("component.updated", { environmentId: comp.environmentId, workloadId: comp.workloadId, componentId: id, source: "machines", ...live });
    };
    const task = this.taskRunner?.createTask("machines-reset", `Resetting ${comp.name}`, { hidden: false, componentId: id, name: comp.name, runtimeType: comp.runtimeType }) || null;
    const report = (updates) => {
      if (!task) return;
      this.taskRunner.updateTask(task, updates);
      this.taskRunner.broadcastTasks();
    };
    if (task) Object.assign(task, { appId: "org.appmage.Machines", providerId: "machines" });
    report({ status: "running", progress: 20, message: `Making ${comp.name} again from its image` });

    const run = () => this.inTurn(id, async () => {
      try {
        comp = await this._managedComponent(id, scope, uid) || comp;   // with what a change that was under way has put in or taken out
        await this._saveNeverMade(id, false, uid);
        const left = await this._replaceInstance(this._getProvider(comp.runtimeType), comp);
        this._leases.delete(id);
        announce({ health: "running", error: null });
        this.followAddress(id);
        report({ status: "completed", progress: 100, message: left?.length ? `${comp.name} is running from a clean base, but the data of the old one could not be deleted: ${left.join(", ")}` : `${comp.name} is running from a clean base`, endTime: Date.now() });
      } catch (error) {
        if (comp.neverMade && error.kept) await this._saveNeverMade(id, true, uid).catch(() => {});
        this._leases.delete(id);
        this.log.error(`Component ${id} was not reset`, { code: error.code, error: error.message });
        announce({ health: error.kept && previous && previous !== "creating" ? previous : "error", error: error.message });
        report({ status: "failed", progress: 100, error: error.message, message: error.message, endTime: Date.now() });
        throw error;
      }
    });
    if (!background) { await run(); return true; }
    run().catch(() => {});   // reported above
    return { started: true };
  }

  /**
   * Keep the ports of a container to this computer (OpenPorts.js). An app container is made again with everything in it, so it
   * stops for a moment; on a failure it is as it was before.
   */
  async closePorts(id, scope = "user", uid) {
    await this.settledComponent(id, scope, uid);
    return this.inTurn(id, async () => {
      const comp = await this.settledComponent(id, scope, uid);
      const before = this.stateStore.getComponent(id)?.live || {};
      this._leases.set(id, { since: Date.now(), unsettled: false });
      // Stays when something cuts this off: the page says so.
      await this.saveIntent(id, { closingPorts: true }, scope, uid).catch((error) => { this._leases.delete(id); throw error; });
      if (comp.runtimeType === "podman-container") this.stateStore.updateComponentLive(id, { health: "creating", error: null });
      try {
        const health = await new OpenPorts(this).close(comp);
        const saved = await this._savePortsClosed(comp, scope, uid);
        this.stateStore.updateComponentLive(id, { health: health || before.health || "stopped", error: null, openPorts: [] });
        return saved;
      } catch (error) {
        if (error.closed) await this._savePortsClosed(comp, scope, uid);   // or a later reset would open them again
        else if (error.kept) await this.saveIntent(id, { closingPorts: false }, scope, uid);   // the person is told now
        this.log.warn(`The ports of component ${id} stay open`, { code: error.code, error: error.message });
        this.stateStore.updateComponentLive(id, error.kept || !comp.runtimeType.startsWith("podman") ? { health: error.stopped ? "stopped" : before.health || "stopped" } : { health: "error", error: error.message });
        throw error;
      } finally {
        this._leases.delete(id);
        this.announce(comp);
      }
    });
  }

  /** The new instance is complete under a second name before the old one goes. `kept` on an error: the old one was not touched. */
  async _replaceInstance(provider, comp) {
    const next = replacementName(comp.runtimeName);
    if (onIncus(comp)) this.onIncusActivity?.();
    let present, fresh = false, making = false;
    try {
      if (comp.runtimeType === "podman-container") {
        const left = await settleCopies(provider, comp);
        ({ present, fresh = false } = left);
        if (left.closed) comp = await this._savePortsClosed(comp);
        if (await instanceExists(provider, next)) throw new Error(`another container is called '${next}'`);
      } else {
        present = await instanceExists(provider, comp.runtimeName);
        if (await instanceExists(provider, next)) {
          // Left by a reset that was cut off. Without the old one it is all there is: use it as it is, it is new and was never started.
          if (present) await provider.deleteInstance(next);
          else { await provider.renameInstance(next, comp.runtimeName); fresh = true; }
        }
      }
      if (!fresh) {
        making = true;
        const spec = engineSpec(comp);
        await provider.createInstance({ ...spec, name: next, ...(comp.runtimeType === "podman-container" ? { labels: { ...spec.labels, [REPLACES]: comp.runtimeName } } : {}) });
      }
    } catch (error) {
      if (making) await provider.deleteInstance(next).catch(() => {});   // never one that was there before: it may be the only one
      if (error.code === "TWO_COPIES") throw error;
      throw Object.assign(new Error(`'${comp.name}' was not reset and nothing in it was changed: ${error.message}`), { code: "RESET_FAILED", kept: true });
    }
    if (fresh) return void await provider.startInstance(comp.runtimeName);
    const own = present ? await this._ownVolumes(comp, [comp.runtimeName]) : [];
    if (present) {
      try {
        await deleteReplaced(provider, comp.runtimeName);
      } catch (error) {
        // Not certain that it is still there: only then is the new one the last copy, and it stays.
        const still = isProviderNotFound(error) ? "gone" : comp.runtimeType === "podman-container" ? await leftOf(provider, comp.runtimeName)
          : await instanceExists(provider, comp.runtimeName).then((found) => (found ? "whole" : "gone"), () => null);
        if (still === "whole") {
          await provider.deleteInstance(next).catch(() => {});
          throw Object.assign(new Error(`'${comp.name}' was not reset, because the old one could not be deleted: ${error.message}`), { code: "RESET_FAILED", kept: true });
        }
        // Half deleted: the new one is the machine now, and the next Start or Reset finishes it (settleCopies).
        if (still !== "gone") throw Object.assign(new Error(`'${comp.name}' was not reset completely: ${error.message}`), { code: "RESET_FAILED" });
      }
    }
    await provider.renameInstance(next, comp.runtimeName);
    await provider.startInstance(comp.runtimeName);
    return own.length ? await deleteVolumes(provider, own) : [];
  }

  /** After a reset that was cut off between deleting the old instance and naming the new one: finish it. True if there was one. */
  async _finishReplacement(provider, comp) {
    const next = replacementName(comp.runtimeName);
    if (typeof provider.renameInstance !== "function" || !await instanceExists(provider, next)) return false;
    await provider.renameInstance(next, comp.runtimeName);
    return true;
  }

  /**
   * VMs made while the create dialog marked every new VM ephemeral would be erased at their next stop. Make each one keep its
   * disk, then correct its record. INSTANCES is what Incus just listed; one that is gone is left to the reaper. A failure is
   * retried at the next listing, and the provider refuses to stop the instance until it worked.
   */
  async keepDisks(instances, components, uid) {
    for (const comp of components) {
      if (comp.box || !onIncus(comp) || !comp.ephemeral || isThrowaway(comp) || this.isLeased(comp.id)) continue;
      const instance = (instances || []).find(inst => inst.name === comp.runtimeName);
      if (!instance) continue;
      try {
        if (wouldLoseDisk(instance)) await this.incusProvider.keepDisk(comp.runtimeName);
        const current = await this.metadataStore.getComponent(comp.id, "user", uid);
        if (!current) continue;   // deleted meanwhile
        const saved = await this.metadataStore.saveComponent({ ...current, ephemeral: false }, "user", uid);
        this.stateStore.setComponentIntent(saved);
      } catch (error) {
        this.log.warn(`'${comp.runtimeName}' could not be made to keep its disk yet`, { code: error.code, error: error.message });
      }
    }
  }

  /**
   * Delete a component and its engine instance. The record is removed only once the engine instance is confirmed gone: an
   * ambiguous lookup (socket down, timeout) or a failed provider deletion keeps the record so the instance is never leaked
   * unseen, and the error is returned. Only the provider's authoritative not-found skips engine deletion.
   */
  async deleteComponent(id, scope = "user", uid) {
    assertUserScope(scope);   // before any lookup, so no engine call can precede the denial
    this._assertSettled(id, { allowUnsettled: true });   // an unsettled create may be removed, an in-flight one may not
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) return false;

    const provider = this._getProvider(comp.runtimeType);
    const previous = this.stateStore.getComponent(id)?.live || {};
    this.stateStore.updateComponentLive(id, { health: "deleting" });
    const restore = (error) => this.stateStore.updateComponentLive(id, { health: previous.health && previous.health !== "deleting" ? previous.health : "error", error: error?.message || null });

    const leftover = replacementName(comp.runtimeName);
    const own = await this._ownVolumes(comp, [comp.runtimeName, leftover]);
    let present;
    try {
      present = await instanceExists(provider, comp.runtimeName);
    } catch (err) {
      restore(err);
      throw new Error(`Could not confirm the state of '${comp.runtimeName}', so the component was kept: ${err.message}`);
    }
    if (present) {
      try {
        await provider.deleteInstance(comp.runtimeName);
      } catch (err) {
        if (!isProviderNotFound(err)) {
          restore(err);
          throw new Error(`The engine could not delete '${comp.runtimeName}', so the component was kept: ${err.message}`);
        }
      }
    }

    // The second copy that a reset or closePorts left when it was cut off goes too: it is the same machine.
    try {
      if (await instanceExists(provider, leftover)) await provider.deleteInstance(leftover);
    } catch (error) { this.log.warn(`'${leftover}' was not deleted`, { error: error.message }); }
    // The image that OpenPorts.js made of this one is of no use to anybody else.
    if (comp.runtimeType === "podman-container") await this.podmanProvider.deleteOwnImage?.(keptImage(id)).catch((error) => this.log.warn(`The image of '${comp.runtimeName}' was not deleted`, { error: error.message }));
    const left = await deleteVolumes(provider, own);
    await this._purgeComponentRecord(comp, scope, uid);
    if (left.length) throw Object.assign(new Error(`'${comp.name}' was deleted, but data it kept in its own volumes could not be deleted and still takes space: ${left.join(", ")}`), { code: "DATA_LEFT", gone: true });
    return true;
  }

  /** What goes with an app container besides itself (OwnVolumes.js). If the engine can't say, the deletion goes on without the later check. */
  async _ownVolumes(comp, names) {
    if (comp.runtimeType !== "podman-container") return [];
    return await ownVolumes(this.podmanProvider, names).catch((error) => {
      this.log.warn(`The volumes of '${comp.runtimeName}' are not known`, { error: error.message });
      return [];
    });
  }

  /** A component with how much data it keeps in volumes of its own, for the question before a deletion. */
  async withOwnData(comp) {
    return comp?.runtimeType === "podman-container" && !comp.box ? { ...comp, ownData: await ownDataOf(this.podmanProvider, comp.runtimeName) } : comp;
  }

  /** Remove a component's metadata + in-memory intent and announce it, without
   *  touching the engine (used by deleteComponent and the orphan reaper). */
  async _purgeComponentRecord(comp, scope, uid) {
    await this.metadataStore.deleteComponent(comp.id, scope, uid);
    this._leases.delete(comp.id);
    this.stateStore.removeComponentIntent(comp.id);
    this.eventBus.publish("component.deleted", {
      environmentId: comp.environmentId,
      workloadId: comp.workloadId,
      componentId: comp.id,
      source: "machines",
      payload: { id: comp.id, name: comp.name }
    });
  }

  async _managedComponent(id, scope, uid) {
    const component = await this.getComponent(id, scope, uid);
    if (component?.box) throw new Error("Use the Box controls for this component");
    return component;
  }

  /** A component that may be changed now: the person's own, no Box, and not being created or reset. */
  async settledComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);
    return comp;
  }

  /**
   * One change of a machine at a time: two windows would give two devices the same name, a reset would miss a folder that is being
   * shared, and a slow change would write back what another one took out.
   */
  inTurn(id, work) {
    const turn = (this._turns.get(id) || Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    this._turns.set(id, settled);
    settled.then(() => { if (this._turns.get(id) === settled) this._turns.delete(id); });
    return turn;
  }

  /** Change fields of a component's record as it is stored now. */
  async saveIntent(id, fields, scope = "user", uid) {
    const current = await this.metadataStore.getComponent(id, scope, uid);
    if (!current) throw new Error(`Component ${id} not found`);
    const saved = await this.metadataStore.saveComponent({ ...current, ...fields, updatedAt: new Date().toISOString() }, scope, uid);
    this.stateStore.setComponentIntent(saved);
    return saved;
  }

  announce(comp) {
    this.eventBus.publish("component.updated", { environmentId: comp.environmentId, workloadId: comp.workloadId, componentId: comp.id, source: "machines" });
  }

  async getComponent(id, scope = "user", uid) {
    // The in-memory state store describes the caller's user scope only. A device-scope read never populates or consults it, so a
    // device record can never be mistaken for a user record by id (and then mutated through the user's engine).
    if (scope !== "user") return await this.metadataStore.getComponent(id, scope, uid);
    const mem = this.stateStore.getComponent(id);
    if (mem?.intent) {
      return { ...mem.intent, live: mem.live };
    }
    const fromDisk = await this.metadataStore.getComponent(id, scope, uid);
    if (fromDisk) {
      this.stateStore.setComponentIntent(fromDisk);
      return fromDisk;
    }
    return null;
  }

  async listComponents(workloadId, scope = "user", uid) {
    const diskList = await this.metadataStore.listComponents(scope, uid);
    if (scope !== "user") return diskList.filter(item => !workloadId || item.workloadId === workloadId).map(item => ({ ...item, live: { health: "unknown" } }));
    for (const c of diskList) {
      this.stateStore.setComponentIntent(c);
    }

    // Dynamic live reconciliation with the engines. A provider that cannot be listed is UNKNOWN, never "empty": its components keep
    // their last observed state (flagged unknown) and nothing is reaped on the strength of a failed lookup.
    try {
      const hasIncus = diskList.some(comp => comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container");
      const shouldQueryIncus = hasIncus || (await this.incusProvider?.isDaemonRunning?.());

      if (hasIncus) {
        this.onIncusActivity?.();
      }

      const listOf = async (provider, wanted) => {
        if (!provider || !wanted) return { ok: true, list: [] };
        try {
          const list = typeof provider.listInstancesStrict === "function" ? await provider.listInstancesStrict() : await provider.listInstances();
          return { ok: true, list: list || [] };
        } catch (error) {
          this.log.debug(`Provider listing failed during reconciliation: ${error.message}`);
          return { ok: false, list: [] };
        }
      };
      const hasPodman = diskList.some(comp => comp.runtimeType === "podman-container");
      const [podman, incus] = await Promise.all([listOf(this.podmanProvider, true), listOf(this.incusProvider, shouldQueryIncus)]);
      const podmanList = podman.list;
      const incusList = incus.list;
      if (incus.ok) await this.keepDisks(incusList, diskList, uid);

      // An unsettled creation lease is released only on authoritative evidence: the instance exists and the daemon has no
      // running operation touching it. A timed-out observation never clears a lease.
      if (incus.ok) {
        for (const comp of diskList) {
          const lease = this._leases.get(comp.id);
          if (!lease?.unsettled) continue;
          const listed = (incusList || []).some(inst => inst.name === comp.runtimeName);
          const busy = listed ? await this.incusProvider.hasRunningOperation?.(comp.runtimeName).catch(() => true) : true;
          if (listed && busy === false) this._leases.delete(comp.id);
        }
      }

      // Closing the ports was cut off: bring it to an end now, not at the next Start. Half an image hides all others.
      if (podman.ok) for (const comp of diskList) {
        if (!comp.closingPorts || comp.box || this._leases.has(comp.id) || this._tidied.has(comp.id) || comp.runtimeType !== "podman-container") continue;
        this._tidied.add(comp.id);
        this.inTurn(comp.id, () => this._hasInstance(this.podmanProvider, comp)).catch((error) => this.log.warn(`'${comp.runtimeName}' stays as it is`, { code: error.code, error: error.message }));
      }

      for (const c of podmanList || []) {
        // Of two copies (settleCopies) the one with the machine's own name counts.
        const matching = diskList.find(comp => comp.runtimeName === c.name)
          || diskList.find(comp => comp.id === c.labels?.["io.appmage.component"] && !podmanList.some(other => other.name === comp.runtimeName));
        if (matching && !matching.box && !this._leases.has(matching.id)) {
          const isRunning = c.state === "running";
          this.stateStore.updateComponentLive(matching.id, {
            health: isRunning ? "running" : (c.state === "paused" ? "paused" : "stopped"),
            providerStatus: c.state,
            pid: c.id,
            openPorts: openContainerPorts(c.ports),
            portsUnfinished: matching.closingPorts === true
          }, "podman");
        }
      }

      for (const inst of incusList || []) {
        const matching = diskList.find(comp => comp.runtimeName === inst.name);
        if (matching && !matching.box && !this._leases.has(matching.id)) {
          const status = String(inst.status || "");
          this.stateStore.updateComponentLive(matching.id, {
            health: status === "Running" ? "running" : (status === "Frozen" ? "paused" : "stopped"),
            providerStatus: inst.status,
            pid: inst.state?.pid || null,
            ipv4: incusAddress(inst.state),
            openPorts: openProxyPorts(inst.expanded_devices || inst.devices),
            portsUnfinished: matching.closingPorts === true
          }, "incus");
          this.followAddress(matching.id);
        }
      }

      const transitional = comp => {
        const health = this.stateStore.components.get(comp.id)?.live?.health;
        return this._leases.has(comp.id) || health === "starting" || health === "creating" || health === "deleting";
      };
      if (!incus.ok) {
        for (const comp of diskList) {
          if ((comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") && !transitional(comp)) {
            this.stateStore.updateComponentLive(comp.id, { health: "unknown", providerStatus: "unavailable" }, "incus");
          }
        }
      }
      if (!podman.ok && hasPodman) {
        for (const comp of diskList) {
          if (!comp.box && comp.runtimeType === "podman-container" && !transitional(comp)) {
            this.stateStore.updateComponentLive(comp.id, { health: "unknown", providerStatus: "unavailable" }, "podman");
          }
        }
      }

      const orphans = [];
      for (const comp of diskList) {
        if (comp.box || transitional(comp)) continue;
        const engine = onIncus(comp) ? incus : podman;
        const there = (inst) => inst.name === comp.runtimeName || inst.name === replacementName(comp.runtimeName) || inst.labels?.["io.appmage.component"] === comp.id;
        if (!engine.ok || engine.list.some(there)) continue;
        // The list may be older than a creation or reset that has just finished, so the engine is asked about this one.
        const exists = await instanceExists(this._getProvider(comp.runtimeType), comp.runtimeName).catch(() => null);
        if (exists !== false || transitional(comp)) continue;
        const settled = Date.now() - Date.parse(comp.createdAt || 0) > 120_000;
        // A throwaway that is gone did what it is for (it was shut down, or this computer restarted): its record goes too.
        if (isThrowaway(comp) && settled) orphans.push(comp);
        // Not "stopped": there is nothing to start yet. Start tries the creation again.
        else if (comp.neverMade) this.stateStore.updateComponentLive(comp.id, { health: "error", errorCode: "NEVER_MADE", providerStatus: "Missing", pid: null }, onIncus(comp) ? "incus" : "podman");
        else if (isThrowaway(comp)) this.stateStore.updateComponentLive(comp.id, { health: "stopped", providerStatus: "Stopped", pid: null }, onIncus(comp) ? "incus" : "podman");
        else this._markDiskMissing(comp);
      }
      for (const comp of orphans) {
        this.log.info(`Removing the record of throwaway component ${comp.id} (${comp.runtimeName}); engine instance is gone`);
        await this._purgeComponentRecord(comp, scope, uid).catch(err =>
          this.log.debug(`Orphan reap failed for ${comp.id}: ${err.message}`));
      }
    } catch (err) {
      this.log.debug(`Dynamic reconciliation during listComponents: ${err.message}`);
    }

    return this.stateStore.listComponents(workloadId).map(c => ({
      ...c.intent,
      live: c.live
    }));
  }

  async execComponent(id, command, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    if (typeof provider.execInstance !== "function") {
      throw new Error(`Exec is not supported on runtime '${comp.runtimeType}'`);
    }
    return await provider.execInstance(comp.runtimeName, command);
  }

  async getComponentLogs(id, tail = 100, scope = "user", uid) {
    assertUserScope(scope);
    const comp = await this.getComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    if (typeof provider.getLogs !== "function") {
      throw Object.assign(new Error("Machines keeps no log of this kind of machine."), { code: "NO_LOG" });
    }
    return await provider.getLogs(comp.runtimeName, tail);
  }

  async updateComponentLifecycle(id, lifecyclePolicy, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    comp.lifecyclePolicy = {
      ...(comp.lifecyclePolicy || {}),
      ...lifecyclePolicy,
      ...(lifecyclePolicy.autoStart === undefined ? {} : { autoStartChosen: true })
    };

    const saved = await this.saveIntent(id, { lifecyclePolicy: comp.lifecyclePolicy }, scope, uid);

    // Apply policy to running or defined instance in provider
    let providerApplied = true;
    let providerError = null;
    try {
      if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
        const patchConfig = {};
        if (lifecyclePolicy.autoStart !== undefined) {
          patchConfig["boot.autostart"] = lifecyclePolicy.autoStart ? "true" : "false";
        }
        if (lifecyclePolicy.bootDelaySeconds !== undefined) {
          patchConfig["boot.autostart.delay"] = String(lifecyclePolicy.bootDelaySeconds);
        }
        if (lifecyclePolicy.bootPriority !== undefined) {
          patchConfig["boot.autostart.priority"] = String(lifecyclePolicy.bootPriority);
        }
        if (lifecyclePolicy.shutdownTimeoutSeconds !== undefined) {
          patchConfig["boot.host_shutdown_timeout"] = String(lifecyclePolicy.shutdownTimeoutSeconds);
        }
        await this.incusProvider.updateInstanceConfig(comp.runtimeName, patchConfig);
      } else if (comp.runtimeType === "podman-container" && lifecyclePolicy.restartPolicy) {
        await this.podmanProvider._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(comp.runtimeName)}/update`, {
          restart_policy: lifecyclePolicy.restartPolicy
        });
      }
    } catch (err) {
      providerApplied = false;
      providerError = err.message;
      this.log.warn(`Could not immediately update provider lifecycle for ${comp.runtimeName}: ${err.message}`);
    }

    this.eventBus.publish("component.updated", {
      environmentId: comp.environmentId,
      workloadId: comp.workloadId,
      componentId: id,
      source: "machines",
      payload: { component: saved }
    });

    return { ...saved, providerApplied, ...(providerError ? { providerError } : {}) };
  }

  async updateComponentHardware(id, hardware, scope = "user", uid) {
    await this.settledComponent(id, scope, uid);   // one that is being made or reset says so at once
    return this.inTurn(id, () => this._updateHardware(id, hardware, scope, uid));
  }

  async _updateHardware(id, hardware, scope, uid) {
    const comp = await this.settledComponent(id, scope, uid);

    // Asked and answered before anything is stored: a size the engine doesn't have is never shown as the machine's.
    const disk = hardware.disk ? await this.devices.largerDisk(comp, hardware.disk) : null;
    const before = HardwareSpecsSchema.parse(comp.hardware || {});
    comp.hardware = {
      ...(comp.hardware || {}),
      ...hardware,
      cpu: { ...(comp.hardware?.cpu || {}), ...(hardware.cpu || {}) },
      memory: mergeSized(comp.hardware?.memory, hardware.memory),
      disk: mergeSized(comp.hardware?.disk, disk || {}),
      gpu: { ...(comp.hardware?.gpu || {}), ...(hardware.gpu || {}) }
    };

    let diskAtNextStart = false;
    const saved = await this._saveWithinLimits({ environmentId: comp.environmentId, hardware: HardwareSpecsSchema.parse(comp.hardware), runtimeType: comp.runtimeType, id, before },
      async () => {
        if (disk) diskAtNextStart = (await this.devices.growDisk(comp, disk)).atNextStart;
        return this.saveIntent(id, { hardware: comp.hardware }, scope, uid);
      });

    // Apply hardware update to provider
    let providerApplied = true;
    let providerError = null;
    try {
      if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
        const patchConfig = {};
        if (hardware.cpu?.cores) patchConfig["limits.cpu"] = String(hardware.cpu.cores);
        if (hardware.memory?.sizeString) patchConfig["limits.memory"] = hardware.memory.sizeString;
        if (Object.keys(patchConfig).length) await this.incusProvider.updateInstanceConfig(comp.runtimeName, patchConfig);
      } else if (comp.runtimeType === "podman-container") {
        await this.podmanProvider.updateInstanceResources(comp.runtimeName, {
          cpuCores: hardware.cpu?.cores,
          memoryBytes: hardware.memory?.sizeBytes
        });
      }
    } catch (err) {
      providerApplied = false;
      providerError = err.message;
      this.log.warn(`Could not immediately update provider hardware for ${comp.runtimeName}: ${err.message}`);
    }

    this.eventBus.publish("component.updated", {
      environmentId: comp.environmentId,
      workloadId: comp.workloadId,
      componentId: id,
      source: "machines",
      payload: { component: saved }
    });

    return { ...saved, providerApplied, diskAtNextStart, ...(providerError ? { providerError } : {}) };
  }
}
