// The control channel comes back by itself, and a person can ask it to. A 0.3.0 computer lost its
// channel when the agent manager restarted and never tried again, with a working network: in the
// machine agent's process no connectivity change was ever delivered, so an "offline" from its
// start stood for good. (First-Run Experience and Connectivity spec §2, rule 2.)
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { OnlineGate } from "../src/server/helpers/online-gate.js";
import PlatformCapabilityService, { CONNECTIVITY_EVENT } from "../src/server/services/PlatformCapabilityService.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";

const conn = (state, generation = 1) => ({ state, reason: state, captivePortalUrl: null, clockSuspect: false, since: 1, generation });
const root1 = (state, generation, extra = {}) => ({ schemaVersion: 1, generation, operational: {}, observedAt: Date.now(), connectivityCheckedAt: Date.now(), connectivity: conn(state, generation), ...extra });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await sleep(10); }
  assert.fail(`timed out: ${what}`);
}

/** An app server like the machine agent's: getEventManager() and getService(), nothing else. */
function agentServer(services = {}) {
  const local = new EventEmitter();
  return { local, getEventManager: () => ({ local, emit: (topic, data) => local.emit(topic, data) }),
    getService: (name) => { if (!services[name]) throw new Error(`no ${name}`); return services[name]; } };
}

/** A platform service whose Root1 answers `signal.state`, without a watcher (alive but silent). */
function platformOn(server, signal) {
  const platform = new PlatformCapabilityService(server);
  platform.lastState = null;
  platform.connectivityState = null;
  platform.recheckPollMs = 5;
  let generation = 0;
  let last = null;
  platform.invoke = async (command) => {
    signal.asked = (signal.asked || 0) + 1;
    signal.commands = [...(signal.commands || []), command];
    if (signal.state !== last) { last = signal.state; generation += 1; }
    return root1(signal.state, generation);
  };
  return platform;
}

// `ws` is Bun's own module and not installed for Node: the tests run on an in-memory socket with the
// same events, and one test at the end (Bun only) runs on real sockets.
const portals = new Map();
class FakeSocket extends EventEmitter {
  constructor(url) {
    super();
    this.readyState = 0;
    this.portal = portals.get(new URL(url).host);
    if (this.portal?.silent) return; // accepted by a proxy, never answered
    setImmediate(() => {
      if (this.readyState !== 0) return;
      if (!this.portal) { this.emit("error", new Error("connect ECONNREFUSED 127.0.0.1:1")); this.end(1006); return; }
      this.readyState = 1;
      this.portal.seen += 1;
      this.portal.clients.add(this);
      this.emit("open");
    });
  }
  send(raw) { if (JSON.parse(raw).type === "heartbeat") setImmediate(() => this.emit("message", JSON.stringify({ type: "heartbeat-ack", machineId: "m1", at: Date.now() }))); }
  end(code) { if (this.readyState === 3) return; this.readyState = 3; this.portal?.clients?.delete(this); this.emit("close", code, ""); }
  close() { this.end(1000); }
  terminate() { this.end(1006); }
}

/** The service as enrolled, connecting to `url`. */
async function channel(t, url, { signal = { state: "available" }, config = {}, recheckMs = 30 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "control-channel-"));
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ agentManagerUrl: url, machineId: "m1", subscriptionId: "s1" }));
  await writeFile(path.join(dir, "token"), "test-token");
  const services = {};
  const server = agentServer(services);
  services.PlatformCapabilityService = platformOn(server, signal);
  const svc = new AgentConnectionService(server, { allowSystemUser: true, configPath: path.join(dir, "config.json"), tokenPath: path.join(dir, "token"),
    statusPath: path.join(dir, "connected"), connectDeadlineMs: 150, retryWaitMs: 1500, ...config });
  svc._collectMetrics = async () => ({});
  svc._supernetStatus = async () => ({});
  svc._linkedLogins = async () => [];
  svc._getActivePhysicalUser = async () => null;
  if (!config.realSockets) svc._loadWebSocket = async () => FakeSocket;
  svc.attempts = 0;
  const connect = svc._connect;
  svc._connect = function (...args) { this.attempts += 1; return connect.apply(this, args); };
  t.after(async () => { svc.disconnect({ reconnect: false }); await svc._statusWrite; await rm(dir, { recursive: true, force: true }); });
  await svc.initialize();
  if (svc.online) svc.online.recheckMs = recheckMs;
  return { svc, server, signal, dir };
}

