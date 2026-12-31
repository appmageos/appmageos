// Isolated-egress networks for untrusted guests (cloud-try-compute-pool.md §9.4, G8). Generic: any
// workload whose guests must reach the internet but never the site's LAN, the mesh, the host or
// each other.
//
// One approved POLICY per network, compiled from its inputs (the site's public addresses or an
// explicit "not applicable", extra denies, STUN/TURN ports, DNS upstreams) and the host's own
// addresses, with a REVISION (sha256 of the canonical policy):
//   - the ACL: drop (Incus evaluates drop before allow) every never-internet range: RFC 1918,
//     loopback, link-local, CGNAT 100.64/10 (also the mesh and NetBird IPv4 range), benchmarking,
//     documentation, multicast, reserved; IPv6 ULA fc00::/7 (also the mesh ULA), link-local,
//     multicast, mapped, local NAT64; the host's addresses; the site's public addresses (hairpin
//     NAT); the extra denies. Allow web (TCP 80/443, UDP 443), DNS (53) and STUN/TURN. Nothing in.
//   - the bridge: exactly this one ACL, both default actions `reject`, IPv4 with NAT, NO IPv6,
//     no DNS records for guests (dns.mode none), and a resolver scoped to public upstreams that
//     never reads the host's /etc/hosts or resolv.conf and refuses private answers (rebinding);
//     the revision and the policy inputs are recorded on it (user.appmage.isolation.*).
//   - every guest NIC: on the network, with the same ACL and defaults on the NIC itself (Incus
//     bridge ACLs only filter between instances when set on the NIC), MAC/IPv4/IPv6 spoof filtering
//     and port isolation (guests cannot reach each other at layer 2).
// Admission (any start) compares the EFFECTIVE state Incus reports with the full approved policy,
// exactly; anything missing or different refuses. Incus's baseline rules (DHCP, DNS and router
// advertisements from the bridge) are evaluated before ACLs, so guests still get an address and the
// scoped resolver.
//
// Pure: everything takes the Incus client and the host's addresses as arguments.
import { createHash } from "node:crypto";
import { BlockList } from "node:net";

export const DEFAULT_ISOLATION_ACL = "appmage-isolated-egress";
export const ISOLATION_KEYS = Object.freeze({
  revision: "user.appmage.isolation.revision",
  policy: "user.appmage.isolation.policy",
  network: "user.appmage.isolation.network",
});

/**
 * Never-internet IPv4 ranges (RFC 6890 special-purpose, plus CGNAT which the mesh uses), and the one public
 * address where a cloud answers its own computers (Azure). Names come from the bridge, never from there.
 */
export const DENY_V4 = Object.freeze([
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
  "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "168.63.129.16/32",
]);
/**
 * Never-internet IPv6 ranges (ULA covers the mesh ULA). The IPv4-mapped range ::ffff:0:0/96 is written as the /95 around
 * it (the rest of that is reserved): Incus reads the /96 as IPv4 and then can't create the network at all.
 */
export const DENY_V6 = Object.freeze([
  "::1/128", "::fffe:0:0/95", "64:ff9b:1::/48", "100::/64", "2001:db8::/32", "fc00::/7", "fe80::/10", "ff00::/8",
]);
export const WEB_TCP_PORTS = Object.freeze(["80", "443"]);
export const WEB_UDP_PORTS = Object.freeze(["443"]);
export const DNS_PORTS = Object.freeze(["53"]);
export const DEFAULT_TURN_PORTS = Object.freeze(["3478", "5349"]);
/** Public resolvers the bridge forwards to (filtering, no LAN view). */
export const DEFAULT_DNS_UPSTREAMS = Object.freeze(["9.9.9.9", "149.112.112.112"]);

const NETWORK_NAME_RE = /^[a-z][a-z0-9-]{0,14}$/u;
const ACL_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/u;
const PORT_RE = /^(\d{1,5})(?:-(\d{1,5}))?$/u;

export class IsolationError extends Error {
  constructor(message, code = "NETWORK_NOT_ISOLATED") {
    super(message);
    this.code = code;
  }
}

