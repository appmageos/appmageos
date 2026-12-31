// Wake sources start with the session, and monitors stream a source and wake the
// agent on a match.
import "./support/real-session.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { AgentTriggerRunner } from "../src/server/ai/triggers/AgentTriggerRunner.js";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";
import { AgentMonitor, normalizeMonitorConfig, journalArgv } from "../src/server/ai/triggers/AgentMonitor.js";
import { AgentSandbox } from "../src/server/ai/sandbox/AgentSandbox.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** An AIAgentService with only what wake sources use; converse records who it ran as. */
function bootedService(configDir) {
  const service = Object.create(AIAgentService.prototype);
  service.log = log;
  service.contextManager = new RequestContext();
  service.appServer = { io: { on() {}, off() {}, emit() {} }, getService: async () => null };
  service.identity = {
    requireCurrentUser: () => {
      const user = service.contextManager.get("osUser");
      if (!user) throw new Error("Authenticated OS user context is required.");
      return user;
    },
  };
  service.osConfig = { getCurrentUserConfigDir: () => configDir };
  service.turns = [];
  service.converse = async (threadId, text, options) => {
    service.turns.push({ threadId, text, kind: options.wakeKind, coalesceKey: options.coalesceKey, user: service.identity.requireCurrentUser().username });
    return { type: "queued" };
  };
  return service;
}

test("regression: a schedule trigger created before a restart fires after it without any Assistant use", async (t) => {
  if (!(os.userInfo().uid >= 1000)) return t.skip("needs a regular user account");
  const configDir = tmp("agent-wake-");
  // Before the restart: a trigger that is now due.
  await new AgentTriggerStore(configDir).create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: new Date(Date.now() - 1000).toISOString() }, instruction: "check the backup" });
  // After it: a fresh service; nobody calls the Assistant. Startup starts the wake sources.
  const service = bootedService(configDir);
  assert.equal(service.startWakeSources(), true);
  t.after(() => service.triggerRunner?.stop());
  await service.triggerRunner._sweep();
  assert.equal(service.turns.length, 1);
  assert.equal(service.turns[0].threadId, "t1");
  assert.equal(service.turns[0].kind, "trigger", "queued on the thread's run queue as a trigger item");
  assert.equal(service.turns[0].user, os.userInfo().username, "ran as the session's owner, with no request context");
  assert.match(service.turns[0].text, /check the backup/);
  assert.equal((await service.triggerStore.list())[0].enabled, false, "a one-off schedule fires once");
});

function fakeSource() {
  const stdout = new PassThrough();
  let exit;
  const exited = new Promise((resolve) => { exit = resolve; });
  return { stdout, exited, exit, stopped: false, async stop() { this.stopped = true; } };
}

test("a monitor wakes on matching lines only, and batches matches inside its rate limit", async () => {
  const source = fakeSource();
  const matches = [];
  const monitor = new AgentMonitor({
    trigger: { id: "m1", targetThreadId: "t1", config: { source: "command", command: "x", pattern: "error", caseSensitive: false, rateLimitMs: 150, timeoutMs: 60_000 } },
    spawnSource: async () => source,
    onMatch: (text, info) => matches.push({ text, count: info.count }),
    onEnd: () => {},
  });
  await monitor.start();
  source.stdout.write("all good\nERROR: disk full\n");
  await until(() => matches.length === 1);
  source.stdout.write("error two\nfine\nerror three\n");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(matches.length, 1, "nothing more until the rate limit window ends");
  await until(() => matches.length === 2, 1000);
  assert.equal(matches[1].count, 2);
  assert.match(matches[1].text, /error two\nerror three/);
  assert.match(matches[0].text, /disk full/);
  await monitor.stop();
  assert.equal(source.stopped, true);
});

test("a monitor ends once, when its source exits or its time runs out", async () => {
  const source = fakeSource();
  const ends = [];
  const monitor = new AgentMonitor({
    trigger: { id: "m2", config: { source: "command", command: "x", pattern: "x", rateLimitMs: 10, timeoutMs: 60_000 } },
    spawnSource: async () => source, onMatch() {}, onEnd: (text, info) => ends.push({ text, info }),
  });
  await monitor.start();
  source.exit(3);
  await until(() => ends.length === 1);
  assert.match(ends[0].text, /exit code 3/);
  const timed = new AgentMonitor({
    trigger: { id: "m3", config: { source: "command", command: "x", pattern: "x", rateLimitMs: 10, timeoutMs: 50 } },
    spawnSource: async () => fakeSource(), onMatch() {}, onEnd: (text, info) => ends.push({ text, info }),
  });
  await timed.start();
  await until(() => ends.length === 2);
  assert.equal(ends[1].info.timedOut, true);
});

