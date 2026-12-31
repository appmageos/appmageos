import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { answerWithinMs, machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesBlueprintRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List all blueprints", schema: z.object({ scope: MachineScope.optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    return await s.blueprintManager.listBlueprints(params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get blueprint by ID", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async get(params) {
    const s = await this.service();
    return await s.blueprintManager.getBlueprint(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ destinations: { blueprint: "fetch" }, permission: "system-only", description: "Save or import a blueprint", schema: z.object({ blueprint: z.record(z.any()), scope: MachineScope.optional() }) })
  async save(params) {
    const s = await this.service();
    return await s.blueprintManager.saveBlueprint(params.blueprint, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ destinations: { parameters: "fetch" }, permission: "system-only",
    description: "Apply a blueprint into an environment",
    schema: z.object({
      blueprintId: machineId,
      environmentId: machineId,
      parameters: z.record(z.any()).optional(),
      scope: MachineScope.optional(), answerWithinMs
    })
  })
  async apply(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "blueprint.apply", description: "making the machines of the blueprint" }, () => s.blueprintManager.applyBlueprint(
      params.blueprintId,
      params.environmentId,
      params.parameters || {},
      params.scope || "user",
      this.context?.uid
    ));
  }

  @rpcMethod({ permission: "system-only", check: "MachinesBlueprintRpc.list", description: "Delete a blueprint", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async delete(params) {
    const s = await this.service();
    return await s.blueprintManager.deleteBlueprint(params.id, params.scope || "user", this.context?.uid);
  }
}
