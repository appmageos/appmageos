// A server update as one was measured on 2026-12-23: the link was lost, the proxy answered 502 for
// 134 s, and the computer came back only 392 s after the loss, because its fifth wait was 5 minutes.
// Runs on a fake clock (timers, performance.now, Date.now), so the waits are the real ones.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AgentConnectionService, * as agent from "../src/server/services/AgentConnectionService.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.UTC(2026, 11, 23);
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Replaces the clock and timers for one test; `advance(ms)` runs what falls due, in order. */
function fakeClock(t, { random = 0.5 } = {}) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval, dateNow: Date.now, random: Math.random };
  const ownNow = Object.getOwnPropertyDescriptor(performance, "now");
  let now = 0;
  const timers = new Set();
  const add = (fn, ms, every) => { const timer = { at: now + Math.max(0, ms || 0), fn, every, unref() { return timer; }, ref() { return timer; } }; timers.add(timer); return timer; };
  const drop = (timer) => { timers.delete(timer); };
  Object.assign(globalThis, { setTimeout: (fn, ms) => add(fn, ms, 0), setInterval: (fn, ms) => add(fn, ms, ms), clearTimeout: drop, clearInterval: drop });
  Date.now = () => START + now;
  Object.defineProperty(performance, "now", { configurable: true, writable: true, value: () => now });
  const clock = {
    random,
    now: () => now,
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        if (next.every) next.at = now + next.every; else timers.delete(next);
        next.fn();
        await settle();
      }
      now = end;
    }
  };
  Math.random = () => clock.random;
  t.after(() => {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, setInterval: real.setInterval, clearInterval: real.clearInterval });
    Date.now = real.dateNow;
    Math.random = real.random;
    if (ownNow) Object.defineProperty(performance, "now", ownNow); else delete performance.now;
  });
  return clock;
}

