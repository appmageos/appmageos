import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * SurfaceHostRpc — Canonical Platform RPC for Embedded Native Surfaces
 *
 * Provides web-native components with zero-flash Wayfire surface slot allocation,
 * geometric synchronization, rendering suspension (tab lifecycle), and focus routing.
 */
export default class SurfaceHostRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
  }

  async getCompositor() {
    return await this.appServer.getService("AppMageCompositorService");
  }

  @rpcMethod({ permission: "system-only",
    description: "Create a new SurfaceHost slot in Wayfire",
    schema: z.object({
      slotId: z.string().optional(),
      hostViewId: z.number().int().optional(),
      x: z.number().optional().default(0),
      y: z.number().optional().default(0),
      width: z.number().positive().optional().default(640),
      height: z.number().positive().optional().default(480),
      visible: z.boolean().optional().default(true)
    })
  })
  async createSlot(params) {
    const compositor = await this.getCompositor();
    return await compositor.call("appmage/surface-host/create-slot", params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Update the geometry or visibility of an existing SurfaceHost slot",
    schema: z.object({
      slotId: z.string().min(1),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      visible: z.boolean().optional(),
      resizeWithHostX: z.boolean().optional(),
      resizeWithHostY: z.boolean().optional()
    })
  })
  async updateSlot(params) {
    const compositor = await this.getCompositor();
    return await compositor.call("appmage/surface-host/update-slot", params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Destroy a SurfaceHost slot and detach its bound surface",
    schema: z.object({
      slotId: z.string().min(1)
    })
  })
  async destroySlot(params) {
    const compositor = await this.getCompositor();
    return await compositor.call("appmage/surface-host/destroy-slot", params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Transfer Wayland keyboard focus to the surface bound to a slot",
    schema: z.object({
      slotId: z.string().min(1)
    })
  })
  async focusSlot(params) {
    const compositor = await this.getCompositor();
    return await compositor.call("appmage/surface-host/focus-slot", params);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all active SurfaceHost slots",
    schema: z.object({}).optional()
  })
  async listSlots() {
    const compositor = await this.getCompositor();
    return await compositor.call("appmage/surface-host/list-slots", {});
  }
}
