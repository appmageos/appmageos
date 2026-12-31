import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { assertUserScope } from "./ScopeGuard.js";

/**
 * EnvironmentManager — Logical Ownership and Boundary Manager
 */
export class EnvironmentManager {
  constructor({ metadataStore, stateStore, eventBus }) {
    this.metadataStore = metadataStore;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.log = Logger.getLogger("machines-environment-manager");
  }

  async ensureDefaultEnvironment(scope = "user", uid) {
    const existing = await this.metadataStore.listEnvironments(scope, uid);
    // The default environment is system-owned: identified by the flag, never by a user-chosen name.
    let defaultEnv = existing.find(e => e.isDefault === true);

    if (!defaultEnv) {
      this.log.info("Creating initial 'Default' environment for user");
      defaultEnv = {
        id: crypto.randomUUID(),
        name: "Default",
        description: "Default Environment for local compute workloads",
        scope,
        isDefault: true,
        workloadIds: [],
        ownedResourceIds: [],
        policies: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await this.metadataStore.saveEnvironment(defaultEnv, scope, uid);
    }

    this.stateStore.setEnvironmentIntent(defaultEnv);
    return defaultEnv;
  }

  async createEnvironment(data, scope = "user", uid) {
    assertUserScope(scope);
    const env = {
      id: data.id || crypto.randomUUID(),
      name: data.name,
      description: data.description || "",
      scope,
      isDefault: false,   // only ensureDefaultEnvironment creates the default; a caller cannot claim it
      workloadIds: data.workloadIds || [],
      ownedResourceIds: data.ownedResourceIds || [],
      policies: data.policies || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await this.metadataStore.saveEnvironment(env, scope, uid);
    this.stateStore.setEnvironmentIntent(saved);

    this.eventBus.publish("environment.created", {
      environmentId: saved.id,
      source: "machines",
      payload: { environment: saved }
    });

    return saved;
  }

  async getEnvironment(id, scope = "user", uid) {
    if (scope !== "user") return await this.metadataStore.getEnvironment(id, scope, uid);   // never cache device records under user ids
    // Check in-memory state store first, fallback to metadata
    const mem = this.stateStore.getEnvironment(id);
    if (mem?.intent) return { ...mem.intent, live: mem.live };

    const fromDisk = await this.metadataStore.getEnvironment(id, scope, uid);
    if (fromDisk) {
      this.stateStore.setEnvironmentIntent(fromDisk);
      return fromDisk;
    }
    return null;
  }

  async listEnvironments(scope = "user", uid) {
    const diskList = await this.metadataStore.listEnvironments(scope, uid);
    if (scope !== "user") return diskList.map(item => ({ ...item, live: { health: "unknown" } }));
    for (const env of diskList) {
      this.stateStore.setEnvironmentIntent(env);
    }
    return this.stateStore.listEnvironments().map(e => ({
      ...e.intent,
      live: e.live
    }));
  }

  async planDeleteEnvironment(id, scope = "user", uid) {
    const env = await this.getEnvironment(id, scope, uid);
    if (!env) throw new Error(`Environment ${id} not found`);

    const workloads = this.stateStore.listWorkloads(id);
    const components = [];
    for (const w of workloads) {
      components.push(...this.stateStore.listComponents(w.intent.id));
    }
    const resources = this.stateStore.listResources(id);

    return {
      environmentId: id,
      name: env.name,
      isDefault: env.isDefault,
      workloadsCount: workloads.length,
      componentsCount: components.length,
      resourcesCount: resources.length,
      workloads: workloads.map(w => ({ id: w.intent.id, name: w.intent.name })),
      components: components.map(c => ({ id: c.intent.id, name: c.intent.name, type: c.intent.runtimeType })),
      resources: resources.map(r => ({ id: r.intent.id, name: r.intent.name, type: r.intent.type }))
    };
  }

  async deleteEnvironment(id, scope = "user", uid) {
    assertUserScope(scope);
    const env = await this.getEnvironment(id, scope, uid);
    if (!env) return false;

    if (env.isDefault) {
      throw new Error("Cannot delete the Default environment");
    }

    // Refuse a non-empty environment (no implicit cascade): its workloads, components (engine instances) and resources would
    // otherwise be orphaned. Counts come from the metadata store, which is authoritative, not only the in-memory view.
    const [workloads, components, resources] = await Promise.all([
      this.metadataStore.listWorkloads(scope, uid),
      this.metadataStore.listComponents(scope, uid),
      this.metadataStore.listResources(scope, uid)
    ]);
    const counts = {
      workloads: workloads.filter(item => item.environmentId === id).length,
      components: components.filter(item => item.environmentId === id).length,
      resources: resources.filter(item => item.environmentId === id).length
    };
    if (counts.workloads + counts.components + counts.resources > 0) {
      throw Object.assign(
        new Error(`Environment '${env.name}' is not empty (${counts.workloads} workload(s), ${counts.components} component(s), ${counts.resources} resource(s)); delete its contents first`),
        { code: "ENVIRONMENT_NOT_EMPTY", counts }
      );
    }

    await this.metadataStore.deleteEnvironment(id, scope, uid);
    this.stateStore.removeEnvironmentIntent(id);

    this.eventBus.publish("environment.deleted", {
      environmentId: id,
      source: "machines",
      payload: { id, name: env.name }
    });

    return true;
  }

  async getEnvironmentResourceUsage(id, scope = "user", uid) {
    const env = await this.getEnvironment(id, scope, uid);
    if (!env) throw new Error(`Environment ${id} not found`);

    const workloads = this.stateStore.listWorkloads(id);
    let totalCores = 0;
    let totalMemoryBytes = 0;
    let totalDiskBytes = 0;
    let runningCount = 0;
    let totalCount = 0;

    for (const w of workloads) {
      const comps = this.stateStore.listComponents(w.intent.id);
      for (const c of comps) {
        totalCount++;
        if (c.live?.health === "running") runningCount++;
        totalCores += Number(c.intent.hardware?.cpu?.cores || 2);
        totalMemoryBytes += Number(c.intent.hardware?.memory?.sizeBytes || (2 * 1024 * 1024 * 1024));
        totalDiskBytes += Number(c.intent.hardware?.disk?.sizeBytes || (10 * 1024 * 1024 * 1024));
      }
    }

    return {
      environmentId: id,
      policies: env.policies || {},
      allocated: {
        cores: totalCores,
        memoryBytes: totalMemoryBytes,
        diskBytes: totalDiskBytes,
        totalComponents: totalCount,
        runningComponents: runningCount
      }
    };
  }

  async updateEnvironmentPolicies(id, newPolicies, scope = "user", uid) {
    assertUserScope(scope);
    const env = await this.getEnvironment(id, scope, uid);
    if (!env) throw new Error(`Environment ${id} not found`);

    env.policies = {
      ...(env.policies || {}),
      ...newPolicies,
      lifecycle: {
        ...(env.policies?.lifecycle || {}),
        ...(newPolicies.lifecycle || {})
      },
      ...(newPolicies.quotas ? { quotas: { ...(env.policies?.quotas || {}), ...newPolicies.quotas } } : {})
    };
    env.updatedAt = new Date().toISOString();

    const saved = await this.metadataStore.saveEnvironment(env, scope, uid);
    this.stateStore.setEnvironmentIntent(saved);

    this.eventBus.publish("environment.updated", {
      environmentId: id,
      source: "machines",
      payload: { environment: saved }
    });

    return saved;
  }
}
