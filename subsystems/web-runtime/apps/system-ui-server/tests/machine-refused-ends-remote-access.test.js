// When the portal refuses this computer (removed from its account, or lost), the computer closes
// its remote sessions and device channels itself. Only a heartbeat-nack naming this computer is a
// refusal; an outage or an unclear answer ends nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import AgentConnectionService, { MACHINE_LOST_CODE } from "../src/server/services/AgentConnectionService.js";
import RemoteSessionService from "../src/server/services/RemoteSessionService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function agent({ root = {} } = {}) {
  const closed = [];
  const channels = [];
  const sessions = new Map();
  const registry = { get: (id) => sessions.get(id) || null, list: () => [...sessions.values()],
    upsert: async (s) => { sessions.set(s.sessionId, s); return s; },
    patch: async (id, patch) => { const next = { ...sessions.get(id), ...patch }; sessions.set(id, next); return next; },
    remove: async (id) => { sessions.delete(id); } };
  const remote = new RemoteSessionService({}, { uid: 1000, registry, rootClient: { list: async () => ({ sessions: [] }), create: async () => ({ state: "media-starting" }), close: async (id) => { closed.push(id); }, ...root } });
  remote.log = quiet;
  const svc = new AgentConnectionService({ getService: async (name) => (name === "RemoteSessionService" ? remote : null) }, {});
  Object.assign(svc, { log: quiet, machineId: "m1", agentManagerUrl: "https://agents.example.test", agentToken: "x",
    _deviceChannelRouter: { closeAll: (reason) => channels.push(reason) }, _scheduleReconnect() {}, _startHeartbeat() {}, _runRootctl: async () => null });
  const open = (id, mode = "virtual") => sessions.set(id, { sessionId: id, mode, state: "media-running" });
  return { svc, remote, sessions, closed, channels, open };
}
const refusal = { type: "heartbeat-nack", machineId: "m1", reason: "This portal does not know this computer" };

test("a refusal closes every remote session and device channel; so does a lost verdict, which still locks", async () => {
  for (const code of [undefined, MACHINE_LOST_CODE]) {
    const a = agent();
    let locks = 0;
    a.svc._runRootctl = async () => { locks += 1; throw new Error("not now"); };
    a.open("s1"); a.open("s2", "shadow");
    await a.svc._handleFrame({ ...refusal, ...(code ? { code } : {}) });
    assert.deepEqual(a.closed.sort(), ["s1", "s2"]);
    assert.deepEqual(a.channels, ["revoked"]);
    assert.equal(a.sessions.size, 0);
    assert.equal(locks, code ? 1 : 0);
  }
});

test("locking a lost computer does not wait for its sessions to close", async () => {
  const a = agent({ root: { close: () => new Promise(() => {}) } });
  let locked = false;
  a.svc._runRootctl = async () => { locked = true; return null; };
  a.open("s1");
  a.svc._handleFrame({ ...refusal, code: MACHINE_LOST_CODE });
  await tick();
  assert.equal(locked, true);
});

test("an outage or an unclear answer ends no session", async () => {
  class Socket extends EventEmitter { constructor() { super(); this.readyState = 1; } send() {} close() {} terminate() {} }
  const endings = {
    "network error": (ws) => ws.emit("error", new Error("read ECONNRESET")) && ws.emit("close", 1006, ""),
    "server restarting": (ws) => ws.emit("close", 1012, "restart"),
    "token not verified": (ws) => ws.emit("close", 4001, "Unauthorized"),
    "refused or replaced": (ws) => ws.emit("close", 4003, "Refused"),
    ...Object.fromEntries([401, 403, 500, 502, 503].map((statusCode) => [`connect answered ${statusCode}`, (ws) => ws.emit("unexpected-response", {}, { statusCode, headers: {} })])),
  };
  for (const [name, end] of Object.entries(endings)) {
    const a = agent();
    const sockets = [];
    a.svc._loadWebSocket = async () => class extends Socket { constructor() { super(); sockets.push(this); } };
    a.open("s1");
    a.svc._connect();
    await tick();
    if (!name.startsWith("connect")) sockets[0].emit("open");
    end(sockets[0]);
    await tick();
    clearTimeout(a.svc._connectDeadline);
    assert.deepEqual([a.closed, a.sessions.size], [[], 1], name);
    assert.ok(!a.channels.includes("revoked"), name);
  }
  for (const frame of [{ ...refusal, machineId: "another" }, { type: "heartbeat-nack", reason: "no machine named" }, { type: "heartbeat-ack", machineId: "m1" }, { type: "error", reason: "database unavailable" }]) {
    const a = agent();
    a.svc._deviceTrustNotice = async () => {};
    a.open("s1");
    await a.svc._handleFrame(frame);
    assert.deepEqual([a.closed, a.channels], [[], []], JSON.stringify(frame));
  }
});

test("a session that could not be closed is tried again at the next refusal", async () => {
  let fail = true;
  const tried = [];
  const a = agent({ root: { close: async (id) => { tried.push(id); if (fail) throw new Error("did not terminate"); } } });
  a.open("s1");
  await a.svc._handleFrame(refusal);
  assert.equal(a.sessions.size, 1);
  fail = false;
  await a.svc._handleFrame(refusal);
  assert.deepEqual([tried, a.sessions.size], [["s1", "s1"], 0]);
});

test("a session still opening when the refusal comes is closed; one opened after the computer is back stays", async () => {
  let created;
  const a = agent({ root: { create: () => new Promise((resolve) => { created = () => resolve({ state: "media-starting" }); }) } });
  a.svc._connectGeneration = 1;
  const late = a.svc._executeCommand("create-remote-session", { sessionId: "s-late" });
  const refused = assert.rejects(late, { code: "MACHINE_REFUSED" });
  while (!created) await tick();
  await a.svc._handleFrame(refusal);
  created();
  await refused;
  assert.deepEqual([a.closed, a.sessions.size], [["s-late"], 0]);

  a.svc._connectGeneration = 2; // connected again, to an account that knows it
  created = null;
  const next = a.svc._executeCommand("create-remote-session", { sessionId: "s-new" });
  while (!created) await tick();
  created();
  assert.equal((await next).ok, true);
  assert.equal(a.sessions.size, 1);
});

test("a remote session uses the server this computer enrolled with, whatever address the command names", async () => {
  const a = agent();
  const asked = [];
  a.remote.requestSession = async (request) => { asked.push(request.agentManagerUrl); return { state: "media-starting" }; };
  a.svc._connectGeneration = 1;
  await a.svc._executeCommand("create-remote-session", { sessionId: "s1", agentManagerUrl: "https://elsewhere.example.test" });
  assert.deepEqual(asked, ["https://agents.example.test"]);
});
