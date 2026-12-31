import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { WorkloadDagResolver } from "./WorkloadDagResolver.js";
import { assertUserScope } from "./ScopeGuard.js";

/**
 * WorkloadManager — Composed Systems Coordinator & Dependency Wave Dispatcher
 */
export class WorkloadManager {
  constructor({ metadataStore, stateStore, eventBus, componentManager }) {
    this.metadataStore = metadataStore;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.componentManager = componentManager;
    this.log = Logger.getLogger("machines-workload-manager");
  }

  async createWorkload(data, scope = "user", uid) {
    assertUserScope(scope);
    const workload = {
      id: data.id || crypto.randomUUID(),
      environmentId: data.environmentId,
      name: data.name,
      description: data.description || "",
      blueprintId: data.blueprintId,
      componentIds: data.componentIds || [],
      resourceIds: data.resourceIds || [],
      lifecyclePolicy: data.lifecyclePolicy || { autoStart: false, restartOnFailure: false },
      labels: data.labels || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await this.metadataStore.saveWorkload(workload, scope, uid);
    this.stateStore.setWorkloadIntent(saved);

    this.eventBus.publish("workload.created", {
      environmentId: saved.environmentId,
      workloadId: saved.id,
      source: "machines",
      payload: { workload: saved }
    });

    return saved;
  }

  async getWorkload(id, scope = "user", uid) {
    if (scope !== "user") return await this.metadataStore.getWorkload(id, scope, uid);   // never cache device records under user ids
    const mem = this.stateStore.getWorkload(id);
    if (mem?.intent) {
      return { ...mem.intent, live: mem.live };
    }
    const fromDisk = await this.metadataStore.getWorkload(id, scope, uid);
    if (fromDisk) {
      this.stateStore.setWorkloadIntent(fromDisk);
      return fromDisk;
    }
    return null;
  }

  async listWorkloads(environmentId, scope = "user", uid) {
    const diskList = await this.metadataStore.listWorkloads(scope, uid);
    if (scope !== "user") return diskList.filter(item => !environmentId || item.environmentId === environmentId).map(item => ({ ...item, live: { health: "unknown" } }));
    for (const w of diskList) {
      this.stateStore.setWorkloadIntent(w);
    }
    return this.stateStore.listWorkloads(environmentId).map(w => ({
      ...w.intent,
      live: w.live
    }));
  }

  async _lifecycleChildren(id, scope, uid) {
    const records = await this.metadataStore.listComponents(scope, uid);
    if (records.some(c => c.workloadId === id && c.box)) throw new Error("Use Box controls before changing this workload");
    return this.stateStore.listComponents(id).map(c => c.intent);
  }

  async startWorkload(id, scope = "user", uid) {
    assertUserScope(scope);
    const workload = await this.getWorkload(id, scope, uid);
    if (!workload) throw new Error(`Workload ${id} not found`);

    const childComponents = await this._lifecycleChildren(id, scope, uid);
    if (!childComponents.length) {
      this.log.info(`Workload ${id} has no components to start`);
      return true;
    }

    await this.componentManager.assertDisksPresent(childComponents);   // before anything is started
    await this.componentManager.assertReady(childComponents);

    this.log.info(`Starting Workload '${workload.name}' (${childComponents.length} components)`);
    const waves = WorkloadDagResolver.resolveWaves(childComponents);

    for (let waveIdx = 0; waveIdx < waves.length; waveIdx++) {
      const wave = waves[waveIdx];
      this.log.debug(`Starting dependency wave ${waveIdx + 1}/${waves.length} (${wave.length} components)`);
      // Start all components in this wave concurrently
      await Promise.all(wave.map(comp => this.componentManager.startComponent(comp.id, scope, uid)));
    }

    this.eventBus.publish("workload.started", {
      environmentId: workload.environmentId,
      workloadId: id,
      source: "machines",
      payload: { id, name: workload.name }
    });

    return true;
  }

  async stopWorkload(id, force = false, scope = "user", uid) {
    assertUserScope(scope);
    const workload = await this.getWorkload(id, scope, uid);
    if (!workload) throw new Error(`Workload ${id} not found`);

    const childComponents = await this._lifecycleChildren(id, scope, uid);
    if (!childComponents.length) return true;
    this.componentManager.assertStopKeepsDisk(childComponents);   // before anything is stopped

    this.log.info(`Stopping Workload '${workload.name}' in reverse dependency order`);
    const waves = WorkloadDagResolver.resolveWaves(childComponents);

    // Stop in reverse wave order
    for (let i = waves.length - 1; i >= 0; i--) {
      const wave = waves[i];
      await Promise.all(wave.map(comp => this.componentManager.stopComponent(comp.id, force, scope, uid)));
    }

    this.eventBus.publish("workload.stopped", {
      environmentId: workload.environmentId,
      workloadId: id,
      source: "machines",
      payload: { id, name: workload.name }
    });

    return true;
  }

  async restartWorkload(id, scope = "user", uid) {
    assertUserScope(scope);
    if (!await this.getWorkload(id, scope, uid)) throw new Error(`Workload ${id} not found`);
    const children = await this._lifecycleChildren(id, scope, uid);
    await this.componentManager.assertDisksPresent(children);   // before anything is stopped
    await this.componentManager.assertReady(children);
    await this.stopWorkload(id, false, scope, uid);
    return await this.startWorkload(id, scope, uid);
  }

  async deleteWorkload(id, scope = "user", uid) {
    assertUserScope(scope);
    const workload = await this.getWorkload(id, scope, uid);
    if (!workload) return false;

    const records = await this.metadataStore.listComponents(scope, uid);
    if (records.some(c => c.workloadId === id && c.box)) throw new Error("Delete Boxes before deleting their workload");
    // Stop and delete all child components
    const childComponents = this.stateStore.listComponents(id).map(c => c.intent);
    let dataLeft = null;
    for (const comp of childComponents) {
      try { await this.componentManager.deleteComponent(comp.id, scope, uid); } catch (error) {
        if (!error.gone) throw error;
        dataLeft = error;   // the machine is gone, only something it kept is not
      }
    }

    await this.metadataStore.deleteWorkload(id, scope, uid);
    this.stateStore.removeWorkloadIntent(id);

    this.eventBus.publish("workload.deleted", {
      environmentId: workload.environmentId,
      workloadId: id,
      source: "machines",
      payload: { id, name: workload.name }
    });

    if (dataLeft) throw dataLeft;
    return true;
  }

  async saveAsBlueprint(workloadId, blueprintMetadata = {}, scope = "user", uid) {
    assertUserScope(scope);
    const workload = await this.getWorkload(workloadId, scope, uid);
    if (!workload) throw new Error(`Workload ${workloadId} not found`);

    const childComponents = this.stateStore.listComponents(workloadId).map(c => c.intent);
    if (childComponents.some(c => c.box)) throw new Error("A workload with Boxes can't be saved as a blueprint");
    const nameById = new Map(childComponents.map(c => [c.id, c.name]));
    const childResources = this.stateStore.listResources(workload.environmentId)
      .filter(r => r.intent.workloadId === workloadId)
      .map(r => r.intent);

    const blueprint = {
      $schema: "https://specs.appmage.org/machines/v1/blueprint.schema.json",
      id: blueprintMetadata.id || `bp-${crypto.randomUUID().substring(0, 8)}`,
      version: blueprintMetadata.version || "1.0.0",
      metadata: {
        name: blueprintMetadata.name || `${workload.name} Blueprint`,
        description: blueprintMetadata.description || workload.description || "",
        author: blueprintMetadata.author || "AppMage User",
        category: blueprintMetadata.category || "General",
        icon: blueprintMetadata.icon || "layers"
      },
      parameters: blueprintMetadata.parameters || {},
      components: childComponents.map(c => ({
        name: c.name,
        runtimeType: c.runtimeType,
        source: c.source,
        hardware: c.hardware,
        environmentVariables: c.environmentVariables,
        ports: (c.ports || []).map(p => ({ hostPort: p.host, guestPort: p.container, protocol: p.protocol === "udp" ? "udp" : "tcp" })),
        // Blueprints reference components by name (ids are regenerated on apply); a dependency outside this workload is dropped.
        dependsOn: (c.dependencies || []).map(d => nameById.get(d.componentId)).filter(Boolean)
      })),
      resources: childResources.map(r => ({
        name: r.name,
        type: r.type,
        config: r.config
      }))
    };

    return await this.metadataStore.saveBlueprint(blueprint, scope, uid);
  }
}