/** An agent manager that acknowledges heartbeats; `restart()` drops every connection. */
async function portal(t, { silent = false } = {}) {
  const host = `portal-${portals.size + 1}.test`;
  const state = { seen: 0, silent, clients: new Set(), url: `http://${host}` };
  portals.set(host, state);
  state.drop = () => { for (const ws of [...state.clients]) ws.terminate(); };
  t.after(() => { portals.delete(host); });
  return state;
}

// ── The signal reaches every process ──

test("a connectivity change reaches the services of an app server that has only getEventManager (the machine agent)", () => {
  const server = agentServer();
  const platform = platformOn(server, { state: "available" });
  const heard = [];
  server.local.on(CONNECTIVITY_EVENT, (c) => heard.push(c.state));
  platform._acceptState(root1("unavailable", 1));
  platform._acceptState(root1("available", 2));
  assert.deepEqual(heard, ["unavailable", "available"]);
});

test("a restarted Root1 at the same generation, or behind a clock set back, still counts", () => {
  const platform = platformOn(agentServer(), { state: "available" });
  platform._acceptState(root1("unavailable", 3, { observedAt: 1000 }));
  platform._acceptState(root1("available", 3, { observedAt: 2000 }));
  assert.equal(platform.connectivityState.state, "available", "same number, newer observation");
  platform._acceptState(root1("unavailable", 9, { observedAt: 9000 }));
  platform._acceptState(root1("available", 1, { observedAt: 500 }));
  assert.equal(platform.connectivityState.state, "unavailable", "an old line is ignored");
  platform._acceptState(root1("available", 1, { observedAt: 500 }), { current: true });
  assert.equal(platform.connectivityState.state, "available", "a new watcher's first line is the state now");
});

test("a recheck waits for the answer of the probe it asked for, and is shared", async () => {
  const server = agentServer();
  const platform = platformOn(server, { state: "available" });
  let asked = 0;
  platform.invoke = async (command) => {
    asked += 1;
    if (asked === 1) assert.equal(command, "platform-refresh");
    return asked < 3 ? root1("unavailable", 1, { connectivityCheckedAt: Date.now() - 60_000 }) : root1("available", 2);
  };
  const [a, b] = await Promise.all([platform.recheckConnectivity(), platform.recheckConnectivity()]);
  assert.equal(a.state, "available");
  assert.equal(b.state, "available");
  assert.equal(asked, 3);
});

// ── The shared rule, for every user of the gate ──

test("a gate that says offline corrects itself without any event, and wakes its poller once", async () => {
  const signal = { state: "unavailable" };
  const server = agentServer({});
  server.getService = () => platform;
  const platform = platformOn(server, signal);
  const woke = [];
  const gate = new OnlineGate(server, { onOnline: (c) => woke.push(c.state), recheckMs: 20 }).start();
  server.local.removeAllListeners(CONNECTIVITY_EVENT); // every event is missed
  await until(() => gate.offline, "offline");
  await sleep(80);
  assert.deepEqual(woke, [], "still offline: nothing is woken");
  signal.state = "available";
  await until(() => woke.length === 1, "woken");
  assert.equal(gate.offline, false);
  const asked = signal.asked;
  await sleep(100);
  assert.equal(signal.asked, asked, "no more checks once online");
  gate.stop();
});

test("a gate stays offline while the check fails, goes on asking, and ends with stop()", async () => {
  let asked = 0;
  const platform = { getConnectivity: async () => conn("unavailable"), recheckConnectivity: async () => { asked += 1; throw new Error("Root1 is away"); } };
  const woke = [];
  const gate = new OnlineGate({ getService: async () => platform }, { onOnline: () => woke.push(1), recheckMs: 10 }).start();
  await until(() => asked >= 3, "asked again after a failure");
  assert.equal(gate.offline, true);
  assert.deepEqual(woke, []);
  gate.stop();
  const before = asked;
  await sleep(50);
  assert.ok(asked <= before + 1);
});