/** `a.b.c.d/n` or an IPv6 `x::y/n` (a bare address is a /32 or /128), lowercased. */
export function parseCidr(value) {
  const text = String(value || "").trim();
  const [addr, bitsText, extra] = text.split("/");
  if (extra !== undefined || !addr) return null;
  const bitsOk = (max) => bitsText === undefined || (/^\d+$/u.test(bitsText) && Number(bitsText) <= max);
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(addr)) {
    if (addr.split(".").some((o) => Number(o) > 255) || !bitsOk(32)) return null;
    return { family: 4, cidr: `${addr}/${bitsText === undefined ? 32 : Number(bitsText)}` };
  }
  if (/^[0-9a-f:.]+$/iu.test(addr) && addr.includes(":") && (addr.match(/::/gu) || []).length <= 1) {
    if (!bitsOk(128)) return null;
    return { family: 6, cidr: `${addr.toLowerCase()}/${bitsText === undefined ? 128 : Number(bitsText)}` };
  }
  return null;
}

const isPublic4 = (ip) => {
  const parsed = parseCidr(ip);
  if (parsed?.family !== 4 || String(ip).includes("/")) return false;
  const [a, b] = String(ip).split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
};

function portList(ports, what) {
  const out = [];
  for (const p of ports || []) {
    const m = PORT_RE.exec(String(p).trim());
    const lo = Number(m?.[1]);
    const hi = m?.[2] !== undefined ? Number(m[2]) : lo;
    if (!m || lo < 1 || hi > 65535 || hi < lo) throw new IsolationError(`${what}: "${p}" is not a port or a port range.`, "POLICY_INVALID");
    out.push(lo === hi ? String(lo) : `${lo}-${hi}`);
  }
  return [...new Set(out)].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

const cidrs = (values, what) => [...new Set((values || []).map((v) => {
  const parsed = parseCidr(v);
  if (!parsed) throw new IsolationError(`${what}: "${v}" is not an IPv4 or IPv6 address or range.`, "POLICY_INVALID");
  return parsed.cidr;
}))].sort();

/** The host's own addresses from os.networkInterfaces() output, as /32 and /128 (no loopback). */
export function hostAddressesFrom(interfaces) {
  const out = [];
  for (const list of Object.values(interfaces || {})) {
    for (const a of list || []) {
      if (a.internal) continue;
      const family = a.family === 4 || a.family === "IPv4" ? 4 : 6;
      const parsed = parseCidr(`${String(a.address || "").split("%")[0]}/${family === 4 ? 32 : 128}`);
      if (parsed) out.push(parsed.cidr);
    }
  }
  return [...new Set(out)].sort();
}

/**
 * The policy inputs, validated and canonical (what a caller sends, what the network records).
 * `site` is REQUIRED: `{publicAddresses: [...]}` (the site's own public addresses, dropped against
 * hairpin NAT to the site's port forwards) or `{notApplicable: true}` (said explicitly). Missing:
 * the network cannot be isolated (SITE_UNDECLARED).
 */
export function policyInputs({ acl = DEFAULT_ISOLATION_ACL, site, extraDeny = [], turnPorts = DEFAULT_TURN_PORTS, dnsUpstreams = DEFAULT_DNS_UPSTREAMS } = {}) {
  if (!ACL_NAME_RE.test(String(acl))) throw new IsolationError(`"${acl}" is not a valid ACL name.`, "POLICY_INVALID");
  const undeclared = () => new IsolationError("The site's public address is not declared (give it, or say it does not apply).", "SITE_UNDECLARED");
  if (!site || typeof site !== "object") throw undeclared();
  const publicAddresses = cidrs(site.publicAddresses, "Site public address");
  if (site.notApplicable === true ? publicAddresses.length > 0 : publicAddresses.length === 0) throw undeclared();
  const upstreams = [...new Set((dnsUpstreams || []).map(String))].sort();
  if (!upstreams.length || upstreams.length > 4 || upstreams.some((u) => !isPublic4(u))) {
    throw new IsolationError("DNS upstreams must be 1 to 4 public IPv4 resolvers.", "POLICY_INVALID");
  }
  return {
    acl,
    site: site.notApplicable === true ? { notApplicable: true } : { publicAddresses },
    extraDeny: cidrs(extraDeny, "Extra deny"),
    turnPorts: portList(turnPorts, "STUN/TURN port"),
    dnsUpstreams: upstreams,
  };
}

// One list per family: in a shared one, the IPv4-mapped range would match every IPv4 address.
const NEVER = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const [family, ranges] of [["ipv4", DENY_V4], ["ipv6", DENY_V6]]) {
  for (const range of ranges) { const [net, bits] = range.split("/"); NEVER[family].addSubnet(net, Number(bits), family); }
}

