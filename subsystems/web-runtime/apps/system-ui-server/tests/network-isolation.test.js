// Isolated-egress networks (cloud-try-compute-pool.md §9.4, G8): the policy compiler (golden), exact
// admission (network, ACL, every effective NIC, revision), the idempotent reconcile, the per-network
// lock, the machines jobs (allow-list, audit, bind, re-check) and IncusProvider's start gate, which
// every start path goes through. Incus itself is a fake that keeps state like the REST API.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { BlockList, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeIncus } from "./helpers/fake-incus.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import { withNetworkFileLock } from "../src/server/services/machines/network-lock.js";
import CommandExecutionService, { JOB_OPERATIONS } from "../src/server/services/CommandExecutionService.js";
import { IncusProvider } from "../src/server/services/machines/providers/IncusProvider.js";
import {
  compileIsolationAcl, policyInputs, isolationPolicy, networkPolicyProblem, instanceNicProblem, admissionProblem,
  ensureIsolatedNetwork, networkIsolation, bindInstance, hostAddressesFrom, parseCidr, ISOLATION_KEYS,
  DENY_V4, DENY_V6, DEFAULT_ISOLATION_ACL,
} from "../src/server/services/machines/network-isolation.js";

const GOLDEN = new URL("./fixtures/network-isolation/acl-golden.json", import.meta.url);
const SITE = { publicAddresses: ["198.51.100.7"] };
const NA = { notApplicable: true };

const HOST = ["192.168.1.42/32", "2606:4700:abcd::42/128", "8.8.4.4/32"];

