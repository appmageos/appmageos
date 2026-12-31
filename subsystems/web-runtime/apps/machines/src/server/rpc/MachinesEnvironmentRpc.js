import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { answerWithinMs, machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesEnvironmentRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List all environments for the current user", schema: z.object({ scope: MachineScope.optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    return await s.environmentManager.listEnvironments(params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get single environment by ID", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async get(params) {
    const s = await this.service();
    return await s.environmentManager.getEnvironment(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only",
    description: "Create a new environment",
    schema: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      scope: MachineScope.optional()
    })
  })
  async create(params) {
    const s = await this.service();
    return await s.environmentManager.createEnvironment(params, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Plan deletion of an environment", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async planDelete(params) {
    const s = await this.service();
    return await s.environmentManager.planDeleteEnvironment(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesEnvironmentRpc.list", description: "Delete an environment and its owned resources", schema: z.object({ id: machineId, scope: MachineScope.optional(), answerWithinMs }) })
  async delete(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "environment.delete", description: "deleting the environment" }, () => s.environmentManager.deleteEnvironment(params.id, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ destinations: { policies: "none" }, permission: "system-only",
    description: "Update environment policies. lifecycle: autoStart (start at login), bootPriority, bootDelaySeconds, for machines without a setting of their own. quotas: maxCpuCores, maxMemoryBytes, maxDiskBytes (all its machines together, 0 = no limit), allowGpuPassthrough (3D graphics); a new machine or change above them is refused.",
    schema: z.object({
      id: machineId,
      policies: z.record(z.any()),
      scope: MachineScope.optional()
    })
  })
  async updatePolicies(params) {
    const s = await this.service();
    return await s.environmentManager.updateEnvironmentPolicies(params.id, params.policies, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get aggregate resource usage for an environment",
    schema: z.object({
      id: machineId,
      scope: MachineScope.optional()
    })
  })
  async getResourceUsage(params) {
    const s = await this.service();
    return await s.environmentManager.getEnvironmentResourceUsage(params.id, params.scope || "user", this.context?.uid);
  }
}
