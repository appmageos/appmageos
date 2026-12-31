import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class OSElevationRpc extends BaseRpc {
  static agentScope = "global";
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Return elevation capability state for the authenticated OS user.",
    schema: z.object({}).optional()
  })
  async getStatus() {
    const service = await this.appServer.getService("OSElevationService");
    return service.getStatus();
  }

  @rpcMethod({ permission: "system-only",
    risk: "privileged",
    description: "Request a scoped elevation token for a specific app/window/action scope.",
    schema: z.object({
      appId: z.string(),
      windowId: z.string().optional().nullable(),
      scopes: z.array(z.string()).optional(),
      reason: z.string().optional(),
      password: z.string().optional().nullable(),
      approvalId: z.string().max(200).optional().nullable().describe("The Assistant's request this password approves; its root commands are then the only ones it covers.")
    })
  })
  async requestElevation(payload) {
    const service = await this.appServer.getService("OSElevationService");
    return service.requestElevation(payload);
  }

  @rpcMethod({ permission: "system-only",
    description: "Revoke an active elevation token.",
    schema: z.object({
      elevationId: z.string()
    })
  })
  async revokeElevation({ elevationId }) {
    const service = await this.appServer.getService("OSElevationService");
    return { revoked: await service.revokeElevation(elevationId) };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    description: "Revoke the caller's active elevation token and update the session broker.",
    schema: z.object({ elevationToken: z.string() })
  })
  async revokeElevationToken({ elevationToken }) {
    const service = await this.appServer.getService("OSElevationService");
    return { revoked: await service.revokeElevationToken(elevationToken) };
  }

  @rpcMethod({ permission: "system-only",
    description: "Revoke every elevation grant owned by the current session user.",
    schema: z.object({}).optional()
  })
  async revokeAll() {
    const service = await this.appServer.getService("OSElevationService");
    return { revoked: await service.revokeAllForCurrentUser() };
  }
}
