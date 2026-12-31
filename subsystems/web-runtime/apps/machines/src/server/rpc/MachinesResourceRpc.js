import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { answerWithinMs, machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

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

  @rpcMethod({ risk: "read", permission: "system-only",
    intents: ["how much space do my virtual machines have", "is there room for another virtual machine"],
    description: "Read the storage that virtual machines and system containers share: size, used and free space, and how large it can be made",
    schema: z.object({}).optional()
  })
  async getStorage() {
    return await (await this.service()).storage.read();
  }

  @rpcMethod({ risk: "local-write", permission: "system-only", check: "MachinesResourceRpc.getStorage",
    intents: ["give my virtual machines more disk space", "make the storage for virtual machines larger"],
    description: "Make the storage for virtual machines and system containers larger (never smaller); refused beyond what the disk can spare",
    schema: z.object({ sizeGb: z.number().int().min(1).max(1048576), answerWithinMs })
  })
  async growStorage({ sizeGb, answerWithinMs: within }) {
    const s = await this.service();
    return await s.operationManager.answerWithin(within, { type: "storage.grow", description: "making the storage larger" }, () => s.storage.grow(`${sizeGb}GiB`));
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
