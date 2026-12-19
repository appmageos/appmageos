// Shot lists: takes recorded from declared steps, black takes retaken, a recorder never left running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runShotList, validateShotList, speechSeconds, shotListCaller } from "../src/bin/shot-runner.js";

const list = {
  project: "demo",
  takes: [{
    id: "tour", label: "Spark tour", audio: ["desktop"], lead: 0, tail: 0,
    setup: [{ window: "close-all" }, { avatar: "show" }],
    steps: [
      { avatar: "moveTo", x: 0.3, y: 0.6, durationMs: 1200, wait: true },
      { say: "Hi, I'm Spark.", wait: 1.5 },
      { mark: "open files", kind: "scene" },
      { launch: "org.appmage.Files" },
      { ui: [{ action: "click", selector: "#home" }], surface: "app:files" },
      { wait: 0.5 },
    ],
  }],
};

function fakeSession({ blackFirst = false, failUi = false } = {}) {
  const calls = [];
  let stops = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "DesktopWindowRpc.listWindows") return [{ id: 7 }, { id: 9 }];
    if (method === "AiAgentRpc.controlAvatar" && params.wait) return { ok: true, done: !params.text?.includes("silent"), ms: 2100 };
    if (method === "UiControllerRpc.runBatch") return failUi ? { ok: false, results: [{ ok: false, error: "no #home" }] } : { ok: true, results: [{ ok: true }] };
    if (method === "StudioRpc.captureStop") {
      stops++;
      const black = blackFirst && stops === 1;
      return { ok: true, data: { asset: { id: "tour", facts: { duration: 6.2 } }, take: { quality: { ok: !black }, warnings: black ? ["black"] : [] } } };
    }
    return { ok: true };
  };
  return { call, calls, sleep: async () => {} };
}

test("a take runs setup unrecorded, then records steps with marks, Spark actions and UI", async () => {
  const s = fakeSession();
  const r = await runShotList(list, { call: s.call, sleep: s.sleep, actor: "agent" });
  assert.equal(r.ok, true);
  const methods = s.calls.map(c => c[0]);
  assert.ok(methods.indexOf("StudioRpc.captureStart") > methods.indexOf("AiAgentRpc.controlAvatar"), "setup ran before recording");
  assert.deepEqual(s.calls.filter(c => c[0] === "DesktopWindowRpc.performAction").map(c => c[1]), [{ id: "7", action: "close" }, { id: "9", action: "close" }]);
  const start = s.calls.find(c => c[0] === "StudioRpc.captureStart")[1];
  assert.deepEqual(start, { project: "demo", id: "tour", label: "Spark tour", audio: ["desktop"], cursor: "hidden", fps: 60, actor: "agent" });
  const say = s.calls.find(c => c[0] === "StudioRpc.captureMark" && c[1].kind === "say")[1];
  assert.deepEqual(say.data, { text: "Hi, I'm Spark." }, "spoken text is kept for captions");
  const move = s.calls.find(c => c[0] === "AiAgentRpc.controlAvatar" && c[1].action === "moveTo" && c[1].x === 0.3)[1];
  assert.equal(move.wait, true, "a waited move is awaited on the avatar, not slept");
  const speak = s.calls.find(c => c[0] === "AiAgentRpc.controlAvatar" && c[1].action === "speak")[1];
  assert.equal(speak.wait, true, "a line is awaited until spoken");
  assert.ok(speak.timeoutMs >= 15000);
  assert.deepEqual(r.takes[0], { id: "tour", ok: true, attempts: 1, asset: "tour", duration: 6.2, warnings: [] });
});

test("a black take is retaken; a failing step stops the recorder and reports the error", async () => {
  const black = fakeSession({ blackFirst: true });
  const r = await runShotList(list, { call: black.call, sleep: black.sleep });
  assert.equal(r.ok, true);
  assert.equal(r.takes[0].attempts, 2);
  const starts = black.calls.filter(c => c[0] === "StudioRpc.captureStart").map(c => c[1]);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].replace, undefined, "a first take never overwrites");
  assert.equal(starts[1].replace, true, "the retake replaces the black take it just made");
  const reshoot = fakeSession();
  await runShotList(list, { call: reshoot.call, sleep: reshoot.sleep, replace: true });
  assert.equal(reshoot.calls.find(c => c[0] === "StudioRpc.captureStart")[1].replace, true, "--replace reshoots existing takes");

  const broken = fakeSession({ failUi: true });
  const f = await runShotList({ ...list, takes: [{ ...list.takes[0], retries: 0 }] }, { call: broken.call, sleep: broken.sleep });
  assert.equal(f.ok, false);
  assert.match(f.takes[0].error, /no #home/);
  assert.equal(broken.calls.filter(c => c[0] === "StudioRpc.captureStop").length, 1, "the recorder was stopped");
});