test("offline, then unknown for good: unknown is not offline, so the poller goes on", async () => {
  const signal = { state: "unavailable" };
  const server = agentServer({});
  const platform = platformOn(server, signal);
  server.getService = () => platform;
  const woke = [];
  const gate = new OnlineGate(server, { onOnline: (c) => woke.push(c.state), recheckMs: 15 }).start();
  await until(() => gate.offline, "offline");
  signal.state = "unknown";
  await until(() => woke.length === 1, "woken");
  assert.deepEqual(woke, ["unknown"]);
  gate.stop();
});

test("no poller keeps a gate or an online check of its own", async () => {
  for (const name of ["AgentConnectionService", "WhatsAppBridgeManager", "UnifiedMailService", "OSUpdateService", "WallpaperService", "AccountSyncService"]) {
    const source = await readFile(new URL(`../src/server/services/${name}.js`, import.meta.url), "utf8");
    assert.match(source, /new OnlineGate\(/, name);
    assert.doesNotMatch(source, /recheckMs/, `${name} uses the shared interval`);
  }
});

// ── The control channel ──

test("really offline: no attempt at all, however long, and Try again says so without trying", async (t) => {
  const manager = await portal(t);
  const { svc } = await channel(t, manager.url, { signal: { state: "unavailable" } });
  await until(() => svc._link.state === "offline", "offline state");
  await sleep(150);
  const answer = await svc.retryNow();
  assert.equal(answer.result, "offline");
  assert.equal(answer.link.code, "offline");
  assert.equal(answer.link.nextAttemptAt, null);
  assert.match(answer.link.reason, /no internet connection.*by itself/);
  assert.equal(svc.attempts, 0);
  assert.equal(manager.seen, 0);
});

test("started offline, every event missed: connects by itself once the internet is really back", async (t) => {
  const manager = await portal(t);
  const signal = { state: "unavailable" };
  const { svc, server } = await channel(t, manager.url, { signal });
  await until(() => svc._link.state === "offline", "offline state");
  server.local.removeAllListeners(CONNECTIVITY_EVENT);
  signal.state = "available";
  await until(async () => (await svc.getLinkStatus()).up, "link up");
  assert.equal(manager.seen, 1);
});

test("the portal restarts while the signal is stuck on offline: the channel comes back without an event", async (t) => {
  const manager = await portal(t);
  const signal = { state: "available" };
  const { svc, server } = await channel(t, manager.url, { signal });
  await until(async () => (await svc.getLinkStatus()).up, "first link");
  svc.online.accept(conn("unavailable", 90)); // stale: the network works
  server.local.removeAllListeners(CONNECTIVITY_EVENT);
  manager.drop();
  await until(() => manager.seen === 2, "reconnected");
  await until(async () => (await svc.getLinkStatus()).up, "link up again");
});

test("the internet goes while a retry is waiting: that retry is dropped, not made", async (t) => {
  const manager = await portal(t);
  const signal = { state: "available" };
  const { svc } = await channel(t, manager.url, { signal });
  await until(async () => (await svc.getLinkStatus()).up, "first link");
  manager.drop();
  await until(() => svc._reconnectTimer, "a retry is scheduled");
  assert.ok(svc._link.nextAttemptAt > Date.now(), "the next try has a time");
  signal.state = "unavailable";
  svc.online.accept(conn("unavailable", 91));
  assert.equal(svc._reconnectTimer, null);
  assert.equal(svc._link.state, "offline");
  assert.equal(svc.attempts, 1);
});

test("a proxy that accepts and never answers ends the attempt and leaves a next one", async (t) => {
  const manager = await portal(t, { silent: true });
  const { svc } = await channel(t, manager.url);
  await until(() => svc._reconnectTimer, "next attempt scheduled");
  assert.equal(svc._link.code, "unreachable");
  assert.ok(svc._link.nextAttemptAt > Date.now());
});

test("an attempt that cannot even start leaves a next one", async (t) => {
  const signal = { state: "unavailable" };
  const { svc } = await channel(t, "http://nobody.test", { signal });
  await until(() => svc._link.state === "offline", "offline state");
  svc._loadWebSocket = async () => { throw new Error("module missing"); };
  signal.state = "available";
  await until(() => svc._reconnectTimer, "next attempt scheduled");
});

test("no close code or raw error reaches the person; the log has it", async (t) => {
  const { svc, dir } = await channel(t, "http://nobody.test");
  const logged = [];
  svc.log = { info() {}, debug() {}, error() {}, warn: (...a) => logged.push(a.join(" ")) };
  svc._connected = true;
  svc._socketEnded("close code 1006");
  const link = await svc.getLinkStatus();
  assert.equal(link.code, "interrupted");
  await svc._statusWrite;
  const file = JSON.parse(await readFile(path.join(dir, "connected"), "utf8"));
  assert.deepEqual([file.code, file.nextAttemptAt], ["interrupted", link.nextAttemptAt], "the last state is the one on disk");
  assert.equal((await stat(path.join(dir, "connected"))).mode & 0o777, 0o644);
  assert.doesNotMatch(JSON.stringify([link, file]), /1006|ECONN/);
  assert.ok(logged.some((line) => line.includes("1006")));
});

/** The delays scheduled for `count` failures in a row. */
function delaysOf(svc, count, { answered = false } = {}) {
  svc._link.state = "unreachable";
  return Array.from({ length: count }, () => {
    svc._answered = answered;
    svc._scheduleReconnect();
    clearTimeout(svc._reconnectTimer);
    svc._reconnectTimer = null;
    return svc._link.nextAttemptAt - Date.now();
  });
}

test("just booted or on a new network, failures without an answer never wait past the 30 s step", () => {
  const svc = new AgentConnectionService({}, {});
  svc._uptimeMs = () => 60_000;
  assert.ok(Math.max(...delaysOf(svc, 8)) <= 37_500);
  svc._uptimeMs = () => 86_400_000;
  svc._reconnectAttempt = 0;
  assert.ok(Math.max(...delaysOf(svc, 8)) >= 224_000, "later: the usual backoff, which spreads a fleet");
  svc._networkChangedAt = performance.now();
  svc._reconnectAttempt = 0;
  assert.ok(Math.max(...delaysOf(svc, 8)) <= 37_500);
  svc._reconnectAttempt = 0;
  assert.ok(Math.max(...delaysOf(svc, 8, { answered: true })) >= 224_000, "a server that answers is never hurried");
});

test("another network resets a long backoff and connects now, with the state available all along", async (t) => {
  const manager = await portal(t);
  const { svc, server } = await channel(t, "http://nobody.test");
  const platform = server.getService("PlatformCapabilityService");
  await until(() => svc._reconnectTimer, "first attempt failed");
  svc._reconnectAttempt = 5;
  svc.agentManagerUrl = manager.url;
  platform._acceptState(root1("available", 50, { networkChangedAt: 1000 }));
  assert.equal(svc.attempts, 1, "the network it started on is not a change");
  platform._acceptState(root1("available", 51, { networkChangedAt: 2000 }));
  await until(async () => (await svc.getLinkStatus()).up, "link up");
  assert.equal(svc.attempts, 2);
  platform._acceptState(root1("available", 52, { networkChangedAt: 3000 }));
  assert.equal(svc.attempts, 2, "a link that is up is left alone");
});

test("the portal answering again (degraded to available) cuts a long wait, spread and not to zero", async (t) => {
  const signal = { state: "degraded" };
  const { svc } = await channel(t, "http://nobody.test", { signal });
  await until(() => svc._reconnectTimer, "first attempt failed");
  svc._uptimeMs = () => 86_400_000;
  clearTimeout(svc._reconnectTimer);
  svc._reconnectTimer = null;
  svc._reconnectAttempt = 5;
  svc._scheduleReconnect();
  assert.ok(svc._link.nextAttemptAt - Date.now() > 200_000);
  svc.online.accept(conn("available", 93));
  const wait = svc._link.nextAttemptAt - Date.now();
  assert.ok(wait > 20_000 && wait < 38_000, String(wait));
  assert.equal(svc.attempts, 1);
});

test("what a release image keeps (warning and above) tells a local cause from the server's", async (t) => {
  const manager = await portal(t);
  const { svc } = await channel(t, "http://nobody.test");
  await until(() => svc._reconnectTimer, "first attempt failed");
  const kept = [];
  svc.log = { info() {}, debug() {}, error: (m) => kept.push(m), warn: (m) => kept.push(m) };
  svc._retriedAt = undefined;
  await svc.retryNow();
  assert.ok(kept.some((m) => /ECONNREFUSED 127\.0\.0\.1:1/.test(m)), "the address that refused");
  assert.ok(kept.some((m) => /attempt failed .*close code 1006.*no answer from the server; connectivity available\/available; up \d+s, network changed never\); next attempt in \d+s/.test(m)), kept.join("\n"));
  svc.agentManagerUrl = manager.url;
  svc._networkChanged();
  await until(() => kept.some((m) => /link up after 2 failed or lost connection\(s\) in \d+s/.test(m)), "the recovery line");
});