test("a trial network reaches no address of a cloud's metadata, from the one list the firewall keeps", async () => {
  const text = await readFile(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_dbus_server/firewall.py", import.meta.url), "utf8");
  const found = [...text.split("CLOUD_METADATA = (")[1].split("\n)")[0].matchAll(/\("([0-9a-f.:]+)",/gu)].map((m) => m[1]);
  assert.ok(found.length >= 8);
  // One list per family: in a shared one, the IPv4-mapped range would match every IPv4 address.
  const denied = { ipv4: new BlockList(), ipv6: new BlockList() };
  const family = (address) => (isIPv6(address) ? "ipv6" : "ipv4");
  for (const cidr of [...DENY_V4, ...DENY_V6]) { const [net, bits] = cidr.split("/"); denied[family(net)].addSubnet(net, Number(bits), family(net)); }
  assert.equal(denied.ipv4.check("1.1.1.1"), false);
  for (const address of found) assert.ok(denied[family(address)].check(address, family(address)), address);
});

test("no IPv6 range is written so that Incus reads it as IPv4 (the network could not be created)", () => {
  for (const cidr of DENY_V6) assert.doesNotMatch(cidr, /^::ffff:/u, cidr);
  const denied = new BlockList();
  for (const cidr of DENY_V6) { const [net, bits] = cidr.split("/"); denied.addSubnet(net, Number(bits), "ipv6"); }
  assert.ok(denied.check("::ffff:169.254.169.254", "ipv6"), "the IPv4-mapped range stays closed");
  assert.equal(denied.check("2606:4700::1111", "ipv6"), false);
});

test("the ACL compiler: golden output (drop every never-internet range, the site and the host; allow web, DNS, STUN/TURN)", async () => {
  const inputs = policyInputs({ site: SITE, extraDeny: ["198.51.100.99"], turnPorts: ["3478", "5349", "49152-49160"] });
  const acl = compileIsolationAcl(inputs, HOST);
  assert.deepEqual(acl, JSON.parse(await readFile(GOLDEN, "utf8")));
  const shuffled = policyInputs({ site: { publicAddresses: ["198.51.100.7/32"] }, extraDeny: ["198.51.100.99/32"], turnPorts: ["49152-49160", "5349", "3478", "3478"] });
  assert.deepEqual(compileIsolationAcl(shuffled, [...HOST].reverse()), acl, "order of input never changes the output");
  assert.equal(acl.ingress.length, 0, "nothing may connect in");
  assert.ok(acl.egress[0].destination.split(",").includes("198.51.100.7/32"), "the site's public address is dropped (hairpin NAT)");
  for (const c of [...DENY_V4, ...DENY_V6]) assert.ok(acl.egress.some((r) => r.action === "drop" && r.destination.split(",").includes(c)), c);
});

test("the policy stays the same when a bridge of this computer comes up with its first guest", async () => {
  const before = hostAddressesFrom({ eth0: [{ address: "8.8.4.4", family: "IPv4" }] });
  const during = hostAddressesFrom({ eth0: [{ address: "8.8.4.4", family: "IPv4" }], trial: [{ address: "10.78.15.1", family: "IPv4" }, { address: "fe80::1", family: "IPv6" }], podman0: [{ address: "10.88.0.1", family: "IPv4" }] });
  const incus = fakeIncus({ instances: { one: { profileDevices: { eth0: { type: "nic", network: "incusbr0" } } }, two: { profileDevices: { eth0: { type: "nic", network: "incusbr0" } } } } });
  const { revision } = await ensureIsolatedNetwork(incus, { network: "trial", hostAddresses: before, site: NA });
  await bindInstance(incus, { instance: "one", network: "trial", revision, hostAddresses: before });
  await bindInstance(incus, { instance: "two", network: "trial", revision, hostAddresses: during });
  assert.equal((await networkIsolation(incus, { network: "trial", hostAddresses: during })).isolated, true);
  const drop = (hosts) => compileIsolationAcl(policyInputs({ site: NA }), hosts).egress[0].destination.split(",");
  assert.ok(drop(during).includes("8.8.4.4/32"), "a public address of this computer is dropped");
  assert.equal(drop(during).includes("10.78.15.1/32"), false);
  assert.notEqual(isolationPolicy("trial", { site: NA }, ["8.8.8.8"]).revision, revision, "another public address changes the policy");
});

test("the site's public address is required: given, or explicitly not applicable; nothing else", () => {
  for (const site of [undefined, null, {}, { publicAddresses: [] }, { notApplicable: false }, { notApplicable: true, publicAddresses: ["198.51.100.7"] }]) {
    assert.throws(() => policyInputs({ site }), { code: "SITE_UNDECLARED" }, JSON.stringify(site));
  }
  assert.deepEqual(policyInputs({ site: NA }).site, NA);
  assert.throws(() => isolationPolicy("appmage-trial", {}), { code: "SITE_UNDECLARED" });
});

test("the compiler refuses what is not an address, a port or a public resolver", () => {
  for (const bad of ["10.0.0.0/33", "300.1.1.1", "fe80::/129", "example.com", "1.2.3.4/8/9", ""]) {
    assert.throws(() => policyInputs({ site: NA, extraDeny: [bad] }), { code: "POLICY_INVALID" }, bad);
  }
  for (const bad of ["0", "70000", "10-5", "http"]) assert.throws(() => policyInputs({ site: NA, turnPorts: [bad] }), { code: "POLICY_INVALID" }, bad);
  for (const bad of [[], ["192.168.1.1"], ["10.0.0.53"], ["1.1.1.1/32"], ["a", "b", "c", "d", "e"]]) {
    assert.throws(() => policyInputs({ site: NA, dnsUpstreams: bad }), { code: "POLICY_INVALID" }, JSON.stringify(bad));
  }
  assert.throws(() => policyInputs({ site: NA, acl: "Bad Name" }), { code: "POLICY_INVALID" });
  assert.equal(parseCidr("FD7A:AA00:6D65::/48").cidr, "fd7a:aa00:6d65::/48");
});

test("the host's own addresses come from its interfaces, not loopback", () => {
  const addrs = hostAddressesFrom({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }, { address: "::1", family: "IPv6", internal: true }],
    eth0: [{ address: "192.168.1.42", family: "IPv4", internal: false }, { address: "fe80::1%eth0", family: "IPv6", internal: false }],
    wt0: [{ address: "100.92.3.4", family: 4, internal: false }],
  });
  assert.deepEqual(addrs, ["100.92.3.4/32", "192.168.1.42/32", "fe80::1/128"]);
});

test("the policy revision binds everything: inputs, host addresses, resolver; same policy, same revision", () => {
  const base = isolationPolicy("appmage-trial", { site: SITE }, HOST);
  assert.match(base.revision, /^[0-9a-f]{64}$/u);
  assert.equal(isolationPolicy("appmage-trial", { site: { publicAddresses: ["198.51.100.7/32"] } }, [...HOST].reverse()).revision, base.revision);
  for (const other of [
    isolationPolicy("appmage-trial", { site: NA }, HOST),
    isolationPolicy("appmage-trial", { site: SITE }, [...HOST, "8.8.8.8/32"]),
    isolationPolicy("appmage-trial", { site: SITE, dnsUpstreams: ["1.1.1.1"] }, HOST),
    isolationPolicy("appmage-trial", { site: SITE, turnPorts: [] }, HOST),
    isolationPolicy("trial-2", { site: SITE }, HOST),
  ]) assert.notEqual(other.revision, base.revision);
});

