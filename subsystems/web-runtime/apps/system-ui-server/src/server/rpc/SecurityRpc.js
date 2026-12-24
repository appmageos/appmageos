import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
const id = z.string().uuid();

export default class SecurityRpc extends BaseRpc {
  constructor(req, appServer) { super(req, appServer); this.appId = "org.appmage.Settings"; }
  async service() { return this.appServer.getService("SecurityService"); }
  
  @rpcMethod({ risk: "read", permission: "system-only", description: "Get endpoint security and signature health status.", schema: z.object({}).optional() })
  async getStatus() { return (await this.service()).getStatus(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List endpoint-security events visible to the authenticated administrator.", schema: z.object({}).optional() })
  async listEvents() { return (await this.service()).list(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one endpoint-security event.", schema: z.object({ eventId: id }) })
  async getEvent({ eventId }) { return (await this.service()).get(eventId); }

  @rpcMethod({ permission: "system-only", description: "Permanently delete an endpoint-security quarantine event and threat object.", schema: z.object({ eventId: id }) })
  async deleteEvent({ eventId }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).deleteEvent(eventId);
  }

  @rpcMethod({ permission: "system-only", description: "Release a quarantined object from storage.", schema: z.object({ eventId: id }) })
  async releaseEvent({ eventId }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).releaseEvent(eventId);
  }

  @rpcMethod({ permission: "system-only", description: "Cancel an active background malware scan.", schema: z.object({ taskId: z.string().optional() }).optional() })
  async cancelScan(payload) {
    return (await this.service()).cancelScan(payload?.taskId);
  }

  @rpcMethod({ permission: "system-only", description: "Manually trigger malware signature refresh.", schema: z.object({}).optional() })
  async updateSignatures(_payload, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).updateSignatures();
  }

  @rpcMethod({ paths: { targetPath: "read" }, permission: "system-only", description: "Scan a specified path or directory for malware threats.", schema: z.object({ targetPath: z.string().optional(), scanType: z.enum(["quick", "home", "system", "custom"]).optional() }) })
  async scanTarget(payload, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).scanTarget(payload || {});
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get protected ingress points configuration.", schema: z.object({}).optional() })
  async getIngressConfig() { return (await this.service()).getIngressConfig(); }

  @rpcMethod({ permission: "system-only", description: "Set protected ingress points configuration.", schema: z.object({
    enabled: z.boolean().optional(),
    downloads: z.boolean().optional(),
    removable: z.boolean().optional(),
    cloudSync: z.boolean().optional(),
    appCenter: z.boolean().optional(),
    backupRestores: z.boolean().optional()
  }) })
  async setIngressConfig(payload, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).setIngressConfig(payload);
  }

  @rpcMethod({ permission: "system-only", description: "Scan a protected staged backup restore before release.", schema: z.object({ restoreId: id }) })
  async scanRestore({ restoreId }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).scanRestore(restoreId);
  }
}