// ── Try again ──

test("Try again wakes a waiting channel at once; repeated presses share one try", async (t) => {
  const manager = await portal(t);
  const { svc } = await channel(t, manager.url);
  await until(async () => (await svc.getLinkStatus()).up, "first link");
  manager.drop();
  await until(() => svc._reconnectTimer, "waiting for its next try");
  const answers = await Promise.all([svc.retryNow(), svc.retryNow(), svc.retryNow()]);
  assert.deepEqual(answers.map((a) => a.result), ["connected", "connected", "connected"]);
  assert.equal(svc.attempts, 2);
  assert.equal((await svc.retryNow()).result, "connected");
  assert.equal(svc.attempts, 2, "a link that is up is left alone");
});

test("Try again soon after a failed one reads the state instead of hammering the portal", async (t) => {
  const { svc } = await channel(t, "http://nobody.test");
  await until(() => svc._reconnectTimer, "first attempt failed");
  const first = await svc.retryNow();
  assert.equal(first.result, "failed");
  assert.equal(first.link.code, "unreachable");
  const attempts = svc.attempts;
  for (let i = 0; i < 5; i += 1) assert.equal((await svc.retryNow()).result, "failed");
  assert.equal(svc.attempts, attempts);
  assert.ok(svc._reconnectTimer, "the automatic try stays");
});