/** A network and ACL that hold `policy` exactly (what ensure writes). */
function held(policy) {
  return {
    network: { name: policy.network, type: "bridge", managed: true, config: { "ipv4.address": "10.77.0.1/24", ...policy.config,
      [ISOLATION_KEYS.revision]: policy.revision, [ISOLATION_KEYS.policy]: JSON.stringify(policy.inputs) } },
    acl: structuredClone(policy.acl),
  };
}

test("network admission is exact: every bridge key, the ACL rule for rule, the revision; missing evidence refuses", () => {
  const policy = isolationPolicy("appmage-trial", { site: SITE }, HOST);
  const { network, acl } = held(policy);
  assert.equal(networkPolicyProblem(network, acl, policy), null);
  assert.match(networkPolicyProblem(null, acl, policy), /does not exist/);
  assert.match(networkPolicyProblem(network, null, policy), /ACL does not exist/);
  assert.match(networkPolicyProblem({ ...network, type: "macvlan" }, acl, policy), /managed bridge/);
  const set = (k, v) => ({ ...network, config: { ...network.config, [k]: v } });
  for (const [k, v] of [["security.acls", `${DEFAULT_ISOLATION_ACL},open-acl`], ["security.acls.default.egress.action", "allow"],
    ["security.acls.default.ingress.action", "drop"], ["ipv6.address", "fd42::1/64"], ["ipv6.address", undefined], ["dns.mode", "managed"],
    ["raw.dnsmasq", "server=192.168.1.1"], [ISOLATION_KEYS.revision, "0".repeat(64)], [ISOLATION_KEYS.revision, undefined]]) {
    assert.ok(networkPolicyProblem(set(k, v), acl, policy), `${k}=${v} must refuse`);
  }
  assert.match(networkPolicyProblem(set("ipv4.address", "none"), acl, policy), /no IPv4/);
  // Partial matches do not count: a missing host address, an extra allow, a dropped site deny, an inbound rule.
  const variants = [
    (a) => { a.egress[0].destination = a.egress[0].destination.replace(",8.8.4.4/32", ""); },
    (a) => { a.egress[0].destination = a.egress[0].destination.replace("198.51.100.7/32,", ""); },
    (a) => { a.egress.push({ ...a.egress[2], destination_port: "22" }); },
    (a) => { a.egress.pop(); },
    (a) => { a.ingress.push({ action: "allow", protocol: "tcp", destination_port: "22" }); },
    (a) => { a.egress[2].state = "disabled"; },
  ];
  for (const change of variants) {
    const loose = structuredClone(acl);
    change(loose);
    assert.match(networkPolicyProblem(network, loose, policy), /not the approved policy/u, change.toString());
  }
});

test("NIC admission reads the effective (expanded) set: every NIC on the network with the ACL, filtering and port isolation", () => {
  const policy = isolationPolicy("appmage-trial", { site: NA }, HOST);
  const good = { ...policy.nic, name: "eth0" };
  const on = (d) => ({ expanded_devices: d });
  assert.equal(instanceNicProblem(on({ eth0: good, root: { type: "disk" } }), policy), null);
  assert.match(instanceNicProblem({ devices: { eth0: good } }, policy), /effective devices are not known/);
  assert.match(instanceNicProblem(on({ root: { type: "disk" } }), policy), /no network interface/);
  assert.match(instanceNicProblem(on({ eth0: good, eth1: { type: "nic", nictype: "macvlan", parent: "enp3s0" } }), policy), /eth1/);
  assert.match(instanceNicProblem(on({ eth0: good, eth1: { ...good, network: "incusbr0" } }), policy), /eth1 is not on appmage-trial/);
  for (const k of ["security.mac_filtering", "security.ipv4_filtering", "security.ipv6_filtering", "security.port_isolation", "security.acls"]) {
    const nic = { ...good };
    delete nic[k];
    assert.match(instanceNicProblem(on({ eth0: nic }), policy), new RegExp(k.replace(/\./gu, "\\.")), k);
  }
  assert.match(instanceNicProblem(on({ eth0: { ...good, "security.acls.default.egress.action": "allow" } }), policy), /egress/);
});

