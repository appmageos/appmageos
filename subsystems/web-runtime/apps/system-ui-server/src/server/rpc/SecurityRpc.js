import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
const id = z.string().uuid();

export default class SecurityRpc extends BaseRpc {
  constructor(req, appServer) { super(req, appServer); this.appId = "org.appmage.Settings"; }
  async service() { return this.appServer.getService("SecurityService"); }
  
  @rpcMethod({ risk: "read", permission: "system-only", description: "Malware protection as it is: signatureCount and lastUpdated (the age of the signatures), active (a scan can run now), arrivalScanning (whether files are watched as they arrive). While arrivalScanning is false, files are checked only when somebody asks for a scan (scanTarget) or restores a backup; there are no scheduled scans. Say that instead of a plain yes.",
    intents: ["is my computer protected from viruses", "are the virus signatures up to date"], schema: z.object({}).optional() })
  async getStatus() { return (await this.service()).getStatus(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List endpoint-security events visible to the authenticated administrator.",
    intents: ["what is in quarantine", "were any viruses found"], schema: z.object({}).optional() })
  async listEvents() { return (await this.service()).list(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one endpoint-security event.", schema: z.object({ eventId: id }) })
  async getEvent({ eventId }) { return (await this.service()).get(eventId); }

  @rpcMethod({ permission: "system-only", description: "Permanently delete an endpoint-security quarantine event and threat object.",
    intents: ["delete what is in quarantine"], schema: z.object({ eventId: id }) })
  async deleteEvent({ eventId }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).deleteEvent(eventId);
  }

  @rpcMethod({ permission: "system-only", description: "Take a file out of quarantine and put it back.",
    intents: ["let it out of quarantine", "the quarantined one is safe"], schema: z.object({ eventId: id }) })
  async releaseEvent({ eventId }, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).releaseEvent(eventId);
  }

  @rpcMethod({ permission: "system-only", description: "Cancel an active background malware scan.",
    intents: ["stop the virus scan"], schema: z.object({ taskId: z.string().optional() }).optional() })
  async cancelScan(payload) {
    return (await this.service()).cancelScan(payload?.taskId);
  }

  @rpcMethod({ permission: "system-only", description: "Manually trigger malware signature refresh.",
    intents: ["update the virus signatures"], schema: z.object({}).optional() })
  async updateSignatures(_payload, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).updateSignatures();
  }

  @rpcMethod({ paths: { targetPath: "read" }, permission: "system-only", description: "Scan a specified path or directory for malware threats. Answers outcome (clean, threats, incomplete, nothing), checkedFiles, notChecked (reason, count) and summary: say the summary. Only outcome clean means that no threat was found and nothing was left out.", schema: z.object({ targetPath: z.string().optional(), scanType: z.enum(["quick", "home", "system", "custom"]).optional() }) })
  async scanTarget(payload, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["security.manage"] })) {
      throw new Error("Administrator elevation for this app and security scope is required.");
    }
    return (await this.service()).scanTarget(payload || {});
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "The stored protection settings. Files are checked when a scan is run (scanTarget).", schema: z.object({}).optional() })
  async getIngressConfig() { return (await this.service()).getIngressConfig(); }

  @rpcMethod({ permission: "system-only", description: "Change the stored protection settings. Files are checked when a scan is run (scanTarget).", schema: z.object({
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

  @rpcMethod({ permission: "system-only", risk: "privileged", description: "Scan a protected staged backup restore before release.", schema: z.object({ restoreId: id }) })
  async scanRestore({ restoreId }) {
    // Root1 decides: a restore of only the person's own data needs no administrator, any other does.
    return (await this.service()).scanRestore(restoreId);
  }
}