/**
 * The host's addresses that no never-internet range holds already. The others add nothing to the drop list, and they come
 * and go: a bridge counts as up only while a guest runs on it, so the first guest changed the policy and the second one
 * was refused.
 */
function hostDenies(addresses) {
  return cidrs(addresses, "Host address").filter((c) => {
    const [net, bits] = c.split("/");
    const family = c.includes(":") ? "ipv6" : "ipv4";
    return bits !== (family === "ipv6" ? "128" : "32") || !NEVER[family].check(net, family);
  });
}

/** The ACL document for validated inputs and the host's addresses. Deterministic. */
export function compileIsolationAcl(inputs, hostAddresses = []) {
  const v4 = new Set(DENY_V4);
  const v6 = new Set(DENY_V6);
  for (const c of [...hostDenies(hostAddresses), ...(inputs.site.publicAddresses || []), ...inputs.extraDeny]) {
    (c.includes(":") ? v6 : v4).add(c);
  }
  const rule = (r) => ({ action: r.action, state: "enabled", description: r.description, source: "", destination: r.destination || "",
    protocol: r.protocol || "", source_port: "", destination_port: r.destination_port || "", icmp_type: "", icmp_code: "" });
  const egress = [
    rule({ action: "drop", description: "never the LAN, mesh, link-local, site or host (IPv4)", destination: [...v4].sort().join(",") }),
    rule({ action: "drop", description: "never the LAN, mesh, link-local, site or host (IPv6)", destination: [...v6].sort().join(",") }),
    rule({ action: "allow", description: "web", protocol: "tcp", destination_port: WEB_TCP_PORTS.join(",") }),
    rule({ action: "allow", description: "web over QUIC", protocol: "udp", destination_port: WEB_UDP_PORTS.join(",") }),
    rule({ action: "allow", description: "DNS", protocol: "udp", destination_port: DNS_PORTS.join(",") }),
    rule({ action: "allow", description: "DNS", protocol: "tcp", destination_port: DNS_PORTS.join(",") }),
  ];
  if (inputs.turnPorts.length) {
    egress.push(rule({ action: "allow", description: "STUN/TURN", protocol: "udp", destination_port: inputs.turnPorts.join(",") }));
    egress.push(rule({ action: "allow", description: "STUN/TURN", protocol: "tcp", destination_port: inputs.turnPorts.join(",") }));
  }
  return { name: inputs.acl, description: "AppMageOS isolated egress: internet web, DNS and STUN/TURN only; never the LAN, mesh, site or host", egress, ingress: [], config: {} };
}

/** The bridge's resolver: public upstreams only, no host files or resolv.conf, no private answers. */
export function scopedDnsmasq(upstreams) {
  return ["no-resolv", "no-hosts", "no-poll", "domain-needed", "bogus-priv", "stop-dns-rebind", ...upstreams.map((u) => `server=${u}`)].join("\n");
}

/** The network config keys the policy fixes (exact values). */
export function networkPolicyConfig(inputs) {
  return {
    "security.acls": inputs.acl,
    "security.acls.default.egress.action": "reject",
    "security.acls.default.ingress.action": "reject",
    "ipv6.address": "none",
    "ipv4.nat": "true",
    "dns.mode": "none",
    "raw.dnsmasq": scopedDnsmasq(inputs.dnsUpstreams),
  };
}