test("admission needs the caller's revision to equal what this host computes now", () => {
  const policy = isolationPolicy("appmage-trial", { site: SITE }, HOST);
  const { network, acl } = held(policy);
  const instance = { config: { [ISOLATION_KEYS.network]: "appmage-trial", [ISOLATION_KEYS.revision]: policy.revision }, expanded_devices: { eth0: { ...policy.nic, name: "eth0" } } };
  assert.equal(admissionProblem({ network, acl, instance, policy, revision: policy.revision }), null);
  assert.match(admissionProblem({ network, acl, instance, policy, revision: null }), /no approved policy revision/);
  assert.match(admissionProblem({ network, acl, instance, policy, revision: "f".repeat(64) }), /not the one this host computes/);
  assert.match(admissionProblem({ network, acl, instance: { ...instance, config: {} }, policy, revision: policy.revision }), /not bound/);
});

test("ensureIsolatedNetwork creates exactly the policy once, then writes nothing; drift and loosened keys are put back", async () => {
  const incus = fakeIncus();
  const first = await ensureIsolatedNetwork(incus, { network: "appmage-trial", site: SITE, hostAddresses: HOST });
  assert.deepEqual(first.changed, { acl: "created", network: "created" });
  const policy = isolationPolicy("appmage-trial", { site: SITE }, HOST);
  assert.equal(first.revision, policy.revision);
  const cfg = incus.networks["appmage-trial"].config;
  assert.equal(cfg["ipv6.address"], "none");
  assert.equal(cfg["dns.mode"], "none");
  assert.equal(cfg["raw.dnsmasq"], "no-resolv\nno-hosts\nno-poll\ndomain-needed\nbogus-priv\nstop-dns-rebind\nserver=149.112.112.112\nserver=9.9.9.9");
  assert.equal(cfg[ISOLATION_KEYS.revision], policy.revision);
  const writes = incus.writes.length;
  const again = await ensureIsolatedNetwork(incus, { network: "appmage-trial", site: SITE, hostAddresses: [...HOST].reverse() });
  assert.deepEqual(again.changed, { acl: null, network: null });
  assert.equal(incus.writes.length, writes, "idempotent: no writes");
  cfg["security.acls.default.egress.action"] = "allow";
  incus.networks["appmage-trial"].config = { ...cfg, "security.acls": `${DEFAULT_ISOLATION_ACL},open-acl` };
  incus.acls[DEFAULT_ISOLATION_ACL].egress.pop();
  const fixed = await ensureIsolatedNetwork(incus, { network: "appmage-trial", site: SITE, hostAddresses: [...HOST, "8.8.8.8/32"] });
  assert.deepEqual(fixed.changed, { acl: "updated", network: "updated" });
  assert.equal(incus.networks["appmage-trial"].config["security.acls"], DEFAULT_ISOLATION_ACL, "exactly one ACL, ours");
  assert.ok(incus.acls[DEFAULT_ISOLATION_ACL].egress[0].destination.includes("8.8.8.8/32"));
  assert.deepEqual(await networkIsolation(incus, { network: "appmage-trial", hostAddresses: [...HOST, "8.8.8.8/32"] }),
    { network: "appmage-trial", acl: DEFAULT_ISOLATION_ACL, isolated: true, revision: fixed.revision, problem: null });
  // The host changed address since: the recorded policy no longer holds until ensured again.
  assert.equal((await networkIsolation(incus, { network: "appmage-trial", hostAddresses: HOST })).isolated, false);
  await assert.rejects(ensureIsolatedNetwork(fakeIncus({ networks: { lan0: { name: "lan0", type: "macvlan", managed: true, config: {} } } }), { network: "lan0", site: NA }), { code: "NETWORK_INVALID" });
  await assert.rejects(ensureIsolatedNetwork(fakeIncus(), { network: "Not_Valid!", site: NA }), { code: "NETWORK_INVALID" });
  await assert.rejects(ensureIsolatedNetwork(fakeIncus(), { network: "appmage-trial" }), { code: "SITE_UNDECLARED" });
});

