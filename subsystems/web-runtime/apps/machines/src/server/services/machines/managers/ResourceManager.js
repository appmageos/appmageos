import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { assertUserScope } from "./ScopeGuard.js";

/**
 * ResourceManager — Tracks Supporting Resources and Ownership Boundaries
 */
export class ResourceManager {
  constructor({ metadataStore, stateStore, eventBus }) {
    this.metadataStore = metadataStore;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.log = Logger.getLogger("machines-resource-manager");
  }

  async createResource(data, scope = "user", uid) {
    assertUserScope(scope);
    const resource = {
      id: data.id || crypto.randomUUID(),
      environmentId: data.environmentId,
      workloadId: data.workloadId,
      componentId: data.componentId,
      name: data.name,
      type: data.type,
      ownership: data.ownership || "workload",
      config: data.config || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await this.metadataStore.saveResource(resource, scope, uid);
    this.stateStore.setResourceIntent(saved);

    this.eventBus.publish("resource.created", {
      environmentId: saved.environmentId,
      workloadId: saved.workloadId,
      componentId: saved.componentId,
      source: "machines",
      payload: { resource: saved }
    });

    return saved;
  }

  async getResource(id, scope = "user", uid) {
    if (scope !== "user") return await this.metadataStore.getResource(id, scope, uid);   // never cache device records under user ids
    const mem = this.stateStore.resources.get(id);
    if (mem?.intent) return { ...mem.intent, live: mem.live };

    const fromDisk = await this.metadataStore.getResource(id, scope, uid);
    if (fromDisk) {
      this.stateStore.setResourceIntent(fromDisk);
      return fromDisk;
    }
    return null;
  }

  async listResources(environmentId, scope = "user", uid) {
    const diskList = await this.metadataStore.listResources(scope, uid);
    if (scope !== "user") return diskList.filter(item => !environmentId || item.environmentId === environmentId).map(item => ({ ...item, live: { health: "unknown" } }));
    for (const r of diskList) {
      this.stateStore.setResourceIntent(r);
    }
    return this.stateStore.listResources(environmentId).map(r => ({
      ...r.intent,
      live: r.live
    }));
  }

  async deleteResource(id, scope = "user", uid) {
    assertUserScope(scope);
    const resource = await this.getResource(id, scope, uid);
    if (!resource) return false;

    if (resource.ownership === "external") {
      this.log.warn(`Refusing to delete external resource ${id} automatically`);
      return false;
    }

    await this.metadataStore.deleteResource(id, scope, uid);
    this.stateStore.removeResourceIntent(id);

    this.eventBus.publish("resource.deleted", {
      environmentId: resource.environmentId,
      workloadId: resource.workloadId,
      source: "machines",
      payload: { id, name: resource.name }
    });

    return true;
  }
}
