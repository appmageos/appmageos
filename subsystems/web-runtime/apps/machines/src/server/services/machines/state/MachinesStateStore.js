import { Logger } from "@appmage/app-sdk/server";

/**
 * MachinesStateStore — In-Memory Normalized Dynamic State Engine
 *
 * Keeps intent (metadata) cleanly separated from dynamic provider status.
 * Evaluates composite health states dynamically for Workloads and Environments.
 */
export class MachinesStateStore {
  constructor(eventBus) {
    this.eventBus = eventBus;
    this.log = Logger.getLogger("machines-state-store");

    // In-memory collections
    this.environments = new Map(); // id -> { intent, live }
    this.workloads = new Map();    // id -> { intent, live }
    this.components = new Map();   // id -> { intent, live }
    this.resources = new Map();    // id -> { intent, live }
  }

  // --- Ingestion from Metadata Store ---

  setEnvironmentIntent(intent) {
    const existing = this.environments.get(intent.id) || {
      live: { health: "unknown", metrics: { cpuUsagePercent: 0, memoryBytes: 0 } }
    };
    this.environments.set(intent.id, { intent, live: existing.live });
    this._recomputeEnvironment(intent.id);
  }

  removeEnvironmentIntent(id) {
    this.environments.delete(id);
  }

  setWorkloadIntent(intent) {
    const existing = this.workloads.get(intent.id) || {
      live: { health: "unknown", metrics: { cpuUsagePercent: 0, memoryBytes: 0 } }
    };
    this.workloads.set(intent.id, { intent, live: existing.live });
    this._recomputeWorkload(intent.id);
  }

  removeWorkloadIntent(id) {
    this.workloads.delete(id);
  }

  setComponentIntent(intent) {
    const existing = this.components.get(intent.id) || {
      live: {
        health: "unknown",
        providerStatus: "unknown",
        pid: null,
        ipv4: null,
        ipv6: null,
        metrics: { cpuUsagePercent: 0, memoryBytes: 0 }
      }
    };
    this.components.set(intent.id, { intent, live: existing.live });
    this._recomputeWorkload(intent.workloadId);
  }

  removeComponentIntent(id) {
    const entry = this.components.get(id);
    this.components.delete(id);
    if (entry?.intent?.workloadId) {
      this._recomputeWorkload(entry.intent.workloadId);
    }
  }

  setResourceIntent(intent) {
    const existing = this.resources.get(intent.id) || { live: { bound: false } };
    this.resources.set(intent.id, { intent, live: existing.live });
  }

  removeResourceIntent(id) {
    this.resources.delete(id);
  }

  // --- Dynamic Provider State Updates ---

  updateComponentLive(componentId, partialLive, source = "machines") {
    const entry = this.components.get(componentId);
    if (!entry) return;

    const oldHealth = entry.live.health;
    // A reason that no longer holds goes with the state it explained.
    // One without a code (a start or stop that failed) stays until the next try, also while the engine says "stopped".
    const explained = entry.live.errorCode || (entry.live.error && ["starting", "stopping", "running", "paused"].includes(partialLive.health));
    const outdated = partialLive.health && explained && !("errorCode" in partialLive) ? { errorCode: null, error: null } : {};
    entry.live = { ...entry.live, ...outdated, ...partialLive };
    if (["stopped", "error", "creating"].includes(partialLive.health)) entry.live.ipv4 = null;   // it had one only while it ran

    // If health changed, publish event and recompute parent
    if (partialLive.health && partialLive.health !== oldHealth) {
      this.eventBus?.publish("component.state.changed", {
        environmentId: entry.intent.environmentId,
        workloadId: entry.intent.workloadId,
        componentId,
        source,
        payload: {
          previousHealth: oldHealth,
          currentHealth: entry.live.health,
          providerStatus: entry.live.providerStatus,
          errorCode: entry.live.errorCode || null,
          ipv4: entry.live.ipv4 || null
        }
      });
      this._recomputeWorkload(entry.intent.workloadId);
    }
  }

  // --- Aggregate Computations ---

  _recomputeWorkload(workloadId) {
    const workloadEntry = this.workloads.get(workloadId);
    if (!workloadEntry) return;

    const childComponents = Array.from(this.components.values())
      .filter(c => c.intent.workloadId === workloadId);

    if (childComponents.length === 0) {
      workloadEntry.live.health = "stopped";
      return;
    }

    const healths = childComponents.map(c => c.live.health);
    let newHealth = "unknown";

    if (healths.every(h => h === "running")) {
      newHealth = "running";
    } else if (healths.every(h => h === "stopped")) {
      newHealth = "stopped";
    } else if (healths.some(h => h === "error")) {
      newHealth = "degraded";
    } else if (healths.some(h => h === "starting" || h === "creating")) {
      newHealth = "starting";
    } else if (healths.some(h => h === "running")) {
      newHealth = "running";
    }

    if (workloadEntry.live.health !== newHealth) {
      const prev = workloadEntry.live.health;
      workloadEntry.live.health = newHealth;
      this.eventBus?.publish("workload.health.changed", {
        environmentId: workloadEntry.intent.environmentId,
        workloadId,
        source: "machines",
        payload: { previousHealth: prev, currentHealth: newHealth }
      });
      this._recomputeEnvironment(workloadEntry.intent.environmentId);
    }
  }

  _recomputeEnvironment(environmentId) {
    const envEntry = this.environments.get(environmentId);
    if (!envEntry) return;

    const childWorkloads = Array.from(this.workloads.values())
      .filter(w => w.intent.environmentId === environmentId);

    if (childWorkloads.length === 0) {
      envEntry.live.health = "stopped";
      return;
    }

    const healths = childWorkloads.map(w => w.live.health);
    let newHealth = "stopped";

    if (healths.some(h => h === "running" || h === "starting")) {
      newHealth = "running";
    } else if (healths.some(h => h === "degraded")) {
      newHealth = "degraded";
    }

    if (envEntry.live.health !== newHealth) {
      envEntry.live.health = newHealth;
      this.eventBus?.publish("environment.state.changed", {
        environmentId,
        source: "machines",
        payload: { currentHealth: newHealth }
      });
    }
  }

  // --- Inspection / Query APIs ---

  getComponent(id) {
    return this.components.get(id) || null;
  }

  getWorkload(id) {
    return this.workloads.get(id) || null;
  }

  getEnvironment(id) {
    return this.environments.get(id) || null;
  }

  listEnvironments() {
    return Array.from(this.environments.values());
  }

  listWorkloads(environmentId) {
    const all = Array.from(this.workloads.values());
    return environmentId ? all.filter(w => w.intent.environmentId === environmentId) : all;
  }

  listComponents(workloadId) {
    const all = Array.from(this.components.values());
    return workloadId ? all.filter(c => c.intent.workloadId === workloadId) : all;
  }

  listResources(environmentId) {
    const all = Array.from(this.resources.values());
    return environmentId ? all.filter(r => r.intent.environmentId === environmentId) : all;
  }

  clear() {
    this.environments.clear();
    this.workloads.clear();
    this.components.clear();
    this.resources.clear();
  }
}
