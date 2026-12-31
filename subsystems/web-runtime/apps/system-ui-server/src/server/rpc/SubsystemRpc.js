import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class SubsystemRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Settings";
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List optional OS subsystems and activation state.",
    intents: ["which optional system parts are installed"], schema: z.object({}).optional() })
  async list() {
    return (await this.appServer.getService("SubsystemService")).list({ strict: true });
  }

  @rpcMethod({ permission: "system-only", check: "SubsystemRpc.list", description: "Enable or disable an installed subsystem.",
    intents: ["turn an optional system part off"], schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), enabled: z.boolean() }) })
  async setEnabled({ id, enabled }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).setEnabled(id, enabled);
  }

  @rpcMethod({ permission: "system-only", evidence: "event", risk: "privileged", description: "Start or stop a container subsystem (needs an administrator's approval).", schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/), action: z.enum(["start", "stop"]) }) })
  async controlContainer({ id, action }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).controlContainer(id, action);
  }

  @rpcMethod({ permission: "system-only", description: "Reset subsystem user data files.", schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) }) })
  async resetUserData({ id }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).resetUserData(id);
  }

  @rpcMethod({ permission: "system-only", description: "Download and install a subsystem.",
    intents: ["install an optional system part"], schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) }) })
  async install({ id }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).install(id);
  }

  @rpcMethod({ permission: "system-only", description: "Download and update an installed subsystem.",
    intents: ["update an optional system part"], schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) }) })
  async update({ id }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).update(id);
  }

  @rpcMethod({ permission: "system-only", check: "SubsystemRpc.list", description: "Remove an installed subsystem entirely.", schema: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) }) })
  async uninstall({ id }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Administrator elevation is required.");
    }
    return (await this.appServer.getService("SubsystemService")).uninstall(id);
  }
}