test("dry runs record nothing; lists are validated before anything runs", async () => {
  const s = fakeSession();
  await runShotList(list, { call: s.call, sleep: s.sleep, dry: true });
  assert.ok(!s.calls.some(c => c[0].startsWith("StudioRpc.capture")));
  assert.deepEqual(validateShotList(list), []);
  const bad = validateShotList({ project: "p", takes: [{ id: "a b", steps: [{ wait: 1, launch: "x" }, { window: "minimize" }, { ui: [] }] }] });
  assert.equal(bad.length, 4);
  assert.equal(speechSeconds("one two three four five six seven eight nine ten eleven twelve thirteen"), 5.8);
});

test("a line Spark never finishes fails the step (no silent take)", async () => {
  const s = fakeSession();
  const r = await runShotList({ project: "p", takes: [{ id: "t", retries: 0, steps: [{ say: "silent line" }] }] }, { call: s.call, sleep: s.sleep });
  assert.equal(r.ok, false);
  assert.match(r.takes[0].error, /did not finish the line/);
  assert.equal(s.calls.filter(c => c[0] === "StudioRpc.captureStop").length, 1, "recorder stopped");
});

test("teardown runs after every attempt, even when a step failed", async () => {
  const s = fakeSession({ failUi: true });
  const list2 = { project: "p", takes: [{ id: "t", retries: 0, steps: [{ ui: [{ action: "click", selector: "#x" }], surface: "app:settings" }],
    teardown: [{ rpc: "OSConfigurationRpc.saveSettings", params: { name: "appearance" } }] }] };
  const r = await runShotList(list2, { call: s.call, sleep: s.sleep });
  assert.equal(r.ok, false);
  const methods = s.calls.map(c => c[0]);
  assert.ok(methods.lastIndexOf("OSConfigurationRpc.saveSettings") > methods.lastIndexOf("StudioRpc.captureStop"), "teardown after the recorder stopped");
  assert.deepEqual(validateShotList(list2), []);
});

test("while recording, each click/type target is marked (cursor mark) just before the action; rehearsals mark nothing", async () => {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.runBatch" && params.steps[0].code?.includes("panelPosition")) return { ok: true, results: [{ ok: true, value: "bottom" }] };
    if (method === "UiControllerRpc.runBatch" && params.steps[0].action === "eval") return { ok: true, results: [{ ok: true, value: { rect: { x: 10, y: 20, width: 30, height: 40 }, viewport: { width: 720, height: 680 } } }] };
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: params.steps.map(() => ({ ok: true })) };
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [
    { ui: [{ action: "wait", selector: "#a" }, { action: "click", selector: "#a" }, { action: "type", selector: "input[name=\"q\"]", value: "files", charDelayMs: 90 }], surface: "app:files" },
    { ui: [{ action: "click", selector: "[data-action='quick']" }], surface: "shell:panel" },
    { ui: [{ action: "click", selector: "[data-action='quick']" }], surface: "shell:panel" },
  ] }] };
  const r = await runShotList(shots, { call, sleep: async () => {} });
  assert.equal(r.ok, true);
  const seq = calls.filter(c => !["StudioRpc.captureStart", "StudioRpc.captureStop", "StudioRpc.captureStatus"].includes(c[0]))
    .map(c => c[0] === "StudioRpc.captureMark" ? `mark ${c[1].data.action}` : c[1].steps[0].action);
  // after the typing, the typed text is measured (an eval; this stub's answer has no lines, so no note is logged)
  assert.deepEqual(seq, ["wait", "eval", "mark click", "click", "eval", "mark type", "type", "eval", "eval", "eval", "mark click", "click", "eval", "mark click", "click"]);
  const panelMark = calls.filter(c => c[0] === "StudioRpc.captureMark").at(-1)[1];
  assert.equal(panelMark.data.panel, "bottom", "a shell surface mark carries the live panel edge");
  assert.equal(calls.filter(c => c[1]?.surface === "shell:panel" && c[1]?.steps?.[0]?.code?.includes("panelPosition")).length, 1, "read once per take");
  const typeMark = calls.find(c => c[0] === "StudioRpc.captureMark" && c[1].data.action === "type")[1];
  assert.deepEqual(typeMark, { kind: "cursor", label: "type input[name=\"q\"]", data: { action: "type", surface: "app:files", rect: { x: 10, y: 20, width: 30, height: 40 }, viewport: { width: 720, height: 680 }, chars: 5, charDelayMs: 90 } });
  assert.ok(calls.some(c => c[1]?.steps?.[0]?.action === "eval" && c[1].steps[0].code.includes('document.querySelector("input[name=\\"q\\"]")')), "the selector is embedded as a JSON string");

  calls.length = 0;
  await runShotList(shots, { call, sleep: async () => {}, dry: true });
  assert.equal(calls.filter(c => c[0] === "StudioRpc.captureMark").length, 0);
  assert.equal(calls.filter(c => c[0] === "UiControllerRpc.runBatch").length, 3, "not recording: one batch per ui step, as before");
});

