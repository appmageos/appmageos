// P1: the machine agent carries mesh frames between the portal and appmage-meshd's
// control socket, and only to a socket that is really meshd's (owner checks; meshd checks our UID).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { MeshControlClient, systemUid } from "../src/server/mesh/MeshControlClient.js";
import { MeshAgentBridge } from "../src/server/mesh/MeshAgentBridge.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";

const ME = process.getuid();
const STATUS = { type: "mesh-status", state: "connected", lastSeq: 3, policyVersion: 1 };

/** A fake meshd on a control socket in a private directory owned by this test's user. */
async function fakeMeshd(t, answer) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "meshd-ctl-"));
  const sock = path.join(dir, "control.sock");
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
  await new Promise((resolve) => server.listen(sock, resolve));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, sock, seen };
}

const meshdReplies = (req) => {
  switch (req.type) {
    case "agent-hello": return { ok: true, send: [{ type: "mesh-register", nodeKey: "k" }, STATUS] };
    case "agent-poll": return { ok: true, send: [STATUS] };
    case "mesh-map": return { ok: true, send: [{ type: "mesh-map-ack", seq: 4, policyVersion: 1, result: "applied" }] };
    default: return { ok: false, code: "bad-request" };
  }
};

function bridge(sock, { uid = ME, sendOk = () => true } = {}) {
  const sent = [];
  const b = new MeshAgentBridge({
    send: (f) => { const ok = sendOk(f); if (ok) sent.push(f); return ok; },
    control: new MeshControlClient({ socketPath: sock, meshdUid: async () => uid }),
    pollMs: 3_600_000
  });
  return { b, sent };
}

test("link up registers through meshd; portal frames go to meshd and the ack comes back", async (t) => {
  const m = await fakeMeshd(t, meshdReplies);
  const { b, sent } = bridge(m.sock);
  t.after(() => b.linkDown());
  await b.linkUp();
  assert.deepEqual(m.seen, [{ type: "agent-hello" }]);
  assert.deepEqual(sent.map((f) => f.type), ["mesh-register", "mesh-status"]);

  const map = { type: "mesh-map", envelope: { v: 1, keyId: "k", map: { seq: 4 }, sig: "s" } };
  await b.fromPortal(map);
  assert.deepEqual(m.seen.at(-1), map, "the frame reaches meshd unchanged");
  assert.equal(sent.at(-1).type, "mesh-map-ack");
});

test("only portal-bound types go to meshd, only agent-bound types go to the portal", async (t) => {
  const m = await fakeMeshd(t, (req) => (req.type === "agent-poll"
    ? { ok: true, send: [{ type: "mesh-map", envelope: {} }, { type: "cmd", cmd: "x" }, { type: "mesh-rotate", oldNodeKey: "a" }] }
    : { ok: true, send: [] }));
  const { b, sent } = bridge(m.sock);
  for (const bad of [{ type: "mesh-rotate" }, { type: "mesh-register" }, { type: "mesh-set-enabled", enabled: false }, { type: "mesh-leave" }]) {
    assert.equal((await b.fromPortal(bad)).code, "bad-type", bad.type);
  }
  assert.deepEqual(m.seen, [], "nothing the portal may not send reaches meshd (mutations are Root1's)");
  await b.poll();
  assert.deepEqual(sent.map((f) => f.type), ["mesh-rotate"]);
});

test("status goes to the portal when it changes and once per link; frames held while the link is down", async (t) => {
  let status = STATUS;
  const m = await fakeMeshd(t, (req) => (req.type === "agent-poll" ? { ok: true, send: [status] } : { ok: true, send: [STATUS] }));
  let up = true;
  const { b, sent } = bridge(m.sock, { sendOk: () => up });
  t.after(() => b.linkDown());
  await b.linkUp();
  await b.poll();
  await b.poll();
  assert.equal(sent.filter((f) => f.type === "mesh-status").length, 1, "unchanged status is not repeated");
  status = { ...STATUS, state: "degraded" };
  await b.poll();
  assert.equal(sent.at(-1).state, "degraded");

  status = STATUS;
  await b.poll();
  assert.equal(sent.filter((f) => f.type === "mesh-status").length, 3);

  // The link drops right after meshd handed over a rotate: it is kept and goes first on the next link.
  up = false;
  b._forward({ type: "mesh-rotate", oldNodeKey: "a" });
  up = true;
  const before = sent.length;
  await b.linkUp();
  assert.equal(sent[before].type, "mesh-rotate");
  assert.equal(sent.filter((f) => f.type === "mesh-status").length, 4, "a new link hears the same status again");
});

