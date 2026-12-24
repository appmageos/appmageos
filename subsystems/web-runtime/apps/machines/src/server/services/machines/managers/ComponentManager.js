import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { wouldLoseDisk } from "@appmage/app-sdk/compute";
import { assertUserScope } from "./ScopeGuard.js";

/** True only for the provider's authoritative "no such instance" answer; a socket or transport failure is NOT absence. */
export function isProviderNotFound(error) {
  return error?.statusCode === 404 || error?.notFound === true;
}

const onIncus = (comp) => comp?.runtimeType === "incus-vm" || comp?.runtimeType === "incus-container";

/** Somebody chose to have this one erased when it stops. A record that is only `ephemeral` comes from an old default. */
const isThrowaway = (comp) => comp?.throwaway === true;

/** What the engine creates for a record: erased when it stops only if somebody chose a throwaway, never from an old default. */
const engineSpec = (comp) => ({ ...comp, ephemeral: isThrowaway(comp), name: comp.runtimeName });

/** Merge a size patch so the patched field wins and a stale companion (bytes vs text) cannot override it. */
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
  constructor({ metadataStore, stateStore, eventBus, incusProvider, podmanProvider, taskRunner, onIncusActivity }) {
    this.metadataStore = metadataStore;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.incusProvider = incusProvider;
    this.podmanProvider = podmanProvider;
    this.taskRunner = taskRunner || null;
    this.onIncusActivity = onIncusActivity || null;
    this.log = Logger.getLogger("machines-component-manager");
    // In-flight creation leases (not a second registry: only ids whose provider create has not authoritatively settled).
    this._leases = new Map();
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

  _makeRuntimeName(id, name) {
    const cleanName = name.toLowerCase().replace(/[^a-z0-9-]/g, "-").substring(0, 20);
    return `am-${id.substring(0, 8)}-${cleanName}`;
  }

  async createComponent(data, scope = "user", uid) {
    assertUserScope(scope);
    if (data.runtimeType === "android-box" || data.runtimeName?.startsWith("am-box-") || data.labels?.["io.appmage.box"] || data.box) throw new Error("Reserved Box identity");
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
      hardware: data.hardware || {},
      environmentVariables: data.environmentVariables || {},
      resourceIds: data.resourceIds || [],
      dependencies: data.dependencies || [],
      labels: data.labels || {},
      ports: data.ports || [],
      mounts: data.mounts || [],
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
    const saved = await this.metadataStore.saveComponent(componentIntent, scope, uid);
    this.stateStore.setComponentIntent(saved);
    this._leases.set(saved.id, { since: Date.now(), unsettled: false });   // from now until the provider create settles

    // Provision instance via provider
    const provider = this._getProvider(saved.runtimeType);
    if (saved.runtimeType === "incus-vm" || saved.runtimeType === "incus-container") {
      this.onIncusActivity?.();
    }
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

        await provider.createInstance(engineSpec(saved));
        this._leases.delete(saved.id);
        this.stateStore.updateComponentLive(saved.id, { health: "stopped" });

        if (task) {
          this.taskRunner.updateTask(task, {
            status: "completed",
            progress: 100,
            message: `Successfully provisioned ${saved.name}`,
            endTime: Date.now()
          });
          this.taskRunner.broadcastTasks();
        }

        this.eventBus.publish("component.created", {
          environmentId: saved.environmentId,
          workloadId: saved.workloadId,
          componentId: saved.id,
          source: "machines",
          payload: { component: saved }
        });
        this.eventBus.publish("component.updated", {
          componentId: saved.id,
          health: "stopped"
        });
      } catch (err) {
        if (err?.code === "OPERATION_PENDING") {
          // Observation timed out but the daemon may still be completing the create: keep the lease, report unknown, not failed.
          this._leases.set(saved.id, { since: this._leases.get(saved.id)?.since || Date.now(), unsettled: true });
          this.stateStore.updateComponentLive(saved.id, { health: "unknown", providerStatus: "creating", error: err.message });
          this.log.warn(`Creation of component ${saved.id} has not settled`, { error: err.message });
          if (task) {
            this.taskRunner.updateTask(task, { status: "running", message: "Still being created by the engine", progress: 90 });
            this.taskRunner.broadcastTasks();
          }
          return;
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
      });
      return saved;
    }

    await runProvisioning();
    return saved;
  }

  async startComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    this.stateStore.updateComponentLive(id, { health: "starting" });

    try {
      if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
        this.onIncusActivity?.();
        // An ambiguous lookup throws here: re-provisioning on a guess could duplicate or overwrite a live instance.
        const exists = await instanceExists(provider, comp.runtimeName);
        if (!exists) {
          this.log.info(`Incus instance '${comp.runtimeName}' not found in daemon (ephemeral or destroyed). Re-provisioning before start...`);
          await provider.createInstance(engineSpec(comp));
        }
      }

      await provider.startInstance(comp.runtimeName);
      this.stateStore.updateComponentLive(id, { health: "running" });
      return true;
    } catch (err) {
      this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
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
      await provider.stopInstance(comp.runtimeName, force);
      this.stateStore.updateComponentLive(id, { health: "stopped" });
      return true;
    } catch (err) {
      this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
      throw err;
    }
  }

  async restartComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    this.stateStore.updateComponentLive(id, { health: "starting" });

    try {
      if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
        const exists = await instanceExists(provider, comp.runtimeName);
        if (!exists) {
          this.log.info(`Incus instance '${comp.runtimeName}' not found in daemon. Re-provisioning before restart...`);
          await provider.createInstance(engineSpec(comp));
          await provider.startInstance(comp.runtimeName);
          this.stateStore.updateComponentLive(id, { health: "running" });
          return true;
        }
      }

      await provider.restartInstance(comp.runtimeName);
      this.stateStore.updateComponentLive(id, { health: "running" });
      return true;
    } catch (err) {
      this.stateStore.updateComponentLive(id, { health: "error", error: err.message });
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

  async resetComponent(id, scope = "user", uid) {
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    const provider = this._getProvider(comp.runtimeType);
    if (onIncus(comp)) {
      // Only a throwaway has a clean base to go back to: it is made again from its image. A kept disk is never discarded here.
      if (!isThrowaway(comp)) throw Object.assign(new Error(`'${comp.name}' keeps its disk, so it can't be reset. Nothing was changed.`), { code: "RESET_KEEPS_DISK" });
      if (await instanceExists(provider, comp.runtimeName)) await provider.deleteInstance(comp.runtimeName);
      await provider.createInstance(engineSpec(comp));
      await provider.startInstance(comp.runtimeName);
    } else if (provider.resetInstance) {
      await provider.resetInstance(comp.runtimeName);
    } else {
      await provider.stopInstance(comp.runtimeName, true).catch(() => {});
      await provider.startInstance(comp.runtimeName);
    }
    this.stateStore.updateComponentLive(id, { health: "running" });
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

    await this._purgeComponentRecord(comp, scope, uid);
    return true;
  }

  /** Remove a component's metadata + in-memory intent and announce it, without
   *  touching the engine (used by deleteComponent and the orphan reaper). */
  async _purgeComponentRecord(comp, scope, uid) {
    await this.metadataStore.deleteComponent(comp.id, scope, uid);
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

      for (const c of podmanList || []) {
        const matching = diskList.find(comp => comp.runtimeName === c.name || comp.id === c.labels?.["io.appmage.component"]);
        if (matching && !matching.box && !this._leases.has(matching.id)) {
          const isRunning = c.state === "running";
          this.stateStore.updateComponentLive(matching.id, {
            health: isRunning ? "running" : (c.state === "paused" ? "paused" : "stopped"),
            providerStatus: c.state,
            pid: c.id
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
            pid: inst.state?.pid || null
          }, "incus");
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
      for (const comp of incus.ok ? diskList : []) {
        if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
          const found = (incusList || []).some(inst => inst.name === comp.runtimeName);
          if (!found) {
            const currentLive = this.stateStore.components.get(comp.id)?.live;
            const provisioning = this._leases.has(comp.id) || currentLive?.health === "starting" || currentLive?.health === "running" || currentLive?.health === "creating";
            // An ephemeral trial VM that has vanished from the engine (browser closed, TTL, crash) with no explicit destroy job:
            // reap its record once it is clearly not still provisioning (older than 2 min) AND the engine listed successfully.
            const ageMs = Date.now() - Date.parse(comp.createdAt || 0);
            if (comp.ephemeral && !provisioning && ageMs > 120_000) {
              orphans.push(comp);
            } else if (!provisioning) {
              this.stateStore.updateComponentLive(comp.id, {
                health: "stopped",
                providerStatus: "Stopped",
                pid: null
              }, "incus");
            }
          }
        }
      }
      for (const comp of orphans) {
        this.log.info(`Reaping orphaned ephemeral component ${comp.id} (${comp.runtimeName}); engine instance is gone`);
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
      return `[Logs unavailable for runtime '${comp.runtimeType}']`;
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
      ...lifecyclePolicy
    };
    comp.updatedAt = new Date().toISOString();

    const saved = await this.metadataStore.saveComponent(comp, scope, uid);
    this.stateStore.setComponentIntent(saved);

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
    assertUserScope(scope);
    this._assertSettled(id);
    const comp = await this._managedComponent(id, scope, uid);
    if (!comp) throw new Error(`Component ${id} not found`);

    comp.hardware = {
      ...(comp.hardware || {}),
      ...hardware,
      cpu: { ...(comp.hardware?.cpu || {}), ...(hardware.cpu || {}) },
      memory: mergeSized(comp.hardware?.memory, hardware.memory),
      disk: mergeSized(comp.hardware?.disk, hardware.disk),
      gpu: { ...(comp.hardware?.gpu || {}), ...(hardware.gpu || {}) }
    };
    comp.updatedAt = new Date().toISOString();

    const saved = await this.metadataStore.saveComponent(comp, scope, uid);
    this.stateStore.setComponentIntent(saved);

    // Apply hardware update to provider
    let providerApplied = true;
    let providerError = null;
    try {
      if (comp.runtimeType === "incus-vm" || comp.runtimeType === "incus-container") {
        const patchConfig = {};
        if (hardware.cpu?.cores) patchConfig["limits.cpu"] = String(hardware.cpu.cores);
        if (hardware.memory?.sizeString) patchConfig["limits.memory"] = hardware.memory.sizeString;
        await this.incusProvider.updateInstanceConfig(comp.runtimeName, patchConfig);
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

    return { ...saved, providerApplied, ...(providerError ? { providerError } : {}) };
  }
}
