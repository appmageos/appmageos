import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesResourceRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List supporting resources for an environment or workload",
    schema: z.object({
      environmentId: machineId.optional(),
      workloadId: machineId.optional(),
      scope: MachineScope.optional()
    }).optional()
  })
  async list(params = {}) {
    const s = await this.service();
    const envId = params.environmentId || null;
    const resources = await s.resourceManager.listResources(envId, params.scope || "user", this.context?.uid);
    if (params.workloadId) {
      return resources.filter(r => r.workloadId === params.workloadId || !r.workloadId);
    }
    return resources;
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get resource by ID",
    schema: z.object({ id: machineId, scope: MachineScope.optional() })
  })
  async get(params) {
    const s = await this.service();
    return await s.resourceManager.getResource(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ destinations: { config: "fetch" }, permission: "system-only",
    description: "Create a new resource (volume, mount, network, proxy)",
    schema: z.object({
      environmentId: machineId,
      workloadId: machineId.optional(),
      componentId: machineId.optional(),
      name: z.string().min(1),
      type: z.enum(["volume", "mount", "network", "port", "device", "gpu", "secret-reference"]),
      ownership: z.enum(["environment", "workload", "component", "external"]).optional(),
      config: z.record(z.any()).optional(),
      scope: MachineScope.optional()
    })
  })
  async create(params) {
    const s = await this.service();
    return await s.resourceManager.createResource(params, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesResourceRpc.list",
    description: "Delete a resource",
    schema: z.object({ id: machineId, scope: MachineScope.optional() })
  })
  async delete(params) {
    const s = await this.service();
    return await s.resourceManager.deleteResource(params.id, params.scope || "user", this.context?.uid);
  }
}
