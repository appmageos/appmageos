import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { TaskRunnerOverlay } from "../src/client/components/overlays/TaskRunnerOverlay.js";
import { backgroundTaskIdentity } from "../../system-ui-server/src/client/core/BackgroundTaskContract.js";

const job = (id, status = "running", extra = {}) => ({ id, status, startTime: 123, pausable: true, cancellable: true, ...extra });
const decisionId = "11111111-1111-4111-8111-111111111111";
function element(tag = "div", className = "", text = "") {
  return { tagName: tag.toUpperCase(), className, textContent: text, innerHTML: "", isConnected: true, hidden: false, style: {}, dataset: {}, disabled: false, children: [], listeners: new Map(), attributes: {},
    get childElementCount() { return this.children.length; },
    append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); },
    replaceChildren(...items) { this.children.forEach(item => { item.isConnected = false; }); this.children = items; },
    contains(item) { return this === item || this.children.some(child => child.contains(item)); },
    setAttribute(name, value) { this.attributes[name] = String(value); }, getAttribute(name) { return this.attributes[name] || null; },
    addEventListener(name, callback) { this.listeners.set(name, callback); }, removeEventListener(name, callback) { if (this.listeners.get(name) === callback) this.listeners.delete(name); },
    querySelector(selector) { return this.all().find(item => selector.startsWith(".") && item.className.split(" ").includes(selector.slice(1))) || null; },
    all() { return this.children.flatMap(item => [item, ...item.all()]); }
  };
}
async function fixture() {
  const previous = globalThis.document; const events = new EventEmitter(); const socket = new EventEmitter();
  globalThis.document = { createElement: element, head: element(), getElementById: () => null,
    addEventListener: (name, fn) => events.on(name, fn), removeEventListener: (name, fn) => events.off(name, fn) };
  let target = { requestId: "owned", generation: 1 };
  const inventory = { tasks: [], decisions: [] }; const calls = [];
  const owner = new TaskRunnerOverlay({ popoverOnly: true, appClient: { socket, events: { local: { on() {}, off() {} } } }, applicationContract: new ApplicationContract(), readTransientTarget: () => target,
    requestClose: async expected => { assert.deepEqual(expected, target); target = null; owner.deactivate(); } });
  owner.t = key => key; owner.el = element;
  owner.rpc = async (method, input) => {
    calls.push({ method, input });
    if (method === "TaskRunnerRpc.listTasks") { assert.equal(input.strict, true); return structuredClone(inventory.tasks); }
    if (method === "TaskRunnerRpc.listInteractions") return structuredClone(inventory.decisions);
    throw new Error(`Unexpected RPC: ${method}`);
  };
  await owner.initialize();
  return { owner, inventory, calls, events, socket, contract: owner.applicationContract, get target() { return target; }, set target(value) { target = value; },
    async ready() { owner.activate(); await owner.refreshData({ strict: true }); },
    close() { owner.destroy(); owner.applicationContract.destroy(); globalThis.document = previous; } };
}