test("after a typed step the typed words' own lines are logged (`typed` note), so the edit's band needs no frame analysis", async () => {
  const calls = [];
  const lines = [{ x: 30, y: 600, width: 220, height: 20 }];
  const call = async (method, params) => {
    calls.push([method, params]);
    const code = params?.steps?.[0]?.code ?? "";
    if (method === "UiControllerRpc.runBatch" && code.includes("selectNodeContents")) return { ok: true, results: [{ ok: true, value: { field: { x: 23, y: 590, width: 400, height: 44 }, viewport: { width: 438, height: 798 }, lines } }] };
    if (method === "UiControllerRpc.runBatch" && params.steps[0].action === "eval") return { ok: true, results: [{ ok: true, value: { rect: { x: 23, y: 590, width: 400, height: 44 }, viewport: { width: 438, height: 798 } } }] };
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: params.steps.map(() => ({ ok: true })) };
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [
    { ui: [{ action: "click", selector: "textarea.aga-input" }, { action: "type", selector: "textarea.aga-input", value: "Make me an app", charDelayMs: 55 }], surface: "app:agent" },
  ] }] };
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, true);
  const marks = calls.filter(c => c[0] === "StudioRpc.captureMark").map(c => c[1]);
  assert.deepEqual(marks.map(m => `${m.kind} ${m.label}`), ["cursor click textarea.aga-input", "cursor type textarea.aga-input", "note typed textarea.aga-input"]);
  assert.deepEqual(marks[2].data, { action: "typed", surface: "app:agent", field: { x: 23, y: 590, width: 400, height: 44 }, viewport: { width: 438, height: 798 }, lines });
  // the note comes after the typing: the words are all there
  const order = calls.map(c => (c[0] === "StudioRpc.captureMark" ? c[1].label : c[1]?.steps?.[0]?.action));
  assert.ok(order.indexOf("typed textarea.aga-input") > order.indexOf("type"));
});

// STUDIO-capture: a human cue that waits for a condition, and a window step that sets size and position.
test("until waits for a condition (ui, rpc, file, event), marks the cue and the moment it was met, and times out", async () => {
  let clock = 0;
  const now = () => clock;
  const sleep = async ms => { clock += ms; };
  const calls = [];
  let polls = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.runBatch") { clock += 2000; return { ok: calls.filter(c => c[0] === method).length >= 2 }; }
    if (method === "NotificationRpc.getDndState") return { enabled: ++polls >= 3 };
    return { ok: true };
  };
  const take = (step) => ({ project: "demo", takes: [{ id: "cue", lead: 0, tail: 0, retries: 0, steps: [step] }] });
  const uiStep = { until: { ui: { surface: "app:agent", selector: ".approval", state: "absent" } }, timeout: 60, cue: "human: approve the prompt", mark: "approved" };
  assert.deepEqual(validateShotList(take(uiStep)), []);
  let r = await runShotList(take(uiStep), { call, sleep, now });
  assert.equal(r.ok, true, JSON.stringify(r));
  const marks = calls.filter(c => c[0] === "StudioRpc.captureMark").map(c => c[1]);
  assert.deepEqual(marks, [{ kind: "note", label: "human: approve the prompt" }, { kind: "beat", label: "approved" }]);
  const wait = calls.find(c => c[0] === "UiControllerRpc.runBatch")[1];
  assert.equal(wait.steps[0].state, "absent");

  calls.length = 0; clock = 0;
  r = await runShotList(take({ until: { rpc: "NotificationRpc.getDndState", path: "enabled", equals: true }, timeout: 10 }), { call, sleep, now });
  assert.equal(r.ok, true);
  assert.equal(calls.filter(c => c[0] === "NotificationRpc.getDndState").length, 3);

  const seen = new Set(["/tmp/later"]);
  let checks = 0;
  r = await runShotList(take({ until: { file: "/tmp/later" }, timeout: 5 }), { call, sleep, now, fileExists: async f => ++checks > 2 && seen.has(f) });
  assert.equal(r.ok, true);

  r = await runShotList(take({ until: { event: "notification.created", where: { app: "mail", meta: { unread: true } } }, timeout: 5 }), { call, sleep, now,
    waitEvent: async (topic, test, ms) => topic === "notification.created" && ms === 5000 && !test({ app: "mail", meta: { unread: false } }) && test({ app: "mail", meta: { unread: true }, extra: 1 }) });
  assert.equal(r.ok, true, JSON.stringify(r));

  clock = 0;
  r = await runShotList(take({ until: { file: "/never" }, timeout: 3 }), { call, sleep, now, fileExists: async () => false });
  assert.equal(r.ok, false);
  assert.match(r.takes[0].error, /until file \/never: not met within 3 s/);
  assert.ok(calls.some(c => c[0] === "StudioRpc.captureStop"), "the recorder is stopped after a cue times out");
});

