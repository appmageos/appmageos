// SHOWCASE-bugs (2026-12-09): an installed (user-built) app's window was not a UI Controller surface, so a
// person-like beat ("add Netflix by hand") could not be driven with os-cfg ui. The app SDK now registers the
// window over its own origin's transport; the session binds it to the app's identity.
import test from "node:test";
import assert from "node:assert/strict";
import UiControllerService from "../src/server/services/UiControllerService.js";

function service() {
  const s = Object.create(UiControllerService.prototype);
  s.clients = new Map(); s.externalTargets = new Map(); s.generations = new Map(); s.pending = new Map();
  s.rawAutomationEnabled = () => true;
  return s;
}
const socket = (id, identity) => { const sent = []; return { id, data: identity, sent, emit: (topic, data) => sent.push([topic, data]) }; };

test("an installed app's window registers as app:<its id> and nothing else", () => {
  const s = service();
  const app = socket("ws-1", { appId: "local.me.Subs", trust: "local" });
  // It claims to be the desktop and another app: it is registered as itself.
  const reg = s.registerClient(app, { surface: "desktop", instanceId: "c1", controllerInstanceId: "c1", appId: "org.appmage.Settings", windowInstanceId: "settings", readinessPhase: "ready",
    semantic: { commands: [{ id: "subscription.add", name: "subscription.add" }] } });
  assert.equal(reg.surface, "app:local.me.Subs");
  assert.equal(reg.appId, "local.me.Subs");
  assert.equal(reg.windowInstanceId, "app-local.me.Subs");
  assert.equal(reg.installedApp, true);
  assert.deepEqual(s.surfaces({ detail: "compact" }).map((t) => [t.surface, t.commandCount]), [["app:local.me.Subs", 1]]);
  assert.equal(s.describeCompactTarget({ appId: "local.me.Subs" }).surface, "app:local.me.Subs");
  // A first-party page (no trust on its identity) keeps the surface it reports.
  assert.equal(s.registerClient(socket("ws-2", { appId: "os-core" }), { surface: "desktop", instanceId: "d1" }).surface, "desktop");
});

test("only the connection a command went to can answer it", async () => {
  const s = service();
  const app = socket("ws-1", { appId: "local.me.Subs", trust: "local" });
  s.registerClient(app, { surface: "x", instanceId: "c1", readinessPhase: "ready" });
  const running = s.runBatch("app:local.me.Subs", [{ action: "click", selector: "#add" }], 2000, { actor: null });
  await new Promise((r) => setTimeout(r, 0));
  const [topic, command] = app.sent.find(([t]) => t === "ui-controller:command");
  assert.equal(topic, "ui-controller:command");
  assert.equal(s.receiveResult(socket("ws-other", { appId: "local.me.Other", trust: "local" }), { requestId: command.requestId, ok: true, results: [] }), false, "another app cannot answer");
  assert.equal(s.receiveResult(app, { requestId: command.requestId, ok: true, results: [{ ok: true }] }), true);
  assert.equal((await running).ok, true);
});