test("managed Tasks initialization owns its fields, keeps cold readiness honest and removes listeners", async () => {
  const f = await fixture();
  try {
    assert.equal(f.contract.describe().commands.length, 4);
    assert.notEqual(f.contract, f.owner.config.applicationContract);
    assert.equal(f.owner.initializeCapabilities(), f.contract);
    assert.equal(f.contract.describe().commands.length, 4);
    assert.equal(f.contract.read("desktop.tasks.state").value.readiness, "not-loaded"); assert.equal(f.calls.length, 0);
    await f.ready(); assert.equal(f.contract.read("desktop.tasks.state").value.readiness, "ready");
    assert.equal(f.events.listenerCount("keydown"), 0, "The shared transient host owns Escape"); assert.equal(f.socket.listenerCount("task-progress"), 1);
    f.owner.destroy(); assert.equal(f.events.listenerCount("keydown"), 0); assert.equal(f.socket.listenerCount("task-progress"), 0);
    assert.equal(f.owner._commandBindings.size, 0);
  } finally { f.close(); }
});
test("Tasks close button uses its exact host callback without borrowing the host command engine", async () => {
  const f = await fixture();
  try {
    await f.ready();
    const button = f.owner.closeButton();
    assert.notEqual(f.contract, f.owner.config.applicationContract);
    assert.equal(f.contract.commands.has("desktop.overlay.dismiss"), false);
    button.listeners.get("click")();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.target, null); assert.equal(f.owner.active, false);
    assert.equal(f.contract.destroyed, false, "Closing a cached popup does not destroy its component");
    assert.equal(f.owner.config.applicationContract.commands.size, 0);
  } finally { f.close(); }
});
test("canonical errors stay unavailable, are visible to humans and recover with the shared refresh", async () => {
  const f = await fixture();
  try {
    await f.ready(); const original = f.owner.rpc;
    f.owner.rpc = async () => { throw new Error("backend offline"); };
    await assert.rejects(f.owner.refreshData({ strict: true }), /backend offline/);
    assert.equal(f.contract.read("desktop.tasks.state").value.readiness, "error");
    assert.ok(f.owner.element.querySelector(".ofm-tr-error"));
    assert.equal(f.owner.element.querySelector(".ofm-tr-empty-text").textContent, "Background operations unavailable");
    f.owner.rpc = original;
    const result = await f.contract.execute("desktop.tasks.refresh", { target: f.target });
    assert.equal(result.verification.passed, true); assert.equal(f.owner.loadError, null);
  } finally { f.close(); }
});
test("late lifecycle reads cannot publish; simultaneous refreshes share one canonical flight", async () => {
  const f = await fixture(); let finish; let reads = 0;
  try {
    f.owner.rpc = async method => { if (method === "TaskRunnerRpc.listTasks") { reads++; return new Promise(resolve => { finish = resolve; }); } return []; };
    f.owner.activate();
    const joined = f.owner.refreshData({ strict: true }); assert.equal(reads, 1);
    f.owner.deactivate(); finish([job("late")]);
    await assert.rejects(joined, { code: "STALE_TARGET" });
    assert.equal(f.owner.tasks.length, 0); assert.equal(f.owner.dataReady, false);
  } finally { f.close(); }
});
test("bounded state excludes private fields and unsupported root controls, and mounted bindings do not leak", async () => {
  const f = await fixture();
  try {
    f.inventory.tasks = Array.from({ length: 105 }, (_, index) => job(`job-${index}`, "running", { systemJob: true, title: "private-file", metadata: { secret: "never" }, progress: 150 }));
    await f.ready(); const state = f.contract.read("desktop.tasks.state").value;
    assert.equal(state.tasks.items.length, 100); assert.equal(state.tasks.total, 105); assert.equal(state.tasks.truncated, true);
    assert.deepEqual(state.tasks.items[0].operations, ["cancel"]); assert.equal(state.tasks.items[0].progress, 100);
    assert.equal(JSON.stringify(state).includes("private-file"), false); assert.equal(JSON.stringify(state).includes("never"), false);
    const bindings = f.owner._commandBindings.size;
    for (let repeat = 0; repeat < 3; repeat++) { f.owner.render(); assert.equal(f.owner._commandBindings.size, bindings); }
  } finally { f.close(); }
});
test("job control verifies owning state and rejects stale or unsupported jobs without a mutation", async () => {
  const f = await fixture(); let mutations = 0;
  try {
    f.inventory.tasks = [job("local"), job("root", "running", { systemJob: true })]; const original = f.owner.rpc;
    f.owner.rpc = async (method, input) => {
      if (method === "TaskRunnerRpc.pauseTask") { mutations++; assert.equal(input.expected.startTime, 123); f.inventory.tasks[0].status = "paused"; return { success: true }; }
      return original(method, input);
    };
    await f.ready();
    const result = await f.contract.execute("desktop.tasks.job.control", { target: f.target, job: backgroundTaskIdentity(f.inventory.tasks[0]), operation: "pause" });
    assert.equal(result.verification.passed, true); assert.equal(result.verification.evidence.scope, "canonical-task-model"); assert.equal(mutations, 1);
    await assert.rejects(f.contract.execute("desktop.tasks.job.control", { target: f.target, job: backgroundTaskIdentity(f.inventory.tasks[1]), operation: "pause" }), { code: "CONTROL_NOT_ACTIONABLE" });
    await assert.rejects(f.contract.execute("desktop.tasks.job.control", { target: f.target, job: { ...backgroundTaskIdentity(f.inventory.tasks[0]), startTime: 124 }, operation: "resume" }), { code: "STALE_TARGET" });
    assert.equal(mutations, 1);
  } finally { f.close(); }
});
test("history binds its revision, preserves newly completed jobs and refuses changed snapshots", async () => {
  const f = await fixture(); let cleared = 0;
  try {
    f.inventory.tasks = [job("old", "completed"), job("active"), job("cloud", "completed", { channel: "sync" })]; const original = f.owner.rpc;
    f.owner.rpc = async (method, input) => {
      if (method === "TaskRunnerRpc.clearHistory") {
        cleared++; assert.deepEqual(input.targets.map(item => item.id), ["old"]);
        f.inventory.tasks = f.inventory.tasks.filter(item => item.id !== "old"); f.inventory.tasks.push(job("late", "completed"));
        return { success: true, removedIds: ["old"] };
      }
      return original(method, input);
    };
    await f.ready(); const revision = f.owner.history.revision;
    assert.equal((await f.contract.execute("desktop.tasks.history.clear", { target: f.target, revision })).verification.passed, true);
    assert.deepEqual(f.inventory.tasks.map(item => item.id), ["active", "cloud", "late"]); assert.equal(cleared, 1);
    await assert.rejects(f.contract.execute("desktop.tasks.history.clear", { target: f.target, revision }), { code: "STALE_TARGET" }); assert.equal(cleared, 1);
  } finally { f.close(); }
});
test("decision approval cancellation never mutates and a changed popup revokes the issued token", async () => {
  const f = await fixture(); let responded = 0; let revoked = 0;
  const record = { requestId: decisionId, generation: 1, state: "pending", actions: ["keep-blocked"] };
  try {
    f.inventory.decisions = [record]; const original = f.owner.rpc;
    f.owner.rpc = async (method, input) => {
      if (method === "TaskRunnerRpc.getInteraction") return record;
      if (method === "TaskRunnerRpc.respondInteraction") { responded++; return {}; }
      if (method === "OSElevationRpc.revokeElevationToken") { revoked++; return {}; }
      return original(method, input);
    };
    await f.ready(); const input = { target: f.target, requestId: decisionId, generation: 1, action: "keep-blocked" };
    f.owner.requestElevationForApp = async () => null;
    await assert.rejects(f.contract.execute("desktop.tasks.interaction.respond", input), { code: "APPROVAL_CANCELLED" }); assert.equal(responded, 0);
    f.owner.requestElevationForApp = async () => { f.target = { requestId: "replacement", generation: 2 }; return "owned-token"; };
    await assert.rejects(f.contract.execute("desktop.tasks.interaction.respond", input), { code: "STALE_TARGET" });
    assert.equal(responded, 0); assert.equal(revoked, 1);
  } finally { f.close(); }
});
test("decision success verifies exact resolved generation through an independent owning read", async () => {
  const f = await fixture(); let revoked = 0;
  let record = { requestId: decisionId, generation: 1, state: "pending", actions: ["keep-blocked"] };
  try {
    f.inventory.decisions = [record]; const original = f.owner.rpc;
    f.owner.requestElevationForApp = async () => "owned-token";
    f.owner.rpc = async (method, input) => {
      if (method === "TaskRunnerRpc.getInteraction") return record;
      if (method === "TaskRunnerRpc.respondInteraction") { assert.equal(input.generation, 1); record = { ...record, generation: 2, state: "resolved", resolution: { action: "keep-blocked" } }; return { accepted: true }; }
      if (method === "OSElevationRpc.revokeElevationToken") { revoked++; return {}; }
      return original(method, input);
    };
    await f.ready();
    const result = await f.contract.execute("desktop.tasks.interaction.respond", { target: f.target, requestId: decisionId, generation: 1, action: "keep-blocked" });
    assert.equal(result.verification.passed, true); assert.equal(revoked, 1);
  } finally { f.close(); }
});