test("until and window place are validated", () => {
  const take = step => ({ project: "p", takes: [{ id: "t", steps: [step] }] });
  assert.match(validateShotList(take({ until: {} })).join(), /exactly one of ui, event, file, rpc/);
  assert.match(validateShotList(take({ until: { file: "relative" } })).join(), /absolute path/);
  assert.match(validateShotList(take({ until: { ui: { surface: "x", selector: "y", state: "gone" } } })).join(), /state/);
  assert.match(validateShotList(take({ window: "place", app: "org.appmage.Agent" })).join(), /width and height/);
  assert.match(validateShotList(take({ window: "place", app: "a", width: 10, height: 10, align: "middle" })).join(), /align is one of/);
  assert.deepEqual(validateShotList(take({ window: "place", app: "org.appmage.Browser", width: 400, height: 860, align: "middle-right", margin: 24 })), []);
  assert.match(validateShotList(take({ window: "resize" })).join(), /maximize, close-all or place/);
});

test("window place sets one app's size and anchor through placeWindow and fails the step when it is not confirmed", async () => {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "DesktopWindowRpc.placeWindow") return params.app === "org.appmage.Agent" ? { ok: true, geometry: { x: 218, y: 52, width: 1100, height: 760 } } : { ok: false, code: "NO_WINDOW", error: "no window" };
    return { ok: true };
  };
  const list = { project: "p", takes: [{ id: "t", lead: 0, tail: 0, retries: 0, setup: [{ window: "place", app: "org.appmage.Agent", width: 1100, height: 760 }], steps: [{ window: "place", app: "org.appmage.Browser", width: 400, height: 860, align: "middle-right", margin: 24 }] }] };
  const r = await runShotList(list, { call, sleep: async () => {} });
  const placed = calls.filter(c => c[0] === "DesktopWindowRpc.placeWindow").map(c => c[1]);
  assert.deepEqual(placed[0], { app: "org.appmage.Agent", rect: { width: 1100, height: 760, align: "center" } });
  assert.deepEqual(placed[1], { app: "org.appmage.Browser", rect: { width: 400, height: 860, align: "middle-right", margin: 24 } });
  assert.equal(r.ok, false);
  assert.match(r.takes[0].error, /window place org.appmage.Browser: no window/);
});

test("window place asks again when a just-opened window was not confirmed in place", async () => {
  let tries = 0;
  const call = async (method) => (method === "DesktopWindowRpc.placeWindow" ? (++tries < 2 ? { ok: false, code: "NOT_CONFIRMED", error: "The window didn't move" } : { ok: true, geometry: { x: 1, y: 2, width: 3, height: 4 } }) : { ok: true });
  const r = await runShotList({ project: "p", takes: [{ id: "t", lead: 0, tail: 0, retries: 0, steps: [{ window: "place", app: "org.appmage.Agent", width: 1100, height: 760 }] }] }, { call, sleep: async () => {} });
  assert.equal(r.ok, true);
  assert.equal(tries, 2);
});

// SHOWCASE-bugs (2026-12-09): captureStop answers with a job at once (finalizing a long take outlasted the 30 s
// private-RPC deadline); the take is the finished job's result, and the shot runner waits for it.
test("the stop is a job: the runner waits for the finished take before the next step", async () => {
  const calls = [];
  let polls = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "StudioRpc.captureStop") return { ok: true, data: { id: "j1", type: "capture-stop", status: "running", phase: "finalizing" } };
    if (method === "StudioRpc.renderStatus") {
      polls++;
      return polls < 3 ? { ok: true, data: { id: "j1", status: "running", phase: "finalizing" } }
        : { ok: true, data: { id: "j1", status: "done", result: { asset: { id: "tour", facts: { duration: 61 } }, take: { quality: { ok: true }, warnings: [] } } } };
    }
    return { ok: true, results: [{ ok: true }] };
  };
  const r = await runShotList({ project: "demo", takes: [{ id: "tour", lead: 0, tail: 0, steps: [{ wait: 0 }], teardown: [{ window: "close-all" }] }] }, { call, sleep: async () => {} });
  assert.equal(r.ok, true);
  assert.deepEqual(r.takes[0], { id: "tour", ok: true, attempts: 1, asset: "tour", duration: 61, warnings: [] });
  assert.equal(polls, 3, "the job was polled until done");
  const methods = calls.map(c => c[0]);
  assert.ok(methods.lastIndexOf("StudioRpc.renderStatus") < methods.indexOf("DesktopWindowRpc.listWindows"), "teardown ran after the take was finished");
});

