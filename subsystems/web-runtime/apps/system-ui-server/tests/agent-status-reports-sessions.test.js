// get-status carries the machine's live remote sessions, so a restarted AgentManager adopts them
// instead of OSPortal closing them as stale (2026-12-04).
import test from "node:test";
import assert from "node:assert/strict";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import RemoteSessionService from "../src/server/services/RemoteSessionService.js";

test("get-status reports the live remote sessions", async () => {
  const svc = Object.create(AgentConnectionService.prototype);
  svc.machineId = "m1";
  svc._connected = true;
  svc._collectMetrics = async () => ({});
  svc._supernetStatus = async () => ({});
  svc.appServer = { getService: async (name) => name === "RemoteSessionService"
    ? { listForPortal: async () => [{ sessionId: "s1", mode: "shadow", username: "alex", state: "media-running" }] }
    : null };
  const status = await svc._executeCommand("get-status", {});
  assert.deepEqual(status.remoteSessions.map((s) => s.sessionId), ["s1"]);
});

// appmage-mesh-network.md §7.6 / PAR-7: the heartbeat's `supernet` is the mesh status object (no
// raw meshd reply), and the baseline VPN's enable-supernet / disable-supernet commands are gone.
test("the heartbeat's supernet is the mesh status object, and the VPN commands are gone", async () => {
  const svc = Object.create(AgentConnectionService.prototype);
  const mesh = { ok: true, enabled: true, state: "connected", label: "Connected", addresses: ["100.83.12.7"], name: "pc",
    peersOnline: 2, paths: { direct: 1, relayed: 1, peerRelay: 0 }, policy: { version: 4, applied: true }, lkg: false, error: null };
  svc.appServer = { getService: async (name) => (name === "OSSupernet" ? { getStatus: async () => ({ supernet: { ...mesh, raw: { nodeKey: "x" } } }) } : null) };
  assert.deepEqual(await svc._supernetStatus(), mesh);
  svc.appServer = { getService: async () => { throw new Error("gone"); } };
  assert.deepEqual((({ ok, code }) => ({ ok, code }))(await svc._supernetStatus()), { ok: false, code: "MESH_UNAVAILABLE" });
  svc.machineId = "m1";
  for (const cmd of ["enable-supernet", "disable-supernet"]) {
    await assert.rejects(svc._executeCommand(cmd, { managementUrl: "https://x", setupKey: "k" }), /Unknown|not|unsupported/i, cmd);
  }
});

// The person who signs in at a private desktop's own login screen is known to Root1 only.
test("the heartbeat names who is signed in at a private desktop, and nobody when that is unknown", async () => {
  const live = [
    { sessionId: "own-login", mode: "virtual", username: null, state: "media-running" },
    { sessionId: "waiting", mode: "virtual", username: null, state: "media-running" },
    { sessionId: "shared", mode: "shadow", username: "alex", state: "media-running" },
    { sessionId: "machine", mode: "vm", username: "windows-11", state: "ready" },
  ];
  const root1 = { ok: true, sessions: [{ sessionId: "own-login", mode: "virtual", username: "sam" }, { sessionId: "waiting", mode: "virtual", username: null }, { sessionId: "shared", mode: "shadow", username: "alex" }] };
  const beat = async (list) => {
    const remote = new RemoteSessionService({}, { uid: 1000, whoDeadlineMs: 20, registry: { list: () => live }, rootClient: { list } });
    remote.log = { info() {}, warn() {} };
    const svc = Object.create(AgentConnectionService.prototype);
    const sent = [];
    Object.assign(svc, { log: { warn: (...args) => assert.fail(args.join(" ")) }, machineId: "m1", _connected: true, ws: { readyState: 1, send: (text) => sent.push(JSON.parse(text)) },
      _collectMetrics: async () => ({}), _supernetStatus: async () => ({}), _linkedLogins: async () => [], _getActivePhysicalUser: async () => null, _osVersion: async () => null, _sessionModes: async () => [],
      appServer: { getService: async () => remote } });
    await svc._sendHeartbeat();
    assert.equal(sent.length, 1, "the heartbeat goes out");
    return Object.fromEntries(sent[0].remoteSessions.map((s) => [s.sessionId, "username" in s ? s.username : "(absent)"]));
  };
  const others = { shared: "alex", machine: "windows-11" };
  assert.deepEqual(await beat(async () => root1), { "own-login": "sam", waiting: "(absent)", ...others });
  assert.deepEqual(await beat(async () => { throw new Error("Root1 is restarting"); }), { "own-login": "(absent)", waiting: "(absent)", ...others });
  assert.deepEqual(await beat(() => new Promise(() => {})), { "own-login": "(absent)", waiting: "(absent)", ...others });
});