test("a session's Try again wakes the connection in the machine agent's process", async (t) => {
  const { serveAgentControl } = await import("../src/server/helpers/machine-agent-control.js");
  const manager = await portal(t);
  const { svc: agent, dir } = await channel(t, manager.url);
  const socketPath = path.join(dir, "control.sock");
  const server = await serveAgentControl({ connection: agent, path: socketPath });
  t.after(() => server.close());
  assert.equal((await stat(socketPath)).mode & 0o777, 0o666, "any session may ask");
  await until(async () => (await agent.getLinkStatus()).up, "first link");
  manager.drop();
  await until(() => agent._reconnectTimer, "waiting for its next try");

  const session = new AgentConnectionService({}, { controlSocketPath: socketPath });
  session._delegated = true;
  session.linkStatusPath = path.join(dir, "connected");
  const answers = await Promise.all([session.retryNow(), session.retryNow()]);
  assert.deepEqual(answers.map((a) => a.result), ["connected", "connected"]);
  assert.equal(agent.attempts, 2);
  assert.equal(session.ws, null, "the session opens no connection of its own");

  const refused = await new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => socket.write('{"op":"de-enroll-machine"}\n'));
    socket.on("data", (chunk) => resolve(JSON.parse(chunk)));
  });
  assert.deepEqual(refused, { ok: false, code: "UNKNOWN_REQUEST" });
});