test("bindInstance puts every effective NIC (profile ones included) on the policy and marks the revision; refuses a stale revision", async () => {
  const incus = fakeIncus({ instances: { g1: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } }, devices: { eth1: { type: "nic", network: "appmage-trial", name: "eth1" } } } } });
  const { revision } = await ensureIsolatedNetwork(incus, { network: "appmage-trial", site: NA, hostAddresses: HOST });
  await assert.rejects(bindInstance(incus, { instance: "g1", network: "appmage-trial", revision: null, hostAddresses: HOST }), { code: "NETWORK_NOT_ISOLATED" });
  await assert.rejects(bindInstance(incus, { instance: "g1", network: "appmage-trial", revision: "e".repeat(64), hostAddresses: HOST }), /computes now/);
  await bindInstance(incus, { instance: "g1", network: "appmage-trial", revision, hostAddresses: HOST });
  const { expanded_devices: d, config } = await incus.getInstance("g1");
  for (const nic of [d.eth0, d.eth1]) assert.equal(nic["security.ipv6_filtering"], "true");
  assert.equal(d.eth0["security.port_isolation"], "true");
  assert.equal(config[ISOLATION_KEYS.revision], revision);
  // An Incus that ignores the device change: refused.
  const stuck = fakeIncus({ instances: { g2: { profileDevices: { eth0: { type: "nic", network: "incusbr0" } } } } });
  const r2 = (await ensureIsolatedNetwork(stuck, { network: "appmage-trial", site: NA, hostAddresses: HOST })).revision;
  stuck.updateInstanceConfig = async () => {};
  await assert.rejects(bindInstance(stuck, { instance: "g2", network: "appmage-trial", revision: r2, hostAddresses: HOST }), { code: "NETWORK_NOT_ISOLATED" });
});

const LOCKS = await mkdtemp(join(tmpdir(), "net-locks-"));
let quarantineSeq = 0;

/** The machines job service over the fake Incus; os-cfg start goes to the same provider gate. */
function jobs(incus, { osCfg = async () => { throw new Error("no user runtime"); } } = {}) {
  const service = new CommandExecutionService({}, { incusProvider: incus });
  service._runOsCfg = osCfg;
  service._resolveUserUid = async () => 1201;
  service._hostAddresses = () => HOST;
  service.networkLockDir = LOCKS;
  service.quarantinePath = join(LOCKS, `quarantine-${++quarantineSeq}.json`);
  return service;
}

test("the machine agent runs only allow-listed operations, and audits changes without secrets", async () => {
  const svc = jobs(fakeIncus());
  const logged = [];
  svc.log = { info: (m) => logged.push(m), debug() {}, warn() {}, error() {} };
  await assert.rejects(svc.executeJob({ operation: "machines.network.delete", payload: {} }), /Unsupported or untrusted/);
  await assert.rejects(svc.executeJob({ operation: "toString", payload: {} }), /Unsupported or untrusted/);
  assert.deepEqual(logged, [], "refused before any work, not even the run line");
  assert.ok(JOB_OPERATIONS.includes("machines.network.ensure") && !JOB_OPERATIONS.includes("system.shell"));
  await svc.executeJob({ jobId: "j-1", operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA, token: "sekrit" } });
  const audit = logged.find((m) => m.startsWith("job.audit"));
  assert.equal(audit, "job.audit op=machines.network.ensure target=appmage-trial owner=- job=j-1");
  assert.ok(!logged.join("\n").includes("sekrit"));
});

test("machines.network.ensure returns the revision; a start without it, or with an old one, is refused (fail closed)", async () => {
  const incus = fakeIncus({ instances: { "am-try-1": { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const svc = jobs(incus);
  await assert.rejects(svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial" } }), { code: "SITE_UNDECLARED" });
  const ensured = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: SITE } });
  assert.match(ensured.revision, /^[0-9a-f]{64}$/u);
  const start = (extra) => svc.executeJob({ operation: "machines.instance.start", payload: { name: "am-try-1", ownerUser: "try-agent", network: "appmage-trial", ...extra } });
  await assert.rejects(start({}), { code: "NETWORK_NOT_ISOLATED" });
  await assert.rejects(start({ networkRevision: "a".repeat(64) }), { code: "NETWORK_NOT_ISOLATED" });
  await assert.rejects(start({ network: "missing-net", networkRevision: ensured.revision }), { code: "NETWORK_NOT_ISOLATED" });
  // The site deny was removed from the ACL by hand after ensure: exact admission refuses.
  incus.acls[DEFAULT_ISOLATION_ACL].egress[0].destination = incus.acls[DEFAULT_ISOLATION_ACL].egress[0].destination.replace("198.51.100.7/32,", "");
  await assert.rejects(start({ networkRevision: ensured.revision }), { code: "NETWORK_NOT_ISOLATED" });
  assert.equal(incus.writes.filter((w) => w[0] === "start").length, 0, "never started");
  const again = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: SITE } });
  assert.equal(again.revision, ensured.revision);
  assert.deepEqual(await start({ networkRevision: ensured.revision }), { ok: true, name: "am-try-1", status: "started" });
  assert.equal(incus.instances["am-try-1"].status, "Running");
});

