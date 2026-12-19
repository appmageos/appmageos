// `mesh`: the AppMage mesh network on this computer (spec §4.4.5 and §12.2), one definition
// for os-cfg and the Assistant's `os` tool (CliGroup.js). Each command is one MeshRpc call
// (src/server/rpc/MeshRpc.js). Read only in Phase 1: publishing policy and enabling the mesh come later.
import { defineCliGroup, defined, num } from "./CliGroup.js";

const peer = { args: ["peer"], argDescriptions: { peer: "A mesh peer's name, dns name or mesh address" } };

export const MESH_CLI = defineCliGroup({
  namespace: "mesh",
  rpcClass: "MeshRpc",
  description: "The AppMage mesh between my computers: status, peers, paths, ping, and why a flow is allowed or not",
  subgroups: { policy: "The account's mesh policy" },
  samples: { peer: "nas-box", from: "anna-laptop", to: "nas-box", port: "tcp/445" },
  commands: {
    status: { description: "Mesh state on this computer: connected or not, map and policy version, own name", risk: "read",
      intents: ["is the mesh connected", "mesh status", "is my private network up"], rpc: "status", params: () => ({}) },
    peers: { description: "This computer's mesh peers: names, addresses, direct or relayed, last handshake", risk: "read",
      intents: ["which machines can I reach", "list mesh peers"], rpc: "peers", params: () => ({}) },
    path: { description: "How traffic to one peer travels: direct endpoint or relay, last handshake", risk: "read", ...peer,
      intents: ["is the connection to my nas direct", "why is it relayed"], rpc: "path", params: (a) => ({ peer: a.peer }) },
    ping: { description: "Ping one mesh peer over the mesh: reachable, packets and round-trip times", risk: "read", ...peer,
      options: [{ flag: "-c, --count <n>", description: "Echo requests to send (1 to 10)", type: "number", default: 3 }],
      intents: ["can I reach my nas", "ping my desktop over the mesh"], rpc: "ping", params: (a) => defined({ peer: a.peer, count: a.count === undefined ? undefined : num(a.count) }) },
    "policy test": {
      description: "Explain why one computer may or may not reach another on a port, and whether both applied it", risk: "read",
      options: [
        { flag: "--from <machine>", description: "Source computer: name, name.member or dns name", required: true },
        { flag: "--to <machine>", description: "Destination computer", required: true },
        { flag: "--port <port>", description: "tcp/445, udp/41700 or icmp", required: true },
        { flag: "--live", description: "Also check that both computers applied this policy" },
        { flag: "--policy <which>", description: "published (default) or draft" },
      ],
      intents: ["why can't my laptop reach the nas", "explain the mesh policy for this flow"],
      rpc: "policyTest",
      params: (a) => defined({ from: a.from, to: a.to, port: a.port, live: a.live ? true : undefined, policy: a.policy || undefined }),
    },
  },
});
