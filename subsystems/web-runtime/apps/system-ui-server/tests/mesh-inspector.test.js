// P1-AC8: `os-cfg mesh status|peers|path|ping|policy test` = `os mesh ...`, one MeshRpc,
// local facts from meshd's status socket, the explanation from the portal.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { MeshStatusClient } from "../src/server/mesh/MeshStatusClient.js";
import { MeshInspector } from "../src/server/mesh/MeshInspector.js";
import { CLI_PACKS } from "../src/server/ai/commands/cli/index.js";

const PEERS = [
  { nodeId: "n-nas", name: "nas-box", dnsName: "nas-box.alex.mesh.appmage.online", addresses: ["100.83.40.2/32", "fd9d:f7b6:ba59::77:1c03/128"] },
  { nodeId: "n-x", name: "odd", dnsName: "odd.alex.mesh.appmage.online", addresses: ["192.168.1.9/32"] },
];

async function fakeMeshd(t, answer) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "meshd-status-"));
  const sock = path.join(dir, "status.sock");
  const seen = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      c.end(`${JSON.stringify(answer(req))}\n`);
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  return { client: new MeshStatusClient({ socketPath: sock, timeoutMs: 1000 }), seen };
}

const meshd = (req) => ({
  status: { ok: true, state: "connected", seq: 9, policyVersion: 12, name: "nas-box", dnsName: "nas-box.alex.mesh.appmage.online" },
  peers: { ok: true, peers: PEERS },
  path: { ok: true, nodeId: req.nodeId, path: "direct", endpoint: "192.0.2.4:41641" },
  "has-tuple": { ok: true, present: req.src === "100.83.12.7/32", seq: 9 },
}[req.op]);

test("status client: a stopped meshd is MESH_OFF, not a crash", async () => {
  const r = await new MeshStatusClient({ socketPath: path.join(os.tmpdir(), "no-such-meshd.sock") }).request({ op: "status" });
  assert.equal(r.code, "MESH_OFF");
});

test("path and ping resolve only peers meshd lists; ping only a mesh address", async (t) => {
  const { client, seen } = await fakeMeshd(t, meshd);
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: "3 packets transmitted, 3 received, 0% packet loss\nrtt min/avg/max/mdev = 1.1/2.2/3.3/0.4 ms\n" }; };
  const ins = new MeshInspector({ status: client, portalRpc: async () => ({}), exec });
  assert.equal((await ins.path("nas-box")).path, "direct");
  assert.equal(seen.at(-1).nodeId, "n-nas");
  const p = await ins.ping("nas-box.alex", { count: 99 });
  assert.deepEqual([p.reachable, p.received, p.rttMs.avg], [true, 3, 2.2]);
  assert.deepEqual(calls[0], ["ping", "-n", "-c", "10", "-W", "2", "-I", "amesh0", "100.83.40.2"], "count capped, bound to amesh0");
  assert.equal((await ins.ping("8.8.8.8")).code, "MESH_NO_SUCH_PEER", "never a general ping tool");
  assert.equal((await ins.ping("odd")).code, "MESH_NO_ADDRESS", "a non-mesh address is never pinged");
  assert.equal(calls.length, 1);
});