test("both start paths: the os-cfg component start is used when it works, and the guest is bound before it", async () => {
  const incus = fakeIncus({ instances: { g3: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const order = [];
  const svc = jobs(incus, { osCfg: async (args) => { order.push(["oscfg", (await incus.getInstance("g3")).config[ISOLATION_KEYS.revision] ? "bound" : "unbound"]); await incus.startInstance(args[3]); } });
  const { revision } = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  await svc.executeJob({ operation: "machines.instance.start", payload: { name: "g3", network: "appmage-trial", networkRevision: revision } });
  assert.deepEqual(order, [["oscfg", "bound"]]);
  // An os-cfg start refused by the isolation gate is not retried on the fallback path.
  const svc2 = jobs(incus, { osCfg: async () => { throw new Error("Refusing to start g3: the network's dns.mode is not the approved value."); } });
  incus.instances.g3.status = "Stopped";
  const starts = incus.writes.filter((w) => w[0] === "start").length;
  await assert.rejects(svc2.executeJob({ operation: "machines.instance.start", payload: { name: "g3", network: "appmage-trial", networkRevision: revision } }), /Refusing/);
  assert.equal(incus.writes.filter((w) => w[0] === "start").length, starts);
});

test("a guest whose isolation changed while it started: network cut, force-stopped, ISOLATION_BREACH, host quarantined", async () => {
  const incus = fakeIncus({ instances: { g4: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const svc = jobs(incus);
  const { revision } = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  const real = incus.startInstance;
  incus.startInstance = async (n) => { await real(n); incus.networks["appmage-trial"].config["ipv6.address"] = "fd42::1/64"; };
  await assert.rejects(svc.executeJob({ operation: "machines.instance.start", payload: { name: "g4", network: "appmage-trial", networkRevision: revision } }), { code: "ISOLATION_BREACH" });
  const after = await incus.getInstance("g4");
  assert.equal(after.status, "Stopped");
  assert.ok(!Object.values(after.expanded_devices).some((d) => d.type === "nic"), "the network was cut");
  assert.ok(incus.writes.findLastIndex((w) => w[0] === "updateInstance") < incus.writes.findIndex((w) => w[0] === "stop"), "the network is cut before the stop");
  // Quarantined: no ensure, no isolated start, status says so, until resolved.
  await assert.rejects(svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } }), { code: "HOST_QUARANTINED" });
  const status = await svc.executeJob({ operation: "machines.network.status", payload: { network: "appmage-trial" } });
  assert.equal(status.quarantined, true);
  assert.deepEqual((await svc.executeJob({ operation: "machines.network.resolve", payload: {} })).resolved, ["g4"]);
  assert.equal((await svc.executeJob({ operation: "machines.network.status", payload: { network: "appmage-trial" } })).quarantined, false);
});

test("a breach whose stop fails: retried with force, still a hard error; the quarantine can't be resolved while it runs", async () => {
  const incus = fakeIncus({ instances: { g7: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const svc = jobs(incus);
  const { revision } = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  const real = incus.startInstance;
  incus.startInstance = async (n) => { await real(n); incus.networks["appmage-trial"].config["dns.mode"] = "managed"; };
  const stops = [];
  incus.stopInstance = async (n, force) => { stops.push(force); throw new Error("stop timed out"); };
  const update = incus.updateInstanceConfig.bind(incus);
  incus.updateInstanceConfig = async (n, c, d) => { if (Object.values(d).some((x) => x.type === "none")) throw new Error("hot-unplug refused"); return update(n, c, d); };
  await assert.rejects(svc.executeJob({ operation: "machines.instance.start", payload: { name: "g7", network: "appmage-trial", networkRevision: revision } }),
    (err) => err.code === "ISOLATION_BREACH" && /network cut: false, stopped: false/.test(err.message));
  assert.deepEqual(stops, [true, true], "force-stop, retried");
  const [entry] = JSON.parse(await readFile(svc.quarantinePath, "utf8"));
  assert.deepEqual([entry.instance, entry.cut, entry.stopped], ["g7", false, false]);
  await assert.rejects(svc.executeJob({ operation: "machines.network.resolve", payload: {} }), { code: "QUARANTINE_ACTIVE" });
  await assert.rejects(svc.executeJob({ operation: "machines.instance.start", payload: { name: "g7", network: "appmage-trial", networkRevision: revision } }), { code: "HOST_QUARANTINED" });
});

test("two writers across processes: Root1's helper waits for the agent's bind-then-start on the same network", async () => {
  const incus = fakeIncus({ instances: { g8: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const svc = jobs(incus);
  const { revision } = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  const events = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = incus.startInstance;
  incus.startInstance = async (n) => { events.push("agent:start"); await gate; await real(n); events.push("agent:started"); };
  const starting = svc.executeJob({ operation: "machines.instance.start", payload: { name: "g8", network: "appmage-trial", networkRevision: revision } });
  await new Promise((r) => setTimeout(r, 50));
  const { run } = await import("../src/bin/appmage-machines-network.js");
  const helperIncus = { ...incus, getNetworkAcl: async (n) => { events.push("helper:ensure"); return incus.getNetworkAcl(n); } };
  const helping = run("ensure", JSON.stringify({ network: "appmage-trial", site: { publicAddresses: ["198.51.100.7"] } }), helperIncus, { lockDir: LOCKS });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(events, ["agent:start"], "the helper waits for the kernel lock");
  release();
  await Promise.all([starting, helping]);
  assert.deepEqual(events.slice(0, 3), ["agent:start", "agent:started", "helper:ensure"]);
});

test("the network lock is a kernel lock: a second holder in another process waits, and a dead holder frees it", async () => {
  const order = [];
  let release;
  const held = withNetworkFileLock("lock-test", async () => { order.push("a"); await new Promise((r) => { release = r; }); order.push("a-done"); }, { dir: LOCKS });
  await new Promise((r) => setTimeout(r, 50));
  const second = withNetworkFileLock("lock-test", async () => { order.push("b"); }, { dir: LOCKS });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(order, ["a"]);
  release();
  await Promise.all([held, second]);
  assert.deepEqual(order, ["a", "a-done", "b"]);
  await assert.rejects(withNetworkFileLock("lock-test", async () => {}, { dir: LOCKS, flock: "/nonexistent/flock" }), { code: "LOCK_FAILED" });
  await assert.rejects(withNetworkFileLock("Bad Name", async () => {}, { dir: LOCKS }), { code: "NETWORK_INVALID" });
});

test("job authorization end to end: the agent's command channel refuses a non-allow-listed operation and reports it", async () => {
  const sent = [];
  const svc = jobs(fakeIncus());
  const agent = Object.create(AgentConnectionService.prototype);
  Object.assign(agent, {
    log: { info() {}, warn() {}, error() {}, debug() {} },
    allowedCommands: null,
    ws: { readyState: 1, send: (frame) => sent.push(JSON.parse(frame)) },
    appServer: { getService: async (n) => (n === "CommandExecutionService" ? svc : null) },
  });
  await agent._handleFrame({ type: "cmd", commandId: "c1", cmd: "execute-job", payload: { jobId: "j9", operation: "machines.network.delete", payload: { network: "appmage-trial" } } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ok, false);
  assert.match(sent[0].error, /Unsupported or untrusted remote operation/);
  await agent._handleFrame({ type: "cmd", commandId: "c2", cmd: "execute-job", payload: { jobId: "j10", operation: "machines.network.ensure", payload: { network: "appmage-trial" } } });
  assert.equal(sent[1].code, "SITE_UNDECLARED");
  assert.match(sent[1].error, /^SITE_UNDECLARED: /);
});

test("reconcile and bind-then-start never interleave on one network (per-network lock)", async () => {
  const incus = fakeIncus({ instances: { g5: { profileDevices: { eth0: { type: "nic", network: "incusbr0", name: "eth0" } } } } });
  const svc = jobs(incus);
  const { revision } = await svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  const events = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const getAcl = incus.getNetworkAcl.bind(incus);
  let held = false;
  incus.getNetworkAcl = async (n) => { if (!held) { held = true; events.push("ensure:reading"); await gate; events.push("ensure:done"); } return getAcl(n); };
  const realUpdate = incus.updateInstanceConfig.bind(incus);
  incus.updateInstanceConfig = async (...a) => { events.push("start:bind"); return realUpdate(...a); };
  const ensuring = svc.executeJob({ operation: "machines.network.ensure", payload: { network: "appmage-trial", site: NA } });
  await new Promise((r) => setTimeout(r, 5));
  const starting = svc.executeJob({ operation: "machines.instance.start", payload: { name: "g5", network: "appmage-trial", networkRevision: revision } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["ensure:reading"], "the start waits for the reconcile");
  release();
  await Promise.all([ensuring, starting]);
  assert.deepEqual(events.slice(0, 3), ["ensure:reading", "ensure:done", "start:bind"]);
});

test("a start without a network keeps today's behaviour for ordinary machines", async () => {
  const incus = fakeIncus({ instances: { vm1: { profileDevices: { eth0: { type: "nic", network: "incusbr0" } } } } });
  await jobs(incus).executeJob({ operation: "machines.instance.start", payload: { name: "vm1" } });
  assert.equal(incus.instances.vm1.status, "Running");
});

/** IncusProvider over a fake REST: the one gate every start path (agent job, os-cfg component, restart) reaches. */
function provider(state) {
  const p = new IncusProvider({ socketPath: "/nonexistent" });
  const requests = [];
  p._request = async (method, path) => {
    requests.push(`${method} ${path}`);
    const m = /^\/1\.0\/(instances|networks|network-acls)\/([^/]+)(\/state)?$/u.exec(path);
    if (method === "GET" && m) {
      const doc = state[m[1]][decodeURIComponent(m[2])];
      if (!doc) throw Object.assign(new Error("not found"), { notFound: true, statusCode: 404 });
      return structuredClone(doc);
    }
    if (method === "PUT" && m?.[3]) return {};
    throw new Error(`unexpected ${method} ${path}`);
  };
  p.getNetwork = async (n) => p._request("GET", `/1.0/networks/${n}`);
  p.getNetworkAcl = async (n) => p._request("GET", `/1.0/network-acls/${n}`);
  return { p, requests };
}

test("IncusProvider refuses to start or restart a bound guest whose effective state is not the recorded policy", async () => {
  const os = await import("node:os");
  const host = hostAddressesFrom(os.networkInterfaces());
  const policy = isolationPolicy("appmage-trial", { site: NA }, host);
  const { network, acl } = held(policy);
  const instance = { name: "g6", config: { [ISOLATION_KEYS.network]: "appmage-trial", [ISOLATION_KEYS.revision]: policy.revision }, expanded_devices: { eth0: { ...policy.nic, name: "eth0" } } };
  const state = { instances: { g6: instance, plain: { name: "plain", config: {}, expanded_devices: {} } }, networks: { "appmage-trial": network }, "network-acls": { [DEFAULT_ISOLATION_ACL]: acl } };
  const { p, requests } = provider(state);
  assert.equal(await p.startInstance("g6"), true);
  assert.equal(await p.startInstance("plain"), true, "an unbound guest is not gated");
  state.instances.g6.expanded_devices.eth0["security.port_isolation"] = "false";
  await assert.rejects(p.startInstance("g6"), { code: "NETWORK_NOT_ISOLATED" });
  await assert.rejects(p.restartInstance("g6"), { code: "NETWORK_NOT_ISOLATED" });
  state.instances.g6.expanded_devices.eth0["security.port_isolation"] = "true";
  state.networks["appmage-trial"].config["raw.dnsmasq"] = "server=192.168.1.1";
  await assert.rejects(p.startInstance("g6"), { code: "NETWORK_NOT_ISOLATED" });
  assert.equal(requests.filter((r) => r === "PUT /1.0/instances/g6/state").length, 1, "only the first, admitted start reached Incus");
});

test("Root1's helper takes only 'ensure' and the known fields, and applies the policy", async () => {
  const { run } = await import("../src/bin/appmage-machines-network.js");
  const incus = fakeIncus();
  await assert.rejects(run("delete", "{}", incus), /Only 'ensure'/);
  await assert.rejects(run("ensure", JSON.stringify({ network: "t1", site: NA, hostAddresses: ["1.2.3.4"] }), incus), /Unknown request fields/);
  const out = await run("ensure", JSON.stringify({ network: "t1", site: NA }), incus, { lockDir: LOCKS });
  assert.match(out.revision, /^[0-9a-f]{64}$/u);
  assert.equal(incus.networks.t1.config["dns.mode"], "none");
});