test("the machine agent runs on the shared app server and answers Try again", async () => {
  const { createAgentAppServer } = await import("../src/server/helpers/machine-agent-control.js");
  const services = new Map();
  const server = createAgentAppServer(services);
  const platform = platformOn(server, { state: "available" });
  services.set("PlatformCapabilityService", platform);
  const heard = [];
  server.getEventManager().local.on(CONNECTIVITY_EVENT, (c) => heard.push(c.state));
  platform._acceptState(root1("unavailable", 1));
  assert.deepEqual(heard, ["unavailable"], "once, not on both managers");
  assert.throws(() => server.getService("Missing"), /unavailable/);
  const main = await readFile(new URL("../../machine-agent/main.js", import.meta.url), "utf8");
  assert.match(main, /createAgentAppServer\(services/);
  assert.match(main, /serveAgentControl\(\{ connection/);
});

test("no machine agent to ask: Try again says so", async () => {
  const session = new AgentConnectionService({}, { controlSocketPath: "/nonexistent/control.sock" });
  session._delegated = true;
  session.linkStatusPath = "/nonexistent/connected";
  const answer = await session.retryNow();
  assert.equal(answer.result, "agent-down");
  assert.match(answer.link.reason, /not running/);
});

test("the account's retry answers one plain message, and nothing is tried when not joined", async () => {
  const { default: OSSupernet } = await import("../src/server/services/OSSupernet.js");
  const svc = Object.create(OSSupernet.prototype);
  svc.log = { info() {}, warn() {} };
  svc.getPortalUrl = async () => "https://portal.example";
  svc.mesh = { state: async () => ({ ok: false, code: "MESH_OFF" }) };
  let pressed = 0;
  const link = { up: false, state: "offline", code: "offline" };
  svc.appServer = { getService: async () => ({ getLinkStatus: async () => link, retryNow: async () => { pressed += 1; return { result: "offline", link }; } }) };
  svc.enrolled = true;
  const offline = await svc.retryLink();
  assert.deepEqual([offline.result, offline.status.agentLink.label], ["offline", "Joined, no internet"]);
  assert.match(offline.message, /no internet connection/);
  svc.enrolled = false;
  svc._loadMachineEnrollment = async () => {};
  svc._hasPendingPortalLeave = async () => false;
  assert.equal((await svc.retryLink()).result, "not-joined");
  assert.equal(pressed, 1);
});

test("os-cfg and the Assistant have the same reconnect command", async () => {
  const { ACCOUNT_CLI } = await import("../src/server/ai/commands/cli/account.js");
  assert.deepEqual(ACCOUNT_CLI.commands.reconnect?.to({}), { rpc: "SupernetRpc.retryConnection", params: {} });
});

test("on real sockets: a manager that restarts, and a proxy that never answers", { skip: typeof Bun === "undefined" && "ws is Bun's own module" }, async (t) => {
  const { WebSocketServer } = await import("ws");
  let seen = 0;
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  wss.on("connection", (ws) => {
    seen += 1;
    ws.on("message", (raw) => { if (JSON.parse(raw).type === "heartbeat") ws.send(JSON.stringify({ type: "heartbeat-ack" })); });
  });
  t.after(() => wss.close());
  const { svc } = await channel(t, `http://127.0.0.1:${wss.address().port}`, { config: { realSockets: true, connectDeadlineMs: 1000 } });
  await until(async () => (await svc.getLinkStatus()).up, "first link");
  for (const ws of wss.clients) ws.terminate();
  await until(() => svc._reconnectTimer, "a next attempt after the drop");
  assert.equal(svc._link.code, "interrupted");
  assert.equal((await svc.retryNow()).result, "connected");
  assert.equal(seen, 2);

  const held = new Set();
  const silent = net.createServer((socket) => { held.add(socket); socket.on("error", () => {}); });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const s of held) s.destroy(); silent.close(); });
  const { svc: stuck } = await channel(t, `http://127.0.0.1:${silent.address().port}`, { config: { realSockets: true, connectDeadlineMs: 300 } });
  await until(() => stuck._reconnectTimer, "a next attempt after no answer");
  assert.equal(stuck._link.code, "unreachable");
});

test("on a real socket, a 503 with Retry-After is read and waited for", { skip: !process.versions.bun && "ws is Bun's module" }, async (t) => {
  const http = await import("node:http");
  const server = http.createServer();
  let asked = 0;
  server.on("upgrade", (_request, socket) => { asked += 1; socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 90\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { svc } = await channel(t, `http://127.0.0.1:${server.address().port}`, { config: { realSockets: true, connectDeadlineMs: 3000 } });
  await until(() => svc._reconnectTimer, "the attempt ended and left a next one");
  await sleep(100);
  const wait = svc._link.nextAttemptAt - Date.now();
  assert.ok(wait > 88_000 && wait < 114_000, String(wait));
  assert.equal(svc._link.code, "busy");
  assert.equal(asked, 1);
});