test("the app page runs selector steps and its command fields; human-only stays the person's", async () => {
  const { AppUiController, runStep } = await import("../../../packages/app-sdk/src/client/ui-controller.js");
  const prior = { window: globalThis.window, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, location: globalThis.location, Event: globalThis.Event, InputEvent: globalThis.InputEvent };
  const events = [];
  const input = { tagName: "INPUT", id: "name", classList: [], attributes: [], value: "", type: "text", focus() {}, closest: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }), dispatchEvent: (e) => events.push(e.type), textContent: "" };
  const approve = { tagName: "BUTTON", id: "ok", classList: [], attributes: [], focus() {}, click() { events.push("pressed"); }, closest: (sel) => (sel === "[data-human-only]" ? approve : null), getBoundingClientRect: () => ({ width: 10, height: 10 }), dispatchEvent() {}, textContent: "Approve", scrollIntoView() {} };
  globalThis.document = { readyState: "complete", activeElement: null, title: "Subs", querySelector: (sel) => ({ "#name": input, "#ok": approve })[sel] ?? null, querySelectorAll: () => [input] };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  globalThis.window = { innerWidth: 1280, innerHeight: 800 };
  globalThis.location = { protocol: "http:", host: "abc.app.localhost:7070", pathname: "/", search: "", href: "http://abc.app.localhost:7070/" };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.InputEvent = class { constructor(type) { this.type = type; } };
  try {
    assert.equal((await runStep({ action: "type", selector: "#name", value: "Netflix" })).value, "Netflix");
    await assert.rejects(runStep({ action: "click", selector: "#ok" }, "assistant"), { code: "HUMAN_ONLY" });
    await runStep({ action: "click", selector: "#ok" }); // the developer's own os-cfg (no actor) may press it
    assert.ok(events.includes("pressed"));
    await assert.rejects(runStep({ action: "eval", code: "return 1" }), { code: "OPERATION_NOT_SUPPORTED" });

    const sent = [];
    const ran = [];
    const appmage = { appId: async () => "local.me.Subs", commands: { list: () => ["subscription.add"], run: async (id, value) => { ran.push([id, value]); return { ok: true, verified: true, result: { added: value.name } }; } } };
    const ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
    const controller = new AppUiController(appmage, { connect: () => ws });
    controller.appId = "local.me.Subs";
    controller.ws = ws;
    controller.register();
    const reg = sent.at(-1);
    assert.equal(reg.topic, "ui-controller:register");
    assert.equal(reg.data.surface, "app:local.me.Subs");
    assert.deepEqual(reg.data.semantic.commands.map((c) => c.id), ["subscription.add"]);
    controller.receive(JSON.stringify({ v: 1, type: "event", topic: "ui-controller:registered", data: { controllerInstanceId: controller.instanceId, generation: 2 } }));
    controller.receive(JSON.stringify({ v: 1, type: "event", topic: "ui-controller:command", data: { requestId: "r1", instanceId: controller.instanceId, generation: 2, steps: [{ action: "semantic", kind: "command", id: "subscription.add", value: { name: "Netflix" } }] } }));
    await new Promise((r) => setTimeout(r, 0));
    const result = sent.find((m) => m.topic === "ui-controller:result").data;
    assert.equal(result.ok, true);
    assert.equal(result.generation, 2);
    assert.deepEqual(result.results[0].value.verification, { supported: true, passed: true, evidence: { added: "Netflix" } });
    assert.deepEqual(ran, [["subscription.add", { name: "Netflix" }]]);
  } finally { Object.assign(globalThis, prior); }
});

test("selector steps reach into the app shell's open shadow root; human-only crosses it", async () => {
  // Live (default VM): the habit tracker's window is <app-root> with everything in its shadow root,
  // so `count input, textarea, button` was 0 and every click/type failed with no match.
  const { runStep } = await import("../../../packages/app-sdk/src/client/ui-controller.js");
  const prior = { window: globalThis.window, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, Event: globalThis.Event, InputEvent: globalThis.InputEvent };
  const events = [];
  const docRoot = {};
  const box = { width: 10, height: 10 };
  const shadow = {};
  const host = { tagName: "APP-ROOT", shadowRoot: shadow, closest: () => null, getRootNode: () => docRoot };
  const region = { tagName: "SECTION", closest: (sel) => (sel === "[data-human-only]" ? region : null), getRootNode: () => docRoot };
  const approvalHost = { tagName: "APPROVAL-BOX", shadowRoot: null, closest: (sel) => (sel === "[data-human-only]" ? region : null), getRootNode: () => docRoot };
  const approvalShadow = { host: approvalHost };
  const input = { tagName: "INPUT", id: "habit", classList: [], attributes: [], value: "", type: "text", focus() {}, closest: () => null, getRootNode: () => shadow, getBoundingClientRect: () => box, dispatchEvent: (e) => events.push(e.type), textContent: "" };
  const ok = { tagName: "BUTTON", id: "ok", classList: [], attributes: [], focus() {}, click() { events.push("pressed"); }, closest: () => null, getRootNode: () => approvalShadow, getBoundingClientRect: () => box, dispatchEvent() {}, textContent: "Approve", scrollIntoView() {} };
  Object.assign(shadow, { host, querySelector: (sel) => ({ "#habit": input, "#ok": ok })[sel] ?? null, querySelectorAll: (sel) => (sel === "*" ? [] : sel === "input" ? [input] : []) });
  globalThis.document = { readyState: "complete", activeElement: host, title: "Habits", querySelector: () => null, querySelectorAll: (sel) => (sel === "*" ? [host] : []) };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  globalThis.window = { innerWidth: 1280, innerHeight: 800 };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.InputEvent = class { constructor(type) { this.type = type; } };
  try {
    assert.equal(await runStep({ action: "count", selector: "input" }), 1);
    assert.equal((await runStep({ action: "type", selector: "#habit", value: "Stretch" })).value, "Stretch");
    await assert.rejects(runStep({ action: "click", selector: "#ok" }, "assistant"), { code: "HUMAN_ONLY" });
    assert.ok(!events.includes("pressed"));
  } finally { Object.assign(globalThis, prior); }
});
