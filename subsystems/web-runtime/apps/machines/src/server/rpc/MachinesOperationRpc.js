import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesOperationRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List background operations", schema: z.object({}).optional() })
  async list() {
    const s = await this.service();
    return s.operationManager.listOperations();
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get single operation status", schema: z.object({ id: machineId }) })
  async get(params) {
    const s = await this.service();
    // Operations are kept in memory only: after a restart the engine may still be finishing one that nobody here knows.
    return s.operationManager.getOperation(params.id) || { id: params.id, status: "unknown", message: "This operation is not known (any more). Look at the machine itself before you start anything again." };
  }

  @rpcMethod({ permission: "system-only", description: "Cancel an ongoing operation", schema: z.object({ id: machineId }) })
  async cancel(params) {
    const s = await this.service();
    return s.operationManager.cancelOperation(params.id);
  }
}