test("the runner starts monitors, queues matches as coalescing monitor items, and disables an ended monitor with its reason", async () => {
  const store = new AgentTriggerStore(tmp("agent-mon-"));
  const trigger = await store.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "monitor", instruction: "tell me about errors",
    config: { ...normalizeMonitorConfig({ source: "journal", unit: "demo.service", pattern: "fail" }), rateLimitMs: 10 } });
  const source = fakeSource();
  const turns = [];
  let ownerRuns = 0;
  const runner = new AgentTriggerRunner({ appServer: { io: { on() {}, off() {} }, getService: async () => null }, store, log,
    agentService: { converse: async (threadId, text, options) => { turns.push({ threadId, text, ...options }); } },
    runAsOwner: (fn) => { ownerRuns += 1; return fn(); },
    spawnSource: async (t) => { assert.equal(t.id, trigger.id); return source; } });
  await runner.resync();
  source.stdout.write("unit failed to start\n");
  await until(() => turns.length === 1);
  assert.equal(turns[0].wakeKind, "monitor");
  assert.equal(turns[0].coalesceKey, `monitor:${trigger.id}`);
  assert.match(turns[0].text, /unit failed to start/);
  assert.ok(ownerRuns >= 2, "the source and the turn both run as the session owner");
  source.exit(0);
  await until(() => turns.length === 2);
  const ended = await store.get(trigger.id);
  assert.equal(ended.enabled, false);
  assert.match(ended.endReason, /source ended/);
  runner.stop();
});

test("a monitor whose source cannot start is disabled with the reason instead of retried", async () => {
  const store = new AgentTriggerStore(tmp("agent-mon-"));
  const trigger = await store.create({ type: "monitor", instruction: "x", config: normalizeMonitorConfig({ source: "command", command: "tail -f x", pattern: "x" }) });
  const runner = new AgentTriggerRunner({ appServer: { io: { on() {}, off() {} } }, store, log, agentService: { converse: async () => {} },
    spawnSource: async () => { throw new Error("refused by this thread's permission profile"); } });
  await runner.resync();
  const after = await store.get(trigger.id);
  assert.equal(after.enabled, false);
  assert.match(after.endReason, /Could not start: refused by this thread's permission profile/);
});

test("monitor config validation, limits and the journal argument vector", () => {
  assert.throws(() => normalizeMonitorConfig({ source: "nope", pattern: "x" }), /source/);
  assert.throws(() => normalizeMonitorConfig({ source: "journal", unit: "a b; rm", pattern: "x" }), /unit/);
  assert.throws(() => normalizeMonitorConfig({ source: "command", command: "ls", pattern: "(" }), /regular expression/);
  assert.throws(() => normalizeMonitorConfig({ source: "file", path: "relative.log", pattern: "x" }), /absolute/);
  const c = normalizeMonitorConfig({ source: "command", command: "ping x", pattern: "x", rateLimitMs: 1, timeoutMs: 10 ** 12 });
  assert.equal(c.rateLimitMs, 5000);
  assert.equal(c.timeoutMs, 7 * 24 * 3600_000);
  assert.deepEqual(journalArgv({ unit: "foo.service", userUnit: true }), ["--user", "-u", "foo.service", "-f", "-n", "0", "-o", "cat", "--no-pager"]);
});

test("a command monitor runs in the thread's sandbox: it streams output and cannot see hidden files", async (t) => {
  const caps = await new AgentSandbox({ runtimeDir: tmp("agent-mon-caps-") }).capabilities();
  if (!caps.ok) return t.skip(`sandbox unavailable here: ${caps.error}`);
  const home = path.join(tmp("agent-mon-sbx-"), "home");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_test"), "SECRET-KEY\n");
  const registry = new AgentToolRegistry({}, log);
  registry.sandbox = new AgentSandbox({ runtimeDir: path.join(path.dirname(home), "runtime") });
  t.after(() => registry.sandbox.releaseAll());
  const source = await registry.spawnSandboxed("t-mon", `sh -c 'echo tick; cat ~/.ssh/id_test 2>&1 || echo HIDDEN; echo APPMAGE_AGENT_SANDBOX=$APPMAGE_AGENT_SANDBOX'`, { profile: BUILT_IN_PROFILES[0], homeDir: home });
  let out = "";
  source.stdout.on("data", (chunk) => { out += chunk; });
  const code = await source.exited;
  assert.equal(code, 0, out);
  assert.match(out, /tick/);
  assert.doesNotMatch(out, /SECRET-KEY/);
  assert.match(out, /APPMAGE_AGENT_SANDBOX=1/);
  await source.stop();
});
