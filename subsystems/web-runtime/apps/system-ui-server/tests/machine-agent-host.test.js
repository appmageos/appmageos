// The machine agent's real app server with the real PlatformCapabilityService, OnlineGate and
// AgentConnectionService. In 0.3.0 no connectivity change reached this process: a computer that
// booted before its Wi-Fi kept "offline" for good, and after the next server drop never tried again.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentAppServer } from "../src/server/helpers/machine-agent-control.js";
import PlatformCapabilityService from "../src/server/services/PlatformCapabilityService.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";

const root1 = (state, generation) => ({ schemaVersion: 1, generation, operational: {}, observedAt: Date.now(),
  connectivity: { state, reason: state, captivePortalUrl: null, clockSuspect: false, since: 1, generation } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(10); }
  assert.fail(`timed out: ${what}`);
}

/** The machine agent as main.js builds it; only Root1 (`network.state`) and the socket are stand-ins. */
async function agent(t, network, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "machine-agent-host-"));
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ agentManagerUrl: "http://portal.test", machineId: "m1", subscriptionId: "s1" }));
  await writeFile(path.join(dir, "token"), "test-token");
  const services = new Map();
  const appServer = createAgentAppServer(services);
  const platform = new PlatformCapabilityService(appServer);
  let generation = 1;
  platform._watch = () => {};
  platform.invoke = async () => root1(network.state, generation);
  /** What `appmage-rootctl platform-watch` prints on a change. */
  network.change = (state) => { network.state = state; platform._acceptState(root1(state, ++generation)); };
  network.attempts = [];
  class Socket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      network.attempts.push(network.state);
      network.socket = this;
      setImmediate(() => {
        if (network.state !== "available") { this.emit("error", new Error("getaddrinfo ENOTFOUND portal.test")); this.terminate(); return; }
        this.readyState = 1;
        this.emit("open");
      });
    }
    send(raw) { if (JSON.parse(raw).type === "heartbeat") setImmediate(() => this.emit("message", JSON.stringify({ type: "heartbeat-ack", machineId: "m1", at: Date.now() }))); }
    close() { this.terminate(); }
    terminate() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", 1006, ""); }
  }
  const svc = new AgentConnectionService(appServer, { allowSystemUser: true, configPath: path.join(dir, "config.json"), tokenPath: path.join(dir, "token"),
    statusPath: path.join(dir, "connected"), ...options });
  svc._loadWebSocket = async () => Socket;
  Object.assign(svc, { _collectMetrics: async () => ({}), _supernetStatus: async () => ({}), _linkedLogins: async () => [], _getActivePhysicalUser: async () => null });
  services.set("PlatformCapabilityService", platform);
  services.set("AgentConnectionService", svc);
  t.after(async () => { svc.disconnect({ reconnect: false }); await platform.destroy(); await svc._statusWrite; await rm(dir, { recursive: true, force: true }); });
  await platform.initialize();
  await svc.initialize();
  return { svc, platform };
}

const up = (svc) => svc._link.state === "connected";

test("booted offline, then online, then the server drops, then offline and back: it reconnects each time", { timeout: 20_000 }, async (t) => {
  const network = { state: "unavailable" };
  const { svc } = await agent(t, network);
  await until(() => svc._link.state === "offline", "the offline start is known");
  assert.deepEqual(network.attempts, [], "no attempt without internet");

  network.change("available");
  await until(() => up(svc), "connects when the network comes up");

  network.socket.terminate(); // the agent manager restarts
  await until(() => !up(svc), "the drop is seen");
  assert.ok(svc._reconnectTimer, "a next attempt is scheduled");
  svc._reconnectAttempt = 0;
  await until(() => up(svc), "reconnects after the server drop", 8000);

  network.change("unavailable"); // sleep, or Wi-Fi off
  network.socket.terminate();
  await until(() => svc._link.state === "offline", "offline again");
  network.change("available");
  await until(() => up(svc), "connects when back");
  assert.ok(network.attempts.every((state) => state === "available"), network.attempts.join());
});

test("at boot the first attempt waits for the first connectivity answer instead of failing on DNS", async (t) => {
  const network = { state: "unknown" };
  const { svc } = await agent(t, network);
  await sleep(150);
  assert.deepEqual(network.attempts, []);
  network.change("available");
  await until(() => up(svc), "connects on the first answer");
  await sleep(50);
  assert.deepEqual(network.attempts, ["available"], "one attempt, not one per path");
});

test("a signal that stays unknown delays the first attempt only for so long", async (t) => {
  const network = { state: "unknown" };
  await agent(t, network, { firstStateWaitMs: 120 });
  await sleep(40);
  assert.equal(network.attempts.length, 0);
  await until(() => network.attempts.length === 1, "tries anyway");
});

test("a host without an event bus fails at start, and says so above info", async () => {
  for (const appServer of [{}, { io: { emit() {} } }, { eventManager: { emit() {} } }, { getEventManager: () => ({ emit() {} }) }]) {
    const platform = new PlatformCapabilityService(appServer);
    const errors = [];
    platform.log = { error: (message) => errors.push(message), warn() {}, info() {}, debug() {} };
    platform._watch = () => assert.fail("started without a bus");
    await assert.rejects(platform.initialize(), /no event bus/);
    assert.equal(errors.length, 1);
  }
});

test("offline and online again are logged at a level a release image keeps", async (t) => {
  const network = { state: "available" };
  const { svc } = await agent(t, network);
  await until(() => up(svc), "up");
  const kept = [];
  svc.log = { info() {}, debug() {}, error: (m) => kept.push(m), warn: (m) => kept.push(m) };
  network.change("unavailable");
  network.socket.terminate();
  await until(() => kept.some((m) => /waiting: offline \(unavailable/.test(m)), "waiting: offline");
  network.change("available");
  await until(() => kept.some((m) => /online again; connecting now/.test(m)), "online again");
});