test("a stop job that fails or never finishes is a failed take, not a silent success", async () => {
  const { stopTake } = await import("../src/bin/shot-runner.js");
  const failing = async (m) => (m === "StudioRpc.captureStop" ? { ok: true, data: { id: "j2", status: "running" } } : { ok: true, data: { id: "j2", status: "failed", error: { message: "verify failed" } } });
  assert.deepEqual(await stopTake(failing, { sleep: async () => {} }), { ok: false, error: { message: "verify failed" } });
  let t = 0;
  const stuck = async (m) => (m === "StudioRpc.captureStop" ? { ok: true, data: { id: "j3", status: "running" } } : { ok: true, data: { id: "j3", status: "running" } });
  const r = await stopTake(stuck, { sleep: async () => {}, now: () => (t += 1000), timeoutMs: 5000 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "STUDIO_JOB_TIMEOUT");
});

test("a take waits for another take that still holds the recorder, then starts (SHOWCASE-create)", async () => {
  const s = fakeSession();
  let polls = 0, clock = 0;
  const states = [{ state: "recording", take: "outer" }, { state: "finalizing", take: "outer" }, { state: "done", take: "outer", stopJob: { status: "running", take: "outer" } }, { state: "done", take: "outer", stopJob: { status: "done" } }];
  const call = async (method, params) => {
    if (method === "StudioRpc.captureStatus") { s.calls.push([method, params]); return { ok: true, data: states[Math.min(polls++, states.length - 1)] }; }
    return s.call(method, params);
  };
  const lines = [];
  const r = await runShotList(list, { call, sleep: async ms => { clock += ms; }, now: () => clock, log: l => lines.push(l) });
  assert.equal(r.ok, true);
  const methods = s.calls.map(c => c[0]);
  assert.equal(polls, 4, "polled until the other take's stop had finished");
  assert.ok(methods.lastIndexOf("StudioRpc.captureStatus") < methods.indexOf("StudioRpc.captureStart"), "started only once the recorder was free");
  assert.ok(methods.indexOf("AiAgentRpc.controlAvatar") < methods.indexOf("StudioRpc.captureStatus"), "setup ran first");
  assert.ok(lines.some(l => l.includes("waiting for take 'outer'")));
});

test("a take gives up when the recorder stays busy past waitForRecorder, and waitForRecorder 0 does not wait", async () => {
  const s = fakeSession();
  let clock = 0;
  const call = async (method, params) => method === "StudioRpc.captureStatus" ? { ok: true, data: { state: "recording", take: "outer" } } : s.call(method, params);
  const r = await runShotList({ ...list, takes: [{ ...list.takes[0], retries: 0, waitForRecorder: 5 }] }, { call, sleep: async ms => { clock += ms; }, now: () => clock });
  assert.equal(r.ok, false);
  assert.match(r.takes[0].error, /still holds the recorder after 5 s/);
  assert.ok(!s.calls.some(c => c[0] === "StudioRpc.captureStart"));
  const t = fakeSession();
  const r0 = await runShotList({ ...list, takes: [{ ...list.takes[0], waitForRecorder: 0 }] }, { call: async (m, p) => m === "StudioRpc.captureStatus" ? assert.fail("polled") : t.call(m, p), sleep: t.sleep });
  assert.equal(r0.ok, true);
});

test("until ui waits for a surface that is not connected yet (a window still opening) instead of failing (SHOWCASE-create)", async () => {
  let tries = 0, clock = 0;
  const call = async (method, params) => {
    if (method === "UiControllerRpc.runBatch" && params.surface === "experience_overlay") {
      if (++tries < 3) throw new Error("UI surface is not connected: experience_overlay");
      return { ok: true, results: [{ ok: true }] };
    }
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [{ until: { ui: { surface: "experience_overlay", selector: "#anatomy-ui", state: "visible" } }, timeout: 60, mark: "opened" }] }] };
  const r = await runShotList(shots, { call, sleep: async ms => { clock += ms; }, now: () => clock, dry: true });
  assert.equal(r.ok, true, r.takes[0].error);
  assert.equal(tries, 3);
});

test("the shoot's caller rejects on a transport error (so teardown runs and the recorder stops) and passes each call's deadline", async () => {
  const seen = [];
  const direct = async (uid, method, params, timeout) => {
    seen.push([uid, method, timeout]);
    if (params.surface === "gone") throw new Error("UI surface is not connected: gone");
    return { ok: true };
  };
  const call = shotListCaller(direct, 1000, { captureStop: 45000 });
  await call("StudioRpc.captureStop", {});
  await call("UiControllerRpc.runBatch", { timeout: 1000 });
  await call("DesktopWindowRpc.listWindows", {});
  assert.deepEqual(seen, [[1000, "StudioRpc.captureStop", 45000], [1000, "UiControllerRpc.runBatch", 6000], [1000, "DesktopWindowRpc.listWindows", undefined]]);
  await assert.rejects(call("UiControllerRpc.runBatch", { surface: "gone" }), /not connected/);
  // through the runner: the failing step fails the take, the recorder is stopped and teardown runs
  const calls = [];
  const runnerCall = shotListCaller(async (uid, method, params) => {
    calls.push(method);
    if (method === "UiControllerRpc.runBatch" && params.surface === "gone") throw new Error("UI surface is not connected: gone");
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  }, 1000);
  const r = await runShotList({ project: "demo", takes: [{ id: "t", lead: 0, tail: 0, retries: 0, steps: [{ ui: [{ action: "click", selector: "#x" }], surface: "gone" }], teardown: [{ launch: "org.appmage.Files" }] }] }, { call: runnerCall, sleep: async () => {} });
  assert.equal(r.ok, false);
  assert.ok(calls.includes("StudioRpc.captureStop"), "the recorder was stopped");
  assert.ok(calls.lastIndexOf("DesktopAppRegistryRpc.launchApp") > calls.indexOf("StudioRpc.captureStop"), "teardown ran after the stop");
});

