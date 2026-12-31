import crypto from "node:crypto";
import { Logger } from "@appmage/app-sdk/server";
import { assertUserScope } from "./ScopeGuard.js";
import { assertGiven, assertNoAccess } from "./MachineParts.js";
import { BlueprintSchema } from "../types/MachinesTypes.js";

/**
 * BlueprintManager — Validates and Applies Reusable Workload Blueprints
 */
export class BlueprintManager {
  constructor({ metadataStore, workloadManager, componentManager, resourceManager, eventBus }) {
    this.metadataStore = metadataStore;
    this.workloadManager = workloadManager;
    this.componentManager = componentManager;
    this.resourceManager = resourceManager;
    this.eventBus = eventBus;
    this.log = Logger.getLogger("machines-blueprint-manager");
  }

  async saveBlueprint(blueprintData, scope = "user", uid) {
    assertUserScope(scope);
    const validated = BlueprintSchema.parse(blueprintData);
    assertNoAccess(blueprintData.components);
    // What no machine of this kind can have is refused here, not kept and found missing when it is used.
    for (const spec of validated.components) assertGiven(machineOf(spec));
    return await this.metadataStore.saveBlueprint(validated, scope, uid);
  }

  async getBlueprint(id, scope = "user", uid) {
    return await this.metadataStore.getBlueprint(id, scope, uid);
  }

  async listBlueprints(scope = "user", uid) {
    return await this.metadataStore.listBlueprints(scope, uid);
  }

  async deleteBlueprint(id, scope = "user", uid) {
    assertUserScope(scope);
    return await this.metadataStore.deleteBlueprint(id, scope, uid);
  }

  /**
   * Apply a Blueprint to an Environment, transactional with rollback on error. The environment must exist, dependency names
   * must name components of the blueprint, and supplied parameters must be declared by it ({{name}} placeholders in component
   * names, image references and environment values are substituted).
   */
  async applyBlueprint(blueprintId, environmentId, customParams = {}, scope = "user", uid) {
    assertUserScope(scope);
    const blueprint = await this.getBlueprint(blueprintId, scope, uid);
    if (!blueprint) throw new Error(`Blueprint ${blueprintId} not found`);

    const environment = await this.metadataStore.getEnvironment(environmentId, scope, uid);
    if (!environment) throw new Error(`Environment ${environmentId} not found`);

    const specs = this._specsOf(blueprint, customParams);
    const names = new Set(specs.map(spec => spec.name));
    if (names.size !== specs.length) throw new Error("Blueprint component names must be unique");
    for (const spec of specs) {
      for (const dep of spec.dependsOn || []) {
        if (!names.has(dep)) throw new Error(`Blueprint dependency '${dep}' of '${spec.name}' does not name a component in this blueprint`);
      }
    }

    this.log.info(`Applying Blueprint '${blueprint.metadata.name}' to environment ${environmentId}`);

    // Create Workload
    const workload = await this.workloadManager.createWorkload({
      environmentId,
      name: blueprint.metadata.name,
      description: blueprint.metadata.description,
      blueprintId: blueprint.id
    }, scope, uid);

    const createdComponentIds = [];
    const createdResourceIds = [];
    let endUnknown = false;   // the engine may still be making one of them

    try {
      // 1. Create Resources
      for (const resSpec of blueprint.resources || []) {
        const res = await this.resourceManager.createResource({
          environmentId,
          workloadId: workload.id,
          name: resSpec.name,
          type: resSpec.type,
          ownership: "workload",
          config: resSpec.config
        }, scope, uid);
        createdResourceIds.push(res.id);
      }

      // 2. Create Components (ids are assigned up front so a dependency may be listed after its dependant)
      const nameToIdMap = new Map(specs.map(spec => [spec.name, crypto.randomUUID()]));

      for (const compSpec of specs) {
        const comp = await this.componentManager.createComponent({
          ...machineOf(compSpec),
          id: nameToIdMap.get(compSpec.name),
          environmentId,
          workloadId: workload.id,
          dependencies: (compSpec.dependsOn || []).map(depName => ({
            componentId: nameToIdMap.get(depName),
            type: "after",
            readinessCondition: "started"
          }))
        }, scope, uid);

        createdComponentIds.push(comp.id);
        endUnknown ||= Boolean(comp.endUnknown);
      }

      // Update workload references
      workload.componentIds = createdComponentIds;
      workload.resourceIds = createdResourceIds;
      await this.workloadManager.metadataStore.saveWorkload(workload, scope, uid);

      this.eventBus.publish("blueprint.applied", {
        environmentId,
        workloadId: workload.id,
        source: "machines",
        payload: {
          blueprintId: blueprint.id,
          workloadId: workload.id,
          componentsCount: createdComponentIds.length
        }
      });

      return endUnknown ? { ...workload, endUnknown } : workload;
    } catch (err) {
      this.log.error(`Blueprint application failed, rolling back workload ${workload.id}`, { error: err.message });
      // Rollback created components
      for (const cid of createdComponentIds) {
        try { await this.componentManager.deleteComponent(cid, scope, uid); } catch {}
      }
      for (const rid of createdResourceIds) {
        try { await this.resourceManager.deleteResource(rid, scope, uid); } catch {}
      }
      try { await this.workloadManager.deleteWorkload(workload.id, scope, uid); } catch {}
      throw err;
    }
  }

