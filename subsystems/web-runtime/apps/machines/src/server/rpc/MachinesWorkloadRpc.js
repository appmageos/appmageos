import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesWorkloadRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List workloads for an environment", schema: z.object({ environmentId: machineId.optional(), scope: MachineScope.optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    return await s.workloadManager.listWorkloads(params.environmentId, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get workload by ID", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async get(params) {
    const s = await this.service();
    return await s.workloadManager.getWorkload(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only",
    description: "Create a new workload",
    schema: z.object({
      environmentId: machineId,
      name: z.string().min(1),
      description: z.string().optional(),
      scope: MachineScope.optional()
    })
  })
  async create(params) {
    const s = await this.service();
    return await s.workloadManager.createWorkload(params, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Start a workload and its dependency waves", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async start(params) {
    const s = await this.service();
    return await s.workloadManager.startWorkload(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Stop a workload in reverse dependency order", schema: z.object({ id: machineId, force: z.boolean().optional(), scope: MachineScope.optional() }) })
  async stop(params) {
    const s = await this.service();
    return await s.workloadManager.stopWorkload(params.id, Boolean(params.force), params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Restart a workload", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async restart(params) {
    const s = await this.service();
    return await s.workloadManager.restartWorkload(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesWorkloadRpc.list", description: "Delete a workload and its components", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async delete(params) {
    const s = await this.service();
    return await s.workloadManager.deleteWorkload(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Export workload to Blueprint", schema: z.object({ id: machineId, blueprintName: z.string().optional(), scope: MachineScope.optional() }) })
  async saveAsBlueprint(params) {
    const s = await this.service();
    return await s.workloadManager.saveAsBlueprint(params.id, { name: params.blueprintName }, params.scope || "user", this.context?.uid);
  }
}