test("remember keeps the id of an app window that opened after setup, and later steps use it as {{name}}", async () => {
  const calls = [];
  let surfacesAsked = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.surfaces") {
      surfacesAsked++;
      const old = [{ surface: "app:agent", controllerInstanceId: "c-agent" }, { surface: "app:local.me.Subscriptions", controllerInstanceId: "c-old", appId: "local.me.Subscriptions" }];
      // the first two listings (attempt start, after setup) see only the old windows; then the new one has connected
      return surfacesAsked <= 2 ? old : [...old, { surface: "app:local.me.Subscriptions", controllerInstanceId: "c-new", appId: "local.me.Subscriptions", updatedAt: 5 }];
    }
    if (method === "AppStoreRpc.creations") return { creations: [{ id: "local.me.Subscriptions", project: "app-local-me-subscriptions" }] };
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: [{ ok: true }] };
    if (method === "DesktopWindowRpc.arrangeWindows") return { ok: true };
    if (method === "AppStoreRpc.captureScreenshots") return { ok: true };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "make", lead: 0, tail: 0, setup: [{ window: "close-all" }],
    steps: [
      { wait: 0 },
      { remember: "newApp", surface: "^app:local\\.me\\.", project: "newProject", timeout: 5 },
      { rpc: "DesktopWindowRpc.arrangeWindows", params: { layout: "side-by-side", app: "{{newApp}}" } },
      { ui: [{ action: "click", selector: "form button" }], surface: "app:{{newApp}}" },
    ],
    teardown: [{ rpc: "AppStoreRpc.captureScreenshots", params: { project: "{{newProject}}", count: 3 } }] }] };
  assert.deepEqual(validateShotList(shots), []);
  const r = await runShotList(shots, { call, sleep: async () => {}, dry: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(calls.find(([m]) => m === "DesktopWindowRpc.arrangeWindows")[1], { layout: "side-by-side", app: "local.me.Subscriptions" });
  assert.equal(calls.find(([m]) => m === "UiControllerRpc.runBatch")[1].surface, "app:local.me.Subscriptions");
  assert.deepEqual(calls.find(([m]) => m === "AppStoreRpc.captureScreenshots")[1], { project: "app-local-me-subscriptions", count: 3 });
});

test("remember fails when no new window appears, and a {{name}} never remembered fails its step", async () => {
  const call = async (method) => method === "UiControllerRpc.surfaces" ? [{ surface: "app:local.me.Old", controllerInstanceId: "c-old" }] : { ok: true, results: [{ ok: true }] };
  let t = 0;
  const shots = { project: "demo", takes: [{ id: "make", lead: 0, tail: 0, steps: [{ remember: "newApp", surface: "^app:local\\.me\\.", timeout: 2 }] }] };
  const r = await runShotList(shots, { call, sleep: async () => { t += 1000; }, now: () => t, dry: true });
  assert.equal(r.ok, false);
  assert.match(r.takes[0].error, /no new surface/);
  const unknown = { project: "demo", takes: [{ id: "x", lead: 0, tail: 0, steps: [{ ui: [{ action: "click", selector: "b" }], surface: "app:{{nope}}" }] }] };
  const u = await runShotList(unknown, { call, sleep: async () => {}, dry: true });
  assert.match(u.takes[0].error, /\{\{nope\}\} is not remembered/);
  assert.match(validateShotList({ project: "d", takes: [{ id: "y", steps: [{ remember: "bad name", surface: "" }] }] }).join(), /remember needs a name/);
});

test("remember by creation finds the installed app made after setup (an app that was never opened), and launch uses it", async () => {
  const calls = [];
  let asked = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.surfaces") return [];
    if (method === "AppStoreRpc.creations") {
      asked++;
      const old = [{ id: "local.me.Subscriptions", project: "app-local-me-subscriptions", installed: true }];
      return { creations: asked <= 2 ? old : [...old, { id: "local.me.MySubscriptions", project: "app-local-me-mysubscriptions", installed: true }] };
    }
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "make", lead: 0, tail: 0, steps: [
    { remember: "newApp", creation: "^local\\.me\\.", project: "newProject", timeout: 5 }, { launch: "{{newApp}}" }] }] };
  assert.deepEqual(validateShotList(shots), []);
  const r = await runShotList(shots, { call, sleep: async () => {}, dry: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(calls.find(([m]) => m === "DesktopAppRegistryRpc.launchApp")[1], { id: "local.me.MySubscriptions" });
});

