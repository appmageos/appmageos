// The AppMage mesh on this computer, for Settings, os-cfg and the Assistant (`os-cfg mesh ...` =
// `os mesh ...`, ai/commands/cli/mesh.js). Status, peers and paths come from appmage-meshd's status
// socket; policy test asks the portal with the account sign-in. Turning the mesh on or off and
// leaving it are Settings' administrator actions (mesh.manage → session agent → Root1, spec §7.2);
// they are deliberately not os-cfg/Assistant commands.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MeshInspector } from "../mesh/MeshInspector.js";
import { MeshControl } from "../mesh/MeshControl.js";

const peerRef = z.string().min(1).max(253).describe("A peer's name, dns name or mesh address");

export default class MeshRpc extends BaseRpc {
  async inspector() {
    const account = await this.appServer.getService("AppMageAccountService");
    return new MeshInspector({ portalRpc: (method, params) => account.portalRpc(method, params) });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The mesh on this computer: state (enrolling, connected, degraded, error, disabled when the administrator turned it off, or MESH_OFF), applied map seq and policy version, own name and addresses, peer count.",
    schema: z.object({}).optional() })
  async status() { return (await this.inspector()).state(); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", check: "MeshRpc.status",
    description: "This computer's mesh peers from the applied map: name, dns name, addresses, path (direct or relayed), last handshake.",
    intents: ["which of my computers are reachable in my private network"],
    schema: z.object({}).optional() })
  async peers() { return (await this.inspector()).peers(); }

  @rpcMethod({ permission: "system-only", risk: "read", check: "MeshRpc.status",
    description: "How traffic to one mesh peer travels: direct endpoint or relay, last handshake, bytes each way.",
    schema: z.object({ peer: peerRef }) })
  async path({ peer }) { return (await this.inspector()).path(peer); }

  @rpcMethod({ permission: "system-only", risk: "read", check: "MeshRpc.status",
    description: "Ping one mesh peer over the mesh (only peers this computer has): reachable, packets, round-trip times.",
    schema: z.object({ peer: peerRef, count: z.number().int().min(1).max(10).optional() }) })
  async ping({ peer, count }) { return (await this.inspector()).ping(peer, { count }); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Explain if one machine may reach another on a port: the rule, the compiled tuple; live adds whether both applied it.",
    schema: z.object({
      from: z.string().min(1).max(253), to: z.string().min(1).max(253),
      port: z.string().regex(/^(icmp|(tcp|udp)\/\d{1,5})$/u).describe("tcp/445, udp/41700 or icmp"),
      live: z.boolean().optional(), policy: z.enum(["published", "draft"]).optional(),
    }) })
  async policyTest(args) { return (await this.inspector()).policyTest(args); }

  async control() {
    return new MeshControl({
      elevation: await this.appServer.getService("OSElevationService"),
      root: await this.appServer.getService("Root1ClientService"),
    });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "privileged", check: "MeshRpc.status",
    description: "Turn the mesh on or off on this computer (Settings, administrator). Off removes the mesh interface and its firewall rules; on brings them back from the last map.",
    intents: ["turn my private network off", "switch the mesh on"],
    schema: z.object({ enabled: z.boolean() }) })
  async setEnabled({ enabled }, context) { return (await this.control()).setEnabled(enabled, context?.elevationToken); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "destructive", check: "MeshRpc.status",
    description: "Make this computer leave the mesh (Settings, administrator): its mesh keys are wiped and the portal retires them; it joins again with new keys.",
    schema: z.object({}).optional() })
  async leave(_payload, context) { return (await this.control()).leave(context?.elevationToken); }
}