test("a control socket that is not appmage-meshd's gets nothing", async (t) => {
  const m = await fakeMeshd(t, meshdReplies);
  const other = bridge(m.sock, { uid: ME + 1 });
  assert.equal((await other.b.linkUp()).code, "MESH_IMPOSTOR");
  other.b.linkDown();
  assert.equal((await other.b.fromPortal({ type: "mesh-register-result", ok: true })).code, "MESH_IMPOSTOR");
  assert.deepEqual(m.seen, [], "not even connected to");
  assert.deepEqual(other.sent, []);

  // A directory others can write to (someone could have swapped the socket): refused too.
  await chmod(m.dir, 0o777);
  const loose = bridge(m.sock);
  assert.equal((await loose.b.fromPortal({ type: "mesh-register-result", ok: true })).code, "MESH_IMPOSTOR");
  await chmod(m.dir, 0o700);
  assert.equal((await loose.b.fromPortal({ type: "mesh-register-result", ok: true })).ok, false, "owner checks pass; meshd answers");
  assert.equal(m.seen.length, 1);

  // Each owner check on its own: the socket inode, then its directory.
  const real = await import("node:fs/promises");
  const owned = (which) => new MeshControlClient({
    socketPath: m.sock, meshdUid: async () => ME,
    fs: {
      lstat: async (p) => Object.assign(await real.lstat(p), which === "socket" ? { uid: ME + 1 } : {}),
      stat: async (p) => Object.assign(await real.stat(p), which === "dir" ? { uid: ME + 1 } : {})
    }
  });
  assert.equal((await owned("socket").verifyServer()).code, "MESH_IMPOSTOR", "socket owned by another user");
  assert.equal((await owned("dir").verifyServer()).code, "MESH_IMPOSTOR", "directory owned by another user");
  assert.equal((await owned("none").verifyServer()).ok, true);

  // No meshd at all: quietly off.
  const none = bridge(path.join(m.dir, "absent.sock"));
  assert.equal((await none.b.linkUp()).code, "MESH_OFF");
  none.b.linkDown();
});

test("systemUid reads a system user's uid from passwd", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "passwd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "passwd");
  await writeFile(file, "root:x:0:0::/root:/bin/sh\nappmage-mesh:x:961:961:AppMage mesh daemon:/var/lib/appmage/mesh:/usr/bin/nologin\n");
  assert.equal(await systemUid("appmage-mesh", file), 961);
  assert.equal(await systemUid("appmage-mes", file), null);
});

test("only the machine agent's connection carries mesh frames", async () => {
  const appServer = { log: { info() {}, warn() {}, error() {}, debug() {} }, getService() { throw new Error("none"); } };
  const plain = new AgentConnectionService(appServer, {});
  assert.equal(plain.meshBridge, null);
  const agent = new AgentConnectionService(appServer, { allowSystemUser: true, meshBridge: true });
  const got = [];
  agent.meshBridge.fromPortal = async (f) => { got.push(f); return { ok: true }; };
  await agent._handleFrame({ type: "mesh-map", envelope: {} });
  assert.deepEqual(got, [{ type: "mesh-map", envelope: {} }]);
  assert.equal(agent._sendFrame({ type: "mesh-status" }), false, "nothing is sent without a link");
});

// Open point 3 (run 5): a leave, a switch or a rotate reached the portal only at the agent's next
// 15 s poll. meshd replaces /run/appmage/mesh/nudge when it queues something; the bridge watches
// the directory and polls at once, and polls again shortly after forwarding a leave notice so
// the new identity's register follows without waiting for the timer.
const waitFor = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return cond();
};

test("a nudge from meshd makes the agent poll at once, only while the link is up", async (t) => {
  const m = await fakeMeshd(t, meshdReplies);
  const runDir = await mkdtemp(path.join(os.tmpdir(), "meshd-run-"));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const nudgePath = path.join(runDir, "nudge");
  const sent = [];
  const b = new MeshAgentBridge({
    send: (f) => { sent.push(f); return true; },
    control: new MeshControlClient({ socketPath: m.sock, meshdUid: async () => ME }),
    pollMs: 3_600_000, nudgePath, debounceMs: 10,
  });
  t.after(() => b.linkDown());
  await b.linkUp();
  const polls = () => m.seen.filter((r) => r.type === "agent-poll").length;
  assert.equal(polls(), 0);
  const nudge = async () => { await writeFile(`${nudgePath}.tmp`, `${Date.now()}\n`); await import("node:fs/promises").then((f) => f.rename(`${nudgePath}.tmp`, nudgePath)); };
  await nudge();
  assert.ok(await waitFor(() => polls() === 1), "polled on the nudge");
  await writeFile(path.join(runDir, "other"), "x");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(polls(), 1, "other files in the directory are not nudges");
  b.linkDown();
  assert.equal(b.watcher, null, "the directory watch is closed with the link");
  await nudge();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(polls(), 1, "no polls while the link is down");
});