test("Spark's own line (avatar speak) leaves a spark mark for captions and waits as long as its words", async () => {
  const s = fakeSession();
  const line = "Every app fits the screen it is on, from your phone to your TV.";
  const r = await runShotList({ project: "demo", takes: [{ id: "apps", lead: 0, tail: 0, steps: [
    { avatar: "speak", text: line, caption: "Every app fits the screen it's on.", wait: true },
  ] }] }, { call: s.call, sleep: s.sleep });
  assert.equal(r.ok, true);
  const mark = s.calls.find(c => c[0] === "StudioRpc.captureMark" && c[1].kind === "spark")?.[1];
  assert.deepEqual(mark?.data, { text: line, caption: "Every app fits the screen it's on." });
  const marked = s.calls.findIndex(c => c[0] === "StudioRpc.captureMark" && c[1].kind === "spark");
  const spoken = s.calls.findIndex(c => c[0] === "AiAgentRpc.controlAvatar" && c[1].action === "speak");
  assert.ok(marked < spoken, "marked when requested; the edit finds where it was heard");
  const speak = s.calls[spoken][1];
  assert.equal(speak.caption, undefined, "the written form stays in the mark");
  assert.ok(speak.timeoutMs >= (speechSeconds(line) + 15) * 1000 - 1, "a long line is not cut off by a move's timeout");
});

test("a mark step with measure records the element's rect in its surface (a voice beat's highlight target)", async () => {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.runBatch" && params.steps[0].code?.includes(".reply")) return { ok: true, results: [{ ok: true, value: { rect: { x: 1018, y: 123, width: 360, height: 245 }, viewport: { width: 1536, height: 864 } } }] };
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: [{ ok: true, value: null }] };
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [
    { mark: "reply-dark", measure: { surface: "shell:system_overlay", selector: ".reply" } },
  ] }] };
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, true);
  const mark = calls.find(c => c[0] === "StudioRpc.captureMark")[1];
  assert.deepEqual(mark, { kind: "beat", label: "reply-dark", data: { surface: "shell:system_overlay", rect: { x: 1018, y: 123, width: 360, height: 245 }, viewport: { width: 1536, height: 864 } } });
  // the element is missing: the step fails (optional: the mark is made without a rect)
  shots.takes[0].steps = [{ mark: "reply-dark", measure: { surface: "shell:system_overlay", selector: ".gone" } }];
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, false);
});

test("measure on a surface with two live instances (a Mac-like style's menu bar and dock panels) picks the one at the asked edge, with that edge", async () => {
  const calls = [];
  const panels = { "p-top": { rect: { x: 900, y: 0, width: 600, height: 24 }, viewport: { width: 1536, height: 26 }, panel: "top" },
    "p-dock": { rect: { x: 543, y: 5, width: 450, height: 54 }, viewport: { width: 1536, height: 64 }, panel: "bottom" } };
  const call = async (method, params) => {
    calls.push([method, params]);
    // the compact listing (UiControllerService.compactTarget) names instances controllerInstanceId
    if (method === "UiControllerRpc.surfaces") return [{ surface: "shell:panel", controllerInstanceId: "p-top" }, { surface: "shell:panel", controllerInstanceId: "p-dock" }, { surface: "desktop", controllerInstanceId: "d" }];
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: [{ ok: true, value: panels[params.surface] ?? null }] };
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [
    { mark: "mac-menubar", measure: { surface: "shell:panel", selector: ".os-panel-status", panel: "top" } },
    { mark: "mac-dock", measure: { surface: "shell:panel", selector: ".os-dock", panel: "bottom" } },
  ] }] };
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, true);
  const marks = calls.filter(c => c[0] === "StudioRpc.captureMark").map(c => c[1]);
  assert.equal(marks[0].data.panel, "top");
  assert.equal(marks[0].data.viewport.height, 26);
  assert.equal(marks[1].data.panel, "bottom");
  assert.equal(marks[1].data.rect.width, 450);
  // the edge comes from the measured page, not one panel edge cached for the whole take
  assert.equal(calls.filter(c => c[0] === "UiControllerRpc.runBatch" && String(c[1].steps[0].code).includes("return document.querySelector(\"[data-panel-position]\")")).length, 0);
});

test("measure waits briefly for a panel that a style change is still building, then records it", async () => {
  const calls = []; let listed = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.surfaces") { listed++; return listed < 3 ? [{ surface: "shell:panel", controllerInstanceId: "old-top" }] : [{ surface: "shell:panel", controllerInstanceId: "old-top" }, { surface: "shell:panel", controllerInstanceId: "dock" }]; }
    if (method === "UiControllerRpc.runBatch") return { ok: true, results: [{ ok: true, value: params.surface === "dock" ? { rect: { x: 543, y: 5, width: 450, height: 54 }, viewport: { width: 1536, height: 64 }, panel: "bottom" } : null }] };
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, steps: [{ mark: "mac-dock", measure: { surface: "shell:panel", selector: ".os-dock", panel: "bottom" } }] }] };
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, true);
  const mark = calls.find(c => c[0] === "StudioRpc.captureMark")[1];
  assert.equal(mark.data.rect.width, 450);
  assert.ok(listed >= 3, "asked again until the new panel was there");
});

