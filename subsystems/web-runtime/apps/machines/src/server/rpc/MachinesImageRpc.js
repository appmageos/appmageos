import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { answerWithinMs, machineId, MachineScope } from "../services/machines/types/MachinesTypes.js";

export default class MachinesImageRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List available images: { images, unread }. unread names the kinds (container, vm, system-container) whose engine did not answer, so their images are missing from the list", schema: z.object({ category: z.string().optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    return await s.imageManager.listImages(params.category || "all");
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Pull an image",
    schema: z.object({
      type: z.enum(["oci", "incus-container", "incus-vm"]),
      reference: z.string().min(1)
    })
  })
  async pull(params) {
    const s = await this.service();
    return await s.imageManager.pullImage(params.type, params.reference);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesImageRpc.list",
    description: "Delete an image",
    schema: z.object({
      type: z.enum(["oci", "incus-container", "incus-vm"]),
      id: machineId,
      answerWithinMs
    })
  })
  async delete(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "image.delete", description: "deleting the image" }, () => s.imageManager.deleteImage(params.type, params.id));
  }
}