/** The keys every guest NIC on the network must hold (exact values). */
export function nicPolicy(inputs, network) {
  return {
    type: "nic",
    network,
    "security.acls": inputs.acl,
    "security.acls.default.egress.action": "reject",
    "security.acls.default.ingress.action": "reject",
    "security.mac_filtering": "true",
    "security.ipv4_filtering": "true",
    "security.ipv6_filtering": "true",
    "security.port_isolation": "true",
  };
}

export const canonical = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

/**
 * The full approved policy for `network`: inputs, ACL, bridge config, NIC shape and its revision.
 * The revision changes when anything in it does, the host's addresses included.
 */
export function isolationPolicy(network, inputsRaw, hostAddresses = []) {
  if (!NETWORK_NAME_RE.test(String(network || ""))) throw new IsolationError(`"${network}" is not a valid network name (lowercase, up to 15 characters).`, "NETWORK_INVALID");
  const inputs = policyInputs(inputsRaw);
  const acl = compileIsolationAcl(inputs, hostAddresses);
  const config = networkPolicyConfig(inputs);
  const nic = nicPolicy(inputs, network);
  const revision = createHash("sha256").update(canonical({ network, acl: { egress: acl.egress, ingress: acl.ingress }, config, nic })).digest("hex");
  return { network, inputs, acl, config, nic, revision };
}

const ruleKey = (r) => JSON.stringify(["action", "state", "source", "destination", "protocol", "source_port", "destination_port", "icmp_type", "icmp_code"]
  .map((k) => String(r?.[k] ?? (k === "state" ? "enabled" : ""))));
const rulesEqual = (a = [], b = []) => {
  const x = a.map(ruleKey).sort();
  const y = b.map(ruleKey).sort();
  return x.length === y.length && x.every((k, i) => k === y[i]);
};

/** Whether Incus's ACL says exactly what the policy's ACL says. */
export function aclMatches(current, wanted) {
  return Boolean(current) && rulesEqual(current.egress, wanted.egress) && rulesEqual(current.ingress, wanted.ingress);
}

/**
 * Why the network (Incus document) and its ACL do not hold `policy` EXACTLY, or null. Missing
 * evidence (no network, no ACL, no recorded revision) is a problem, never a pass.
 */
export function networkPolicyProblem(network, acl, policy) {
  if (!network) return "the network does not exist";
  if (network.managed === false || (network.type && network.type !== "bridge")) return "the network is not a managed bridge";
  const cfg = network.config || {};
  for (const [k, v] of Object.entries(policy.config)) if (cfg[k] !== v) return `the network's ${k} is not the approved value`;
  if (String(cfg["ipv4.address"] || "none") === "none") return "the network has no IPv4";
  if (cfg[ISOLATION_KEYS.revision] !== policy.revision) return "the network does not record the approved policy revision";
  if (!acl) return `the ${policy.acl.name} ACL does not exist`;
  if (!aclMatches(acl, policy.acl)) return `the ${policy.acl.name} ACL is not the approved policy`;
  return null;
}

/** Why an instance's EFFECTIVE (expanded, from Incus) NICs do not all hold the policy's NIC shape, or null. */
export function instanceNicProblem(instance, policy) {
  const devices = instance?.expanded_devices;
  if (!devices || typeof devices !== "object") return "the instance's effective devices are not known";
  const nics = Object.entries(devices).filter(([, d]) => d?.type === "nic");
  if (!nics.length) return "the instance has no network interface";
  for (const [key, d] of nics) {
    if (d.parent || (d.nictype && d.nictype !== "bridged")) return `interface ${key} is attached by device, not by network`;
    for (const [k, v] of Object.entries(policy.nic)) {
      if (d[k] !== v) return `interface ${key} ${k === "network" ? `is not on ${policy.network}` : `does not have ${k}=${v}`}`;
    }
  }
  return null;
}