test("a beat that fails runs again on its own (undo first), marking the attempt and the retry; the take goes on", async () => {
  const calls = []; let tries = 0;
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === "UiControllerRpc.runBatch" && params.steps[0].code === "check") { tries++; return tries < 2 ? { ok: false, error: "the Assistant used undoSettingsChange, not setDesktopStyle" } : { ok: true, results: [{ ok: true, value: "ok" }] }; }
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, retries: 0, steps: [
    { beat: "say-1", retries: 2, undo: [{ rpc: "OSConfigurationRpc.setDesktopStyle", params: { style: "orion" } }], steps: [
      { mark: "said-1" },
      { ui: [{ action: "eval", code: "check" }], surface: "shell:system_overlay" },
    ] },
    { mark: "after" },
  ] }] };
  const log = [];
  const r = await runShotList(shots, { call, sleep: async () => {}, log: l => log.push(l) });
  assert.equal(r.ok, true);
  assert.equal(tries, 2);
  const marks = calls.filter(c => c[0] === "StudioRpc.captureMark").map(c => `${c[1].kind}:${c[1].label}`);
  assert.deepEqual(marks, ["attempt:say-1", "beat:said-1", "retry:say-1", "attempt:say-1", "beat:said-1", "beat:after"]);
  assert.ok(calls.some(c => c[0] === "OSConfigurationRpc.setDesktopStyle"), "the undo ran before the second attempt");
  assert.ok(log.some(l => /beat say-1: attempt 1 failed/.test(l)));
  // out of attempts: the take fails with the beat's own error
  tries = -10;
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, false);
  assert.deepEqual(validateShotList({ project: "p", takes: [{ id: "t", steps: [{ beat: "b", steps: [{ bogus: 1 }] }] }] }).length > 0, true);
});

test("a transient failure (a page reconnecting) is tried again in place; a real failure is not", async () => {
  let n = 0;
  const call = async (method, params) => {
    if (method === "OSConfigurationRpc.setDesktopStyle") { n++; if (n < 3) throw new Error("UI surface is not connected: shell:panel"); return { ok: true }; }
    if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } };
    return { ok: true };
  };
  const shots = { project: "demo", takes: [{ id: "t", lead: 0, tail: 0, retries: 0, steps: [{ rpc: "OSConfigurationRpc.setDesktopStyle", params: { style: "orion" } }] }] };
  assert.equal((await runShotList(shots, { call, sleep: async () => {} })).ok, true);
  assert.equal(n, 3);
  let m = 0;
  const bad = async (method) => { if (method === "OSConfigurationRpc.setDesktopStyle") { m++; throw new Error("unknown style"); } if (method === "StudioRpc.captureStop") return { ok: true, data: { asset: { id: "t" }, take: { quality: { ok: true } } } }; return { ok: true }; };
  assert.equal((await runShotList(shots, { call: bad, sleep: async () => {} })).ok, false);
  assert.equal(m, 1, "not repeated");
});

test("a missing measure target gives up after its tries, timed by the injected sleep (no wall-clock wait)", async () => {
  const { measureElement } = await import("../src/bin/shot-runner.js");
  let asked = 0; const slept = [];
  const call = async (method) => { if (method === "UiControllerRpc.runBatch") asked++; return method === "UiControllerRpc.surfaces" ? [] : { ok: true, results: [{ ok: true, value: null }] }; };
  const t0 = Date.now();
  assert.equal(await measureElement(call, "shell:panel", ".gone", { sleep: async ms => { slept.push(ms); }, within: 4000 }), null);
  assert.equal(asked, 15, "1 + 4000/300 tries");
  assert.equal(slept.reduce((a, b) => a + b, 0), 4200);
  assert.ok(Date.now() - t0 < 1000, "no real waiting");
});

// a1 on a test VM 2026-12-11: a window the step before opened is placed as soon as it appears, not after a fixed wait
test("window place waits for a just-opened window, then places it", async () => {
  const s = fakeSession();
  let tries = 0;
  const call = async (method, params) => {
    if (method === "DesktopWindowRpc.placeWindow") return ++tries < 4 ? { ok: false, code: "NO_WINDOW" } : { ok: true, geometry: { x: 0, y: 0, width: 960, height: 700 } };
    return s.call(method, params);
  };
  const one = { ...list, takes: [{ ...list.takes[0], steps: [{ launch: "org.appmage.TextEditor" }, { window: "place", app: "org.appmage.TextEditor", width: 960, height: 700, align: "middle-left" }] }] };
  const r = await runShotList(one, { call, sleep: s.sleep });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(tries, 4);
});

test("a failed attempt closes the sub-agents it started, not earlier ones (s07 default 2026-12-11)", async () => {
  const { closeAttemptHelpers } = await import("../src/bin/shot-runner.js");
  const calls = [];
  const call = async (m, p) => { calls.push([m, p]); return m === "AiAgentRpc.listSubAgents" ? [
    { agentId: "sa-old", status: "running", createdAt: 100 }, { agentId: "sa-new", status: "running", createdAt: 500 },
    { agentId: "sa-done", status: "stopped", createdAt: 600 }] : { ok: true }; };
  assert.deepEqual(await closeAttemptHelpers(call, 400), ["sa-new"]);
  assert.deepEqual(calls.filter(c => c[0] === "AiAgentRpc.controlSubAgent").map(c => c[1]), [{ agentId: "sa-new", action: "close" }]);
});
