import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class PlatformRpc extends BaseRpc {
  static agentScope = "global";

  async service() { return this.appServer.getService("PlatformCapabilityService"); }
  @rpcMethod({ risk: "read", permission: "system-only", description: "Return static platform capabilities and dynamic operational availability.", schema: z.object({}).optional() })
  async getState() { return (await this.service()).getState(); }
  @rpcMethod({ permission: "system-only", description: "Refresh bounded local operational observations.", schema: z.object({}).optional() })
  async refresh() { return (await this.service()).refresh(); }
  // The one connectivity signal. "system-basics": every installed app may know whether it is
  // online, so it can say so; reaching a site is a separate permission (network:<site>).
  @rpcMethod({ permission: "system-basics", loginScreen: true, risk: "read",
    description: "Whether this machine can reach the internet: { state: available|degraded|blocked|unavailable|unknown, reason, captivePortalUrl (when blocked by a network sign-in page), clockSuspect, since, generation }. unknown is not offline.",
    schema: z.object({}).strict().optional() })
  async getConnectivity() { return (await this.service()).getConnectivity(); }
  @rpcMethod({ permission: "system-basics", loginScreen: true, risk: "read", agent: false,
    description: "Waits (at most 8 s) until the connectivity generation differs from since, then answers the connectivity state; without since it answers at once. The app SDK raises \"network\" from it.",
    schema: z.object({ since: z.number().int().min(0).optional(), timeoutMs: z.number().int().min(0).max(8000).optional() }).strict().optional() })
  async waitForConnectivity({ since, timeoutMs } = {}, context = {}) { return (await this.service()).waitForConnectivity({ since, timeoutMs, signal: context.signal }); }
  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Check internet reachability again now (for example after signing in to a network) and answer the connectivity state.",
    schema: z.object({}).strict().optional() })
  async refreshConnectivity() { return (await this.service()).refreshConnectivity(); }
  // The "Sign in to this network" action of the panel, its notification and the installer.
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    description: "When this network needs a sign-in (connectivity state blocked), open the Browser at its sign-in page. Answers { opened, state, url } or { opened: false, reason: not-blocked | no-sign-in-page }.",
    schema: z.object({}).strict().optional() })
  async openNetworkSignIn() { return (await this.service()).openNetworkSignIn(); }
  @rpcMethod({ risk: "read", permission: "system-only", description: "Return bounded block-device and filesystem inventory.", schema: z.object({}).optional() })
  async getDiskInventory() { return (await this.service()).getDiskInventory(); }
  @rpcMethod({ permission: "system-only", description: "Refresh bounded block-device and filesystem inventory.", schema: z.object({}).optional() })
  async refreshDiskInventory() { return (await this.service()).refreshDiskInventory(); }
}