/** Why the instance may not start under the policy (revision, network, ACL, markers, NICs), or null. */
export function admissionProblem({ network, acl, instance, policy, revision }) {
  if (!revision) return "no approved policy revision was given";
  if (revision !== policy.revision) return "the approved policy revision is not the one this host computes now";
  const net = networkPolicyProblem(network, acl, policy);
  if (net) return net;
  const cfg = instance?.config || {};
  if (cfg[ISOLATION_KEYS.network] !== policy.network || cfg[ISOLATION_KEYS.revision] !== policy.revision) return "the instance is not bound to this policy revision";
  return instanceNicProblem(instance, policy);
}

const absent = (err) => { if (err?.notFound) return null; throw err; };

/** The policy a network records (its inputs), recompiled with the host's current addresses. */
export function recordedPolicy(network, hostAddresses) {
  const raw = network?.config?.[ISOLATION_KEYS.policy];
  if (!raw) throw new IsolationError(`${network?.name || "The network"} records no isolation policy.`);
  let inputs;
  try { inputs = JSON.parse(raw); } catch { throw new IsolationError(`${network.name} records an unreadable isolation policy.`); }
  return isolationPolicy(network.name, inputs, hostAddresses);
}

/**
 * Create or reconcile the network to the approved policy: the ACL (created, or replaced when it
 * differs), the bridge (created, or its policy keys set exactly), the inputs and revision recorded.
 * Idempotent: nothing is written when Incus already matches. Returns {network, acl, revision, changed}.
 */
export async function ensureIsolatedNetwork(incus, { network, hostAddresses = [], ...inputs } = {}) {
  const policy = isolationPolicy(network, inputs, hostAddresses);
  const changed = { acl: null, network: null };
  const currentAcl = await incus.getNetworkAcl(policy.acl.name).catch(absent);
  if (!currentAcl) { await incus.createNetworkAcl(policy.acl); changed.acl = "created"; }
  else if (!aclMatches(currentAcl, policy.acl)) { await incus.updateNetworkAcl(policy.acl.name, policy.acl); changed.acl = "updated"; }

  const want = { ...policy.config, [ISOLATION_KEYS.revision]: policy.revision, [ISOLATION_KEYS.policy]: canonical(policy.inputs) };
  const current = await incus.getNetwork(network).catch(absent);
  if (!current) {
    await incus.createNetwork({ name: network, type: "bridge", description: "AppMageOS isolated egress (internet only)", config: { "ipv4.address": "auto", ...want } });
    changed.network = "created";
  } else {
    if (current.managed === false || (current.type && current.type !== "bridge")) throw new IsolationError(`${network} exists but is not a managed bridge.`, "NETWORK_INVALID");
    const patch = Object.fromEntries(Object.entries(want).filter(([k, v]) => (current.config || {})[k] !== v));
    if (Object.keys(patch).length) { await incus.updateNetworkConfig(network, patch); changed.network = "updated"; }
  }
  const problem = networkPolicyProblem(await incus.getNetwork(network), await incus.getNetworkAcl(policy.acl.name).catch(absent), policy);
  if (problem) throw new IsolationError(`${network} does not hold its policy after applying: ${problem}.`);
  return { network, acl: policy.acl.name, revision: policy.revision, changed };
}

/** The network's isolation as {isolated, revision, problem}, against the policy it records. */
export async function networkIsolation(incus, { network, hostAddresses = [] }) {
  const net = await incus.getNetwork(network).catch(absent);
  if (!net) return { network, isolated: false, revision: null, problem: "the network does not exist" };
  let policy;
  try { policy = recordedPolicy(net, hostAddresses); } catch (err) { return { network, isolated: false, revision: null, problem: err.message }; }
  const problem = networkPolicyProblem(net, await incus.getNetworkAcl(policy.acl.name).catch(absent), policy);
  return { network, acl: policy.acl.name, isolated: !problem, revision: policy.revision, problem };
}

/**
 * The gate before any start of an instance bound to an isolated network: re-read the network, its
 * ACL and the instance's effective devices from Incus and compare with the recorded policy
 * recompiled now. Throws IsolationError. `revision`, when given, must also match (the caller's
 * approved revision).
 */