  /**
   * The machines that applying a blueprint makes, as ComponentManager is asked for them. The Assistant's permission check
   * judges an apply by these, so they come from the same place as the machines themselves.
   */
  async machinesOf(blueprintId, customParams = {}, scope = "user", uid) {
    const blueprint = await this.getBlueprint(blueprintId, scope, uid);
    if (!blueprint) throw new Error(`Blueprint ${blueprintId} not found`);
    return this._specsOf(blueprint, customParams).map(machineOf);
  }

  _specsOf(blueprint, customParams) {
    const params = this._resolveParameters(blueprint, customParams);
    return (blueprint.components || []).map(spec => substituteParameters(spec, params));
  }

  _resolveParameters(blueprint, supplied = {}) {
    const declared = blueprint.parameters || {};
    const unknown = Object.keys(supplied || {}).filter(key => !Object.hasOwn(declared, key));
    if (unknown.length) throw new Error(`Blueprint '${blueprint.metadata.name}' does not declare parameter(s): ${unknown.join(", ")}`);
    const values = {};
    for (const [key, spec] of Object.entries(declared)) {
      const value = Object.hasOwn(supplied || {}, key) ? supplied[key] : spec.defaultValue;
      if (value === undefined) {
        if (spec.required) throw new Error(`Blueprint parameter '${key}' is required`);
        continue;
      }
      if (typeof value !== (spec.type || "string")) throw new Error(`Blueprint parameter '${key}' must be a ${spec.type || "string"}`);
      values[key] = value;
    }
    return values;
  }
}

/** What a blueprint says about one machine, as ComponentManager.createComponent takes it. All it gives a machine is in here. */
function machineOf(spec) {
  return {
    name: spec.name,
    runtimeType: spec.runtimeType,
    source: spec.source,
    hardware: spec.hardware,
    environmentVariables: spec.environmentVariables,
    ports: (spec.ports || []).map(p => ({ host: p.hostPort ?? p.guestPort, container: p.guestPort, protocol: p.protocol || "tcp" }))
  };
}

/** Replace {{name}} placeholders in every string of a blueprint component spec. */
function substituteParameters(value, params) {
  if (typeof value === "string") return value.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu, (match, key) => (Object.hasOwn(params, key) ? String(params[key]) : match));
  if (Array.isArray(value)) return value.map(item => substituteParameters(item, params));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteParameters(item, params)]));
  return value;
}