/** The service with a link that works. `server.answer`: "up", an HTTP status, or "refused". */
async function connected(t, clock) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "control-channel-restart-"));
  await writeFile(path.join(dir, "config.json"), JSON.stringify({ agentManagerUrl: "http://portal.test", machineId: "m1", subscriptionId: "s1" }));
  await writeFile(path.join(dir, "token"), "test-token");
  const server = { answer: "up", retryAfter: null, tries: [], socket: null };
  const local = new EventEmitter();
  const network = { state: "available" };
  const state = () => ({ state: network.state, reason: network.state, captivePortalUrl: null, clockSuspect: false, since: 1, generation: 1 });
  const appServer = { getEventManager: () => ({ local, emit: (topic, data) => local.emit(topic, data) }),
    getService: (name) => (name === "PlatformCapabilityService" ? { getConnectivity: async () => state(), recheckConnectivity: async () => state() } : null) };
  class Socket extends EventEmitter { // the events of `ws`, a refused upgrade included
    constructor() {
      super();
      this.readyState = 0;
      server.tries.push(clock.now());
      server.socket = this;
      setImmediate(() => {
        if (this.readyState !== 0) return;
        if (server.answer === "up") { this.readyState = 1; this.emit("open"); return; }
        if (server.answer === "refused") { this.emit("error", Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:443"), { code: "ECONNREFUSED" })); this.terminate(); return; }
        const response = { statusCode: server.answer, headers: server.retryAfter ? { "retry-after": server.retryAfter } : {} };
        if (this.emit("unexpected-response", {}, response)) return;
        this.emit("error", new Error(`Unexpected server response: ${server.answer}`));
        this.terminate();
      });
    }
    send(raw) { if (JSON.parse(raw).type === "heartbeat") setImmediate(() => this.emit("message", JSON.stringify({ type: "heartbeat-ack", machineId: "m1", at: Date.now() }))); }
    close() { this.terminate(); }
    terminate() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", 1006, ""); }
  }
  const svc = new AgentConnectionService(appServer, { allowSystemUser: true, configPath: path.join(dir, "config.json"), tokenPath: path.join(dir, "token") });
  Object.assign(svc, { _loadWebSocket: async () => Socket, _uptimeMs: () => 24 * 60 * MINUTE, _collectMetrics: async () => ({}), _supernetStatus: async () => ({}),
    _linkedLogins: async () => [], _getActivePhysicalUser: async () => null });
  t.after(async () => { svc.disconnect({ reconnect: false }); await rm(dir, { recursive: true, force: true }); });
  await svc.initialize();
  /** Connecting reads files and loads a module: real time, none on the fake clock. */
  const linked = async () => {
    const end = process.hrtime.bigint() + 4_000_000_000n;
    while (svc._link.state !== "connected" && process.hrtime.bigint() < end) await settle();
    return svc._link.state === "connected";
  };
  assert.ok(await linked(), "the first link");
  server.tries.length = 0;
  const lose = async (answer, retryAfter = null) => { Object.assign(server, { answer, retryAfter }); server.lostAt = clock.now(); server.socket.terminate(); await settle(); };
  const waits = () => server.tries.map((at, i) => at - (i ? server.tries[i - 1] : server.lostAt));
  const accept = (next) => { network.state = next; svc.online.accept(state()); };
  return { svc, server, lose, waits, accept, linked };
}

test("the measured update: back within about a minute of the server, not five", async (t) => {
  const clock = fakeClock(t, { random: 1 }); // the longest jitter
  const { server, lose, linked } = await connected(t, clock);
  await lose(502);
  await clock.advance(134 * SECOND);
  server.answer = "up";
  await clock.advance(76 * SECOND);
  assert.ok(await linked(), `tries at ${server.tries.map((at) => Math.round((at - server.lostAt) / 1000)).join(", ")} s`);
});

for (const answer of [502, 503, 504, "refused"]) {
  test(`${answer}: at most about 60 s for 15 minutes after losing a working link, then the longer waits`, async (t) => {
    const clock = fakeClock(t);
    const { server, lose, waits } = await connected(t, clock);
    await lose(answer);
    await clock.advance(60 * MINUTE);
    const early = waits().filter((_, i) => server.tries[i] - server.lostAt <= 15 * MINUTE);
    assert.ok(early.length >= 14, `${early.length} tries`);
    assert.ok(Math.max(...early) <= 60 * SECOND, early.join());
    assert.equal(waits().at(-1), 5 * MINUTE, waits().join());
  });
}

test("computers that lost the link together don't come back together", async (t) => {
  const clock = fakeClock(t, { random: 0 });
  const { lose, waits } = await connected(t, clock);
  await lose(502);
  await clock.advance(5 * MINUTE);
  const shortest = waits().at(-1);
  clock.random = 1;
  await clock.advance(5 * MINUTE);
  assert.deepEqual([shortest, waits().at(-1)], [45 * SECOND, 75 * SECOND]);
});

test("a link that never worked, and a refused token, keep the longer waits", async (t) => {
  const clock = fakeClock(t);
  const { svc, lose, waits } = await connected(t, clock);
  svc._link.state = "awaiting-ack"; // the socket opened, the portal never acknowledged
  await lose(502);
  await clock.advance(20 * MINUTE);
  assert.equal(waits().at(-1), 5 * MINUTE);
  const other = await connected(t, clock);
  await other.lose(401);
  await clock.advance(12 * MINUTE);
  assert.deepEqual(other.waits().slice(1), [5 * MINUTE, 5 * MINUTE]);
});

test("Retry-After is waited for, spread, also when the network comes back or a view is opened; a press goes ahead", async (t) => {
  const clock = fakeClock(t, { random: 0 });
  const { svc, server, lose, waits, accept } = await connected(t, clock);
  await lose(503, "120");
  await clock.advance(20 * SECOND);
  assert.equal(server.tries.length, 1);
  accept("unavailable");
  await clock.advance(20 * SECOND);
  accept("available");
  await clock.advance(20 * SECOND);
  await svc.retryNow({ opened: true });
  await clock.advance(MINUTE - SECOND);
  assert.equal(server.tries.length, 1, waits().join());
  clock.random = 1; // the next wait gets the most spread
  await clock.advance(5 * SECOND);
  assert.equal(server.tries.length, 2);
  assert.ok(waits()[1] >= 120 * SECOND);
  await clock.advance(120 * SECOND);
  assert.equal(server.tries.length, 2, "spread over the time after it");
  await clock.advance(31 * SECOND);
  assert.equal(server.tries.length, 3);
  const pressed = svc.retryNow();
  await clock.advance(9 * SECOND);
  await pressed;
  assert.equal(server.tries.length, 4);
});

test("Retry-After: seconds or a date, an hour at most, nonsense ignored", () => {
  assert.equal(agent.retryAfterMs("90", START), 90 * SECOND);
  assert.equal(agent.retryAfterMs(new Date(START + 90 * SECOND).toUTCString(), START), 90 * SECOND);
  assert.equal(agent.retryAfterMs("99999999", START), 60 * MINUTE);
  for (const value of [undefined, null, "", "soon", "0", "-5", new Date(START - MINUTE).toUTCString()]) assert.equal(agent.retryAfterMs(value, START), 0, String(value));
});

test("opening a view while disconnected tries at once, at most every 15 s, and never offline", async (t) => {
  const clock = fakeClock(t);
  const { svc, server, lose, accept, linked } = await connected(t, clock);
  await lose(502);
  await clock.advance(110 * SECOND); // tries at 5, 15, 45 and 105 s
  assert.equal(server.tries.length, 4);
  const step = svc._reconnectAttempt;
  await svc.retryNow({ opened: true });
  assert.equal(server.tries.length, 4, "5 s after the last try");
  await clock.advance(11 * SECOND);
  for (let i = 0; i < 5; i += 1) { const opened = svc.retryNow({ opened: true }); await clock.advance(200); await opened; }
  assert.equal(server.tries.length, 5);
  assert.equal(svc._reconnectAttempt, step + 1, "the backoff is not reset");
  accept("unavailable");
  await clock.advance(MINUTE);
  await svc.retryNow({ opened: true });
  assert.equal(server.tries.length, 5, "offline: nothing is tried");
  server.answer = "up";
  accept("available");
  assert.ok(await linked());
});