test("policy test --live adds this computer's applied-generation check when it is the destination", async (t) => {
  const { client, seen } = await fakeMeshd(t, meshd);
  const portal = { decision: "allow", ok: true, text: "ALLOW  anna-laptop → nas-box  tcp/445", compiled: { inboundTuple: { src: "100.83.12.7/32", proto: "tcp", ports: "445" } } };
  const asked = [];
  const ins = new MeshInspector({ status: client, portalRpc: async (m, p) => { asked.push([m, p]); return portal; } });
  const out = await ins.policyTest({ from: "anna-laptop", to: "nas-box", port: "tcp/445", live: true });
  assert.deepEqual(asked[0], ["MeshRpc.policyTest", { from: "anna-laptop", to: "nas-box", port: "tcp/445", live: true, policy: "published" }]);
  assert.match(out.text, /this computer \(nas-box\): tuple present in applied generation seq 9/);
  assert.deepEqual(seen.at(-1), { op: "has-tuple", src: "100.83.12.7/32", proto: "tcp", ports: "445" });
  const missing = await new MeshInspector({ status: client, portalRpc: async () => ({ ...portal, compiled: { inboundTuple: { src: "100.83.9.9/32", proto: "tcp", ports: "445" } } }) })
    .policyTest({ from: "x", to: "nas-box", port: "tcp/445", live: true });
  assert.match(missing.text, /MISSING from applied generation seq 9: not converged/);
  const n = seen.length;
  await ins.policyTest({ from: "anna-laptop", to: "nas-box", port: "tcp/445" });
  assert.equal(seen.length, n, "without --live meshd is not asked");
});

test("one definition: the os tool's mesh commands are MeshRpc calls with the CLI's inputs", () => {
  const pack = CLI_PACKS.find((p) => p.namespace === "mesh");
  assert.ok(pack, "mesh pack exists");
  assert.deepEqual(Object.keys(pack.commands).sort(), ["path", "peers", "ping", "policy test", "status"]);
  for (const c of Object.values(pack.commands)) assert.equal(c.risk, "read");
  const op = pack.commands["policy test"].to({ from: "anna-laptop", to: "nas-box", port: "tcp/445", live: true });
  assert.deepEqual(op, { rpc: "MeshRpc.policyTest", params: { from: "anna-laptop", to: "nas-box", port: "tcp/445", live: true } });
  assert.deepEqual(pack.commands.ping.to({ peer: "nas-box", count: 2 }), { rpc: "MeshRpc.ping", params: { peer: "nas-box", count: 2 } });
});

// Open point 1 (run 5): turned off by the administrator, meshd is stopped (MESH_OFF), but the
// status object says "disabled" ("Off") from Root1's published switch; a meshd that is merely
// not running, or never joined, stays MESH_OFF.
test("a mesh the administrator turned off is 'disabled', not MESH_OFF", async () => {
  const off = { request: async () => ({ ok: false, code: "MESH_OFF", error: "not running" }) };
  const byAdmin = new MeshInspector({ status: off, readSwitch: async () => ({ enabled: false }) });
  const s = await byAdmin.state();
  assert.equal(s.ok, true);
  assert.equal(s.state, "disabled");
  assert.equal(s.enabled, false);
  assert.equal(s.label, "Off");
  assert.equal(s.peerCount, 0);
  for (const sw of [null, { enabled: true }, { enabled: "no" }]) {
    const s2 = await new MeshInspector({ status: off, readSwitch: async () => sw }).state();
    assert.equal(s2.code, "MESH_OFF", JSON.stringify(sw));
  }
  // A running meshd's own answer wins over the file.
  const on = { request: async (r) => (r.op === "status" ? { ok: true, state: "connected", seq: 1, enrolled: true } : { ok: true, peers: [] }) };
  assert.equal((await new MeshInspector({ status: on, readSwitch: async () => ({ enabled: false }) }).state()).state, "connected");
});

test("the switch is read from Root1's world-readable file; a missing or broken file is no choice", async (t) => {
  const { readMeshSwitch } = await import("../src/server/mesh/MeshInspector.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { writeFile } = await import("node:fs/promises");
  const f = path.join(dir, "mesh-switch.json");
  assert.equal(await readMeshSwitch(f), null);
  await writeFile(f, '{"enabled":false}');
  assert.deepEqual(await readMeshSwitch(f), { enabled: false });
  await writeFile(f, '{"enabled":"no","actorUid":0}');
  assert.equal(await readMeshSwitch(f), null);
  await writeFile(f, '{"enabled":true,"actorUid":0}');
  assert.deepEqual(await readMeshSwitch(f), { enabled: true }, "only the switch is taken");
  await writeFile(f, "not json");
  assert.equal(await readMeshSwitch(f), null);
});
