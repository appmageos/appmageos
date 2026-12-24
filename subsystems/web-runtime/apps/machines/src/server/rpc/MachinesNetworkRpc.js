import os from "node:os";
import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { networkIsolation, hostAddressesFrom } from "@appmage/app-sdk/compute";

// Isolated-egress networks (cloud-try-compute-pool.md §9.4): a managed Incus bridge whose guests reach
// the internet's web, DNS and STUN/TURN ports but never the LAN, the mesh, this host or each other.
// Reading is unprivileged. Changing one is Incus admin work, root-equivalent, so it goes the documented
// elevation chain (privilege-elevation-and-root-execution.md): an administrator token with the
// `machines.network` scope, the session agent, then Root1 MachinesNetworkIsolate under polkit
// org.appmage.machines.network with the administrator window. Never this session's Incus client.
export const NETWORK_SCOPE = "machines.network";
const networkName = z.string().regex(/^[a-z][a-z0-9-]{0,14}$/u, "lowercase letters, digits and dashes, up to 15 characters");
const cidr = z.string().max(64);
const site = z.union([z.object({ publicAddresses: z.array(cidr).min(1).max(16) }).strict(), z.object({ notApplicable: z.literal(true) }).strict()]);

export default class MachinesNetworkRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Whether a network isolates its guests exactly as its recorded policy says, and why not",
    schema: z.object({ network: networkName }) })
  async status(params) {
    const incus = (await this.appServer.getService("MachinesService")).incusProvider;
    return await networkIsolation(incus, { network: params.network, hostAddresses: hostAddressesFrom(os.networkInterfaces()) });
  }

  @rpcMethod({ permission: "system-only", risk: "privileged", check: "MachinesNetworkRpc.status",
    description: "Create or reconcile an isolated-egress network (internet web, DNS, STUN/TURN only). Administrator only",
    schema: z.object({ network: networkName, acl: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u).optional(), site,
      extraDeny: z.array(cidr).max(64).optional(), turnPorts: z.array(z.string().max(11)).max(16).optional(),
      dnsUpstreams: z.array(z.string().max(15)).min(1).max(4).optional() }) })
  async isolate(params, context) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation?.verifyElevationToken?.(context?.elevationToken, { appId: this.appId, scopes: [NETWORK_SCOPE] })) {
      throw Object.assign(new Error("Administrator elevation for Machines and the isolated-network scope is required."), { code: "ADMIN_REQUIRED" });
    }
    const root = await this.appServer.getService("Root1ClientService");
    const request = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
    return await root.run(["machines-network-isolate", JSON.stringify(request)], { timeout: 200_000, domain: "Isolated network" });
  }
}
