import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const interfaceName = z.string().regex(/^[A-Za-z0-9_.:-]{1,15}$/);
const subnet = z.string().min(3).max(64);
const policy = z.object({
  enabled: z.boolean().optional(),
  workloads: z.array(z.object({
    zone: z.enum(["container", "incus", "virtual-machine", "android", "supernet", "custom"]),
    interfaces: z.array(interfaceName).min(1).max(32),
    hostAccess: z.boolean().optional(),
    lanAccess: z.boolean().optional(),
    internetAccess: z.boolean().optional(),
  })).max(64).optional(),
  supernet: z.object({
    shareLan: z.boolean().optional(),
    exitGateway: z.boolean().optional(),
    ingressInterface: interfaceName.nullable().optional(),
    egressInterface: interfaceName.nullable().optional(),
    peerSubnets: z.array(subnet).max(64).optional(),
    lanSubnets: z.array(subnet).max(64).optional(),
  }).optional(),
  customRules: z.array(z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    type: z.enum(["port", "process"]).optional(),
    direction: z.enum(["inbound", "outbound"]).optional(),
    protocol: z.enum(["tcp", "udp", "both"]).optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    process: z.string().optional(),
    action: z.enum(["drop", "accept"]).optional(),
    enabled: z.boolean().optional(),
  // The firewall filters ports only. A rule for an application stays readable, so it can be shown and deleted, but not active.
  }).refine(rule => rule.enabled === false || (rule.type !== "process" && Number.isInteger(rule.port)), { message: "An active rule needs a port: the firewall can't block one application." })).max(128).optional(),
});

export default class FirewallRpc extends BaseRpc {
  constructor(req, appServer) { super(req, appServer); this.appId = "org.appmage.Settings"; }
  async service() { return this.appServer.getService("FirewallService"); }
  async mutate(context, operation) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["firewall.manage"] })) {
      throw new Error("Administrator elevation for this app and firewall scope is required.");
    }
    return operation();
  }
  @rpcMethod({ risk: "read", permission: "system-only", description: "The stored firewall and Supernet routing policy. enabled is what was chosen; inForce says whether the computer filters by it now (true, false, or null when that could not be read). enabled with inForce false means: not protected.",
    intents: ["is the firewall on", "which ports are open in the firewall"], schema: z.object({}).optional() })
  async getPolicy() { return (await this.service()).getPolicy(); }
  @rpcMethod({ risk: "privileged", permission: "system-only", check: "FirewallRpc.getPolicy", description: "Change the firewall: send only the parts to change. customRules (rules for single ports) and workloads (what Boxes, virtual machines and Android reach) are each replaced as a whole: read FirewallRpc.getPolicy first and send the existing entries too, with yours added, changed or left out.",
    intents: ["let a port through the firewall", "keep boxes away from my home network", "turn the firewall on"], schema: policy })
  async configure(payload, context) { return this.mutate(context, async () => (await this.service()).configure(payload)); }
  @rpcMethod({ risk: "privileged", permission: "system-only", description: "Reapply the persisted AppMage firewall generation.", schema: z.object({}).optional() })
  async apply(_payload, context) { return this.mutate(context, async () => (await this.service()).apply()); }
  @rpcMethod({ permission: "system-only", description: "Open Settings at Firewall (the button of the notice about virtual machines and Android).", schema: z.object({}).optional() })
  async openSettings() { return (await this.service()).openSettings(); }
  @rpcMethod({ risk: "read", permission: "system-only", description: "Whether this computer accepts remote logins over SSH (the OpenSSH server is enabled/running).",
    intents: ["is ssh turned on", "can somebody log in to this computer from another one"], schema: z.object({}).optional() })
  async getRemoteLogin() { return (await this.service()).getRemoteLogin(); }
  @rpcMethod({ risk: "privileged", permission: "system-only", description: "Turn remote login to this computer over SSH (the OpenSSH server) on or off. Administrator only.",
    intents: ["turn ssh on", "switch off ssh", "allow logging in from another computer"], schema: z.object({ enabled: z.boolean() }) })
  async setRemoteLogin({ enabled }, context) { return this.mutate(context, async () => (await this.service()).setRemoteLogin(enabled)); }
}
