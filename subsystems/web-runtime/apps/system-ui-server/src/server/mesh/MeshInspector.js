// What `os-cfg mesh status|peers|path|ping|policy test` answer (spec §4.4.5, §7.2, P1-AC8).
// Local facts come from appmage-meshd's read-only status socket; the policy explanation comes from
// the portal (MageLink MeshRpc.policyTest, the same compiler the coordinator enforces with), with
// the account sign-in. With live, a flow whose destination is this computer is also checked
// against meshd's applied generation ("has-tuple"), which catches a node that has not converged.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { Logger, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MeshStatusClient } from "./MeshStatusClient.js";
import { meshStatusObject } from "./mesh-status-object.js";

const run = promisify(execFile);
/** Root1's published copy of the administrator's mesh switch (appmage_dbus_server/mesh.py SWITCH_FILE). */
export const MESH_SWITCH_FILE = "/var/lib/appmage/mesh-switch.json";

/** @returns {Promise<{enabled: boolean}|null>} the administrator's switch, null when there is no choice */
export async function readMeshSwitch(file = MESH_SWITCH_FILE) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return typeof value?.enabled === "boolean" ? { enabled: value.enabled } : null;
  } catch {
    return null;
  }
}
const MESH_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/u; // 100.64.0.0/10

export class MeshInspector {
  /**
   * @param {object} deps
   * @param {MeshStatusClient} [deps.status]
   * @param {(method: string, params: object) => Promise<object>} deps.portalRpc  the account's portal call
   * @param {typeof run} [deps.exec]
   */
  constructor({ status = new MeshStatusClient(), portalRpc, exec = run, readSwitch = readMeshSwitch } = {}) {
    this.status = status;
    this.readSwitch = readSwitch;
    this.portalRpc = portalRpc;
    this.exec = exec;
    this.log = Logger.getLogger("os-core", "MeshInspector");
  }

  /** The §7.6 status object (peers are asked only once this computer is enrolled). */
  async state() { return (await this.snapshot()).state; }

  /** The §7.6 object and the peers reply it was built from, in one status and one peers round trip. */
  async snapshot() {
    let status = await this.status.request({ op: "status" });
    // Turned off by the administrator, meshd is stopped: say "Off", not "Not running".
    if (status?.code === "MESH_OFF" && (await this.readSwitch())?.enabled === false) status = { ok: true, state: "disabled" };
    const peers = status?.ok !== false && status?.enrolled ? await this.status.request({ op: "peers" }) : null;
    return { state: meshStatusObject(status, peers), peers };
  }
  async peers() { return this.status.request({ op: "peers" }); }

  /** One peer by name, dns name or mesh address, from meshd's own peer list (never anything else). */
  async findPeer(ref) {
    const listed = await this.peers();
    if (listed.ok === false) return { error: listed };
    const want = String(ref || "").trim();
    const peer = (listed.peers || []).find((p) => p.name === want || p.dnsName === want || String(p.dnsName || "").startsWith(`${want}.`)
      || (p.addresses || []).some((a) => a.split("/")[0] === want));
    return peer ? { peer } : { error: { ok: false, code: "MESH_NO_SUCH_PEER", error: `${want} is not a peer of this computer on the mesh` } };
  }

  async path(ref) {
    const found = await this.findPeer(ref);
    if (found.error) return found.error;
    return this.status.request({ op: "path", nodeId: found.peer.nodeId });
  }

  /** ICMP echo to a mesh peer's address (only a peer meshd lists, only on a mesh address). */
  async ping(ref, { count = 3 } = {}) {
    const found = await this.findPeer(ref);
    if (found.error) return found.error;
    const address = (found.peer.addresses || []).map((a) => a.split("/")[0]).find((a) => MESH_V4.test(a));
    if (!address) return { ok: false, code: "MESH_NO_ADDRESS", error: `${ref} has no mesh IPv4 address` };
    const n = Math.min(Math.max(Number(count) || 3, 1), 10);
    try {
      const { stdout } = await this.exec("ping", ["-n", "-c", String(n), "-W", "2", "-I", "amesh0", address], { env: childEnvironment(), timeout: (n + 3) * 1000 });
      return { ok: true, peer: found.peer.name, address, ...parsePing(stdout) };
    } catch (error) {
      const parsed = parsePing(String(error.stdout || ""));
      return { ok: true, peer: found.peer.name, address, ...parsed, reachable: false, note: parsed.sent ? undefined : "ping could not run" };
    }
  }

  async policyTest({ from, to, port, live = false, policy = "published" }) {
    const out = await this.portalRpc("MeshRpc.policyTest", { from, to, port, live: Boolean(live), policy });
    if (!live || !out?.ok) return out;
    const self = await this.state();
    const here = self.ok !== false && [self.name, self.dnsName].filter(Boolean).some((n) => n === to || String(self.dnsName || "").startsWith(`${to}.`));
    if (!here) return out;
    const tuple = out.compiled?.inboundTuple;
    if (!tuple) return { ...out, text: `${out.text}\n  live:     this computer (${to}): nothing to check, the flow is not allowed` };
    const has = await this.status.request({ op: "has-tuple", src: tuple.src, proto: tuple.proto, ports: tuple.ports || "" });
    const local = has.ok === false ? `meshd unavailable (${has.code})` : has.present ? `tuple present in applied generation seq ${has.seq}` : `tuple MISSING from applied generation seq ${has.seq}: not converged`;
    return { ...out, localCheck: has, text: `${out.text}\n  live:     this computer (${to}): ${local}` };
  }
}

function parsePing(text) {
  const counts = /(\d+) packets transmitted, (\d+) (?:packets )?received/u.exec(text);
  const rtt = /= ([\d.]+)\/([\d.]+)\/([\d.]+)/u.exec(text);
  const sent = counts ? Number(counts[1]) : 0;
  const received = counts ? Number(counts[2]) : 0;
  return { sent, received, reachable: received > 0, ...(rtt ? { rttMs: { min: Number(rtt[1]), avg: Number(rtt[2]), max: Number(rtt[3]) } } : {}) };
}