test("meshd not running yet: the watch is armed at a later poll", async (t) => {
  const m = await fakeMeshd(t, meshdReplies);
  const base = await mkdtemp(path.join(os.tmpdir(), "meshd-run-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runDir = path.join(base, "mesh");
  const nudgePath = path.join(runDir, "nudge");
  const b = new MeshAgentBridge({ send: () => true, control: new MeshControlClient({ socketPath: m.sock, meshdUid: async () => ME }), pollMs: 3_600_000, nudgePath, debounceMs: 10 });
  t.after(() => b.linkDown());
  await b.linkUp();
  const { mkdir, rename } = await import("node:fs/promises");
  await mkdir(runDir);
  await b.poll();
  const before = m.seen.length;
  await writeFile(`${nudgePath}.tmp`, "1\n"); await rename(`${nudgePath}.tmp`, nudgePath);
  assert.ok(await waitFor(() => m.seen.length > before), "watching once the directory exists");
});

// Acceptance run 2026-12-13: systemd removes meshd's RuntimeDirectory when meshd stops, so a
// restart gives /run/appmage/mesh a new inode. The watch stayed on the deleted directory and
// every later nudge was missed: a restarted meshd's register waited up to 15 s for the poll.
test("meshd restarted (its run directory removed and made again): nudges still poll at once", async (t) => {
  const m = await fakeMeshd(t, meshdReplies);
  const base = await mkdtemp(path.join(os.tmpdir(), "meshd-run-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const runDir = path.join(base, "mesh");
  const nudgePath = path.join(runDir, "nudge");
  const { mkdir, rename } = await import("node:fs/promises");
  await mkdir(runDir);
  const b = new MeshAgentBridge({ send: () => true, control: new MeshControlClient({ socketPath: m.sock, meshdUid: async () => ME }), pollMs: 3_600_000, nudgePath, debounceMs: 10 });
  t.after(() => b.linkDown());
  await b.linkUp();
  const polls = () => m.seen.filter((r) => r.type === "agent-poll").length;
  const nudge = async () => { await writeFile(`${nudgePath}.tmp`, `${Date.now()}\n`); await rename(`${nudgePath}.tmp`, nudgePath); };
  for (let restart = 0; restart < 3; restart++) {
    await rm(runDir, { recursive: true, force: true }); // meshd stops
    await new Promise((r) => setTimeout(r, 50));
    await mkdir(runDir); // meshd starts again
    const before = polls();
    await nudge();
    assert.ok(await waitFor(() => polls() > before), `restart ${restart + 1}: the nudge after the restart polls at once`);
  }
});

test("after forwarding a leave notice the agent polls again soon for the new register", async (t) => {
  let polls = 0;
  const m = await fakeMeshd(t, (req) => {
    if (req.type !== "agent-poll") return meshdReplies(req);
    polls += 1;
    if (polls === 1) return { ok: true, send: [{ type: "mesh-leave", nodeKey: "old", issuedAt: "t", sig: "s" }, STATUS] };
    if (polls === 2) return { ok: true, send: [{ type: "mesh-register", nodeKey: "new" }, STATUS] };
    return { ok: true, send: [STATUS] };
  });
  const sent = [];
  const b = new MeshAgentBridge({ send: (f) => { sent.push(f); return true; }, control: new MeshControlClient({ socketPath: m.sock, meshdUid: async () => ME }),
    pollMs: 3_600_000, nudgePath: path.join(os.tmpdir(), "no-such-dir-meshd", "nudge"), leaveGapMs: 50 });
  t.after(() => b.linkDown());
  await b.linkUp();
  await b.poll();
  assert.ok(await waitFor(() => sent.some((f) => f.type === "mesh-register" && f.nodeKey === "new")), "the register followed the notice");
  const leaveAt = sent.findIndex((f) => f.type === "mesh-leave");
  const regAt = sent.findIndex((f) => f.nodeKey === "new");
  assert.ok(leaveAt >= 0 && regAt > leaveAt, "notice first");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(polls, 2, "one follow-up, not a loop");
});
