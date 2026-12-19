// A service that is only slow is never refused (slow USB stick, found on a test VM 2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { RequestContext } from "../../src/session/RequestContext.js";
import { DEFAULT_LIMITS } from "../../src/shared/protocol.js";

const later = (ms) => new Promise(resolve => setTimeout(resolve, ms));
function setup(waits) {
  const context = new RequestContext(), events = [];
  return { registry: new ServiceRegistry(waits && { waits }), context, events,
    server: { getContextManager: () => context, eventManager: { emit: (topic) => events.push(topic) } } };
}
/** A service that takes `ms` to start, and counts its starts and stops. */
function slow(ms, count, needs) {
  return class { constructor(server) { this.server = server; count.made = (count.made || 0) + 1; }
    async initialize() { if (needs) this.needed = await this.server.getService(needs); await later(ms); }
    destroy() { count.stopped = (count.stopped || 0) + 1; } };
}

test("an essential service that takes 10 s: the session opens after 4 s, and everything that needs it works", { timeout: 30_000 }, async () => {
  const { registry, server } = setup(), settings = {}, apps = {};
  server.getService = (name) => registry.getService(name);
  registry.registerService("Settings", slow(10_000, settings), { eager: true });
  registry.registerService("Apps", slow(1, apps, "Settings"), { eager: true });
  const began = performance.now();
  await registry.initialize(server);
  const opened = performance.now() - began;
  assert.ok(opened > 3_500 && opened < 5_500, `opened after ${opened}`);
  const [one, two] = await Promise.all([registry.getService("Settings"), registry.getService("Apps")]);
  assert.equal(two.needed, one);
  assert.ok(performance.now() - began < 12_000);
  assert.deepEqual([settings, apps], [{ made: 1 }, { made: 1 }]);
  await registry.destroy();
});

test("an action waits for a slow service; when its wait runs out it is told so, and the start goes on", async () => {
  const { registry, server } = setup({ actionMs: 60 }), count = {};
  registry.registerService("Box", slow(150, count), { onDemand: true });
  await registry.initialize(server);
  await assert.rejects(registry.getService("Box"), { code: "SERVICE_STARTING", message: "This computer is still starting up. Try again in a minute." });
  await assert.rejects(registry.getService("Box"), { code: "SERVICE_STARTING" });
  await later(60);
  assert.ok(await registry.getService("Box"));
  assert.deepEqual(count, { made: 1 });
  await registry.destroy();
});

test("the desktop path never adds up waits, and is told when the late service is ready", async () => {
  const { registry, server, context, events } = setup({ desktopMs: 40 }), count = {};
  registry.registerService("Box", slow(200, count), { onDemand: true });
  await registry.initialize(server);
  await registry.startDeferred();
  events.length = 0;
  const ask = () => context.run({ desktopPath: true }, () => registry.getService("Box"));
  const began = performance.now();
  for (let turn = 0; turn < 4; turn += 1) await assert.rejects(ask(), { code: "SERVICE_STARTING" });
  assert.ok(performance.now() - began < 120, "four callers wait once together");
  assert.ok(await registry.getService("Box"));
  await later(1);
  assert.deepEqual(events, ["ALL_SERVICES_READY"]);
  await registry.destroy();
});

test("a start that really fails is refused for a while and not repeated", async () => {
  const { registry, server } = setup(); let made = 0;
  registry.registerService("Broken", class { constructor() { made += 1; } async initialize() { throw new Error("no disk"); } }, { onDemand: true });
  await registry.initialize(server);
  await assert.rejects(registry.getService("Broken"), { code: "SERVICE_INIT_FAILED", message: /no disk/ });
  await assert.rejects(registry.getService("Broken"), { code: "SERVICE_INIT_FAILED" });
  assert.equal(made, 1);
  await registry.destroy();
});

test("two services that wait for each other's start end with an answer, not a hang", { timeout: 5_000 }, async () => {
  const { registry, server } = setup({ desktopMs: 50, actionMs: 400 });
  server.getService = (name) => registry.getService(name);
  const pair = (needs) => class { constructor(s) { this.s = s; } async initialize() { await later(5); await this.s.getService(needs); } };
  registry.registerService("A", pair("B"), { onDemand: true });
  registry.registerService("B", pair("A"), { onDemand: true });
  await registry.initialize(server);
  const ended = await Promise.allSettled([registry.getService("A"), registry.getService("B")]);
  assert.ok(ended.every(({ status }) => status === "rejected"));
  await registry.destroy();
});

test("an action's wait ends before the request limit", async () => {
  const { registry, server } = setup({ desktopMs: 1 });
  registry.registerService("Never", class { initialize() { return new Promise(() => {}); } }, { onDemand: true });
  await registry.initialize(server);
  const real = globalThis.setTimeout, asked = [];
  globalThis.setTimeout = (work, ms, ...rest) => { asked.push(ms); return real(work, Math.min(ms, 5), ...rest); };
  try { await assert.rejects(registry.getService("Never"), { code: "SERVICE_STARTING" }); } finally { globalThis.setTimeout = real; }
  assert.ok(Math.max(...asked) >= 20_000 && Math.max(...asked) < DEFAULT_LIMITS.requestTimeoutMs, String(asked));
});