export async function assertAdmission(incus, { instance: name, revision = null, hostAddresses = [], current = null }) {
  const instance = current || await incus.getInstance(name);
  const network = instance?.config?.[ISOLATION_KEYS.network];
  if (!network) throw new IsolationError(`Refusing ${name}: it is not bound to an isolated network.`);
  const net = await incus.getNetwork(network).catch(absent);
  let policy;
  try { policy = recordedPolicy(net, hostAddresses); } catch (err) { throw new IsolationError(`Refusing ${name}: ${err.message}`); }
  const problem = admissionProblem({ network: net, acl: await incus.getNetworkAcl(policy.acl.name).catch(absent), instance, policy, revision: revision || instance.config[ISOLATION_KEYS.revision] });
  if (problem) throw new IsolationError(`Refusing to start ${name}: ${problem}.`);
  return policy;
}

/**
 * Bind an instance to the network's policy: every effective NIC (read back from Incus, profile
 * devices included) set to the policy's NIC shape, the instance marked with the network and
 * revision, then the full admission check on what Incus reports. Throws IsolationError.
 */
export async function bindInstance(incus, { instance: name, network, revision, hostAddresses = [] }) {
  if (!revision) throw new IsolationError(`Refusing ${name}: no approved policy revision was given.`);
  const net = await incus.getNetwork(network).catch(absent);
  if (!net) throw new IsolationError(`Refusing ${name}: ${network} does not exist.`);
  let policy;
  try { policy = recordedPolicy(net, hostAddresses); } catch (err) { throw new IsolationError(`Refusing ${name}: ${err.message}`); }
  if (revision !== policy.revision) throw new IsolationError(`Refusing ${name}: the approved policy revision is not the one this host computes now.`);
  let instance = await incus.getInstance(name);
  const cfg = instance?.config || {};
  if (instanceNicProblem(instance, policy) || cfg[ISOLATION_KEYS.revision] !== policy.revision || cfg[ISOLATION_KEYS.network] !== network) {
    const nics = Object.entries(instance?.expanded_devices || {}).filter(([, d]) => d?.type === "nic");
    const devices = {};
    for (const [key, d] of nics.length ? nics : [["eth0", { name: "eth0" }]]) devices[key] = { ...policy.nic, name: d.name || key };
    await incus.updateInstanceConfig(name, { [ISOLATION_KEYS.network]: network, [ISOLATION_KEYS.revision]: policy.revision }, devices);
    instance = await incus.getInstance(name);
  }
  return assertAdmission(incus, { instance: name, revision, hostAddresses, current: instance });
}

/**
 * A started guest whose isolation no longer holds: cut its network first (every effective NIC
 * removed, `type: none` overriding profile NICs), then force-stop it, retried once. Returns
 * {cut, stopped}; never throws, so the caller can always report and quarantine.
 */
export async function cutInstance(incus, name, log = null) {
  const outcome = { cut: false, stopped: false };
  try {
    const instance = await incus.getInstance(name);
    const nics = Object.entries(instance?.expanded_devices || {}).filter(([, d]) => d?.type === "nic").map(([k]) => k);
    await incus.updateInstanceConfig(name, {}, Object.fromEntries(nics.map((k) => [k, { type: "none" }])));
    const after = await incus.getInstance(name);
    outcome.cut = !Object.values(after?.expanded_devices || {}).some((d) => d?.type === "nic");
  } catch (err) { log?.error?.(`isolation: could not cut the network of ${name}: ${err.message}`); }
  for (let attempt = 0; attempt < 2 && !outcome.stopped; attempt += 1) {
    try {
      await incus.stopInstance(name, true);
      outcome.stopped = String((await incus.getInstance(name))?.status || "").toLowerCase() === "stopped";
    } catch (err) { log?.error?.(`isolation: force-stop ${attempt + 1} of ${name} failed: ${err.message}`); }
  }
  return outcome;
}
