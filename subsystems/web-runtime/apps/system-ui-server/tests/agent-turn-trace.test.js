// One trace line per Assistant turn, so misses in real use can be found and fixed.
// Off in production unless turned on; "auto" records only on development images.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentTurnTrace, stepOf, MAX_BYTES } from "../src/server/ai/diagnostics/AgentTurnTrace.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "turn-trace-"));
const lines = (dir) => fs.readFileSync(path.join(dir, "turn-trace.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("the setting decides; auto follows the development-image marker", async () => {
  const dir = tmp();
  const marker = path.join(dir, "development-mode");
  const prod = new AgentTurnTrace({ dir: () => dir, devMarker: marker });
  assert.equal(await prod.enabled("auto"), false);
  assert.equal(await prod.enabled(undefined), false);
  assert.equal(await prod.enabled("on"), true);
  assert.equal(await prod.record("auto", { threadId: "t" }), false);
  assert.equal(fs.existsSync(path.join(dir, "turn-trace.jsonl")), false, "production records nothing");
  fs.writeFileSync(marker, "{}");
  const dev = new AgentTurnTrace({ dir: () => dir, devMarker: marker });
  assert.equal(await dev.enabled("auto"), true);
  assert.equal(await dev.enabled("off"), false, "off wins even on a development image");
});

test("a turn's line has the words, calls, steps with error codes, delegation and the reply", async () => {
  const dir = tmp();
  const trace = new AgentTurnTrace({ dir: () => dir });
  await trace.record("on", {
    threadId: "t1", profile: "voice", said: "run ls in my terminal", startedAt: Date.now() - 1200, model: "m",
    modelCalls: [{ ms: 700, prompt: 2100, cached: 1900, output: 40, toolCalls: 1 }, { ms: 400, prompt: 2300, cached: 2100, output: 12, toolCalls: 0 }],
    hints: ["shell run"],
    activity: [
      { phase: "started", toolName: "os", args: { cmd: "shell run ls" } },
      { phase: "finished", toolName: "os", args: { cmd: "shell run ls" }, outcome: "refused", formattedOutput: '{"ok":false,"code":"NOT_GRANTED","error":"Not available on a call."}' },
      { kind: "text", content: "Handing it over." },
      { toolName: "spawn_agent", args: { task: "run ls" }, outcome: "executed", formattedOutput: "{\"ok\":true}" },
    ],
    outcome: "message", reply: "I've started that.",
  });
  const [line] = lines(dir);
  assert.equal(line.said, "run ls in my terminal");
  assert.equal(line.firstCallMs, 700);
  assert.equal(line.modelCalls.length, 2);
  assert.deepEqual(line.steps.map((s) => [s.tool, s.cmd || null, s.code || null]), [["os", "shell run ls", "NOT_GRANTED"], ["spawn_agent", null, null]]);
  assert.equal(line.failedSteps, 1);
  assert.equal(line.delegated, true);
  assert.ok(line.ms >= 1200);
  assert.equal(fs.statSync(path.join(dir, "turn-trace.jsonl")).mode & 0o777, 0o600);
});

test("steps name budget and offer refusals; a big file rotates", async () => {
  assert.equal(stepOf({ toolName: "x", outcome: "refused", reason: "Voice turns make at most 2 direct tool calls." }).code, "VOICE_BUDGET");
  assert.equal(stepOf({ toolName: "x", outcome: "refused", reason: '"shell run" is not available to this agent.' }).code, "NOT_OFFERED");
  assert.equal(stepOf({ kind: "steer" }), null);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "turn-trace.jsonl"), "x".repeat(MAX_BYTES + 1));
  await new AgentTurnTrace({ dir: () => dir }).record("on", { threadId: "t" });
  assert.equal(lines(dir).length, 1);
  assert.ok(fs.existsSync(path.join(dir, "turn-trace.jsonl.1")));
});

test("the service records each turn with the loop's model calls and the hints given", async () => {
  const svc = Object.create(AIAgentService.prototype);
  const recorded = [];
  svc.turnTrace = { record: async (setting, turn) => recorded.push([setting, turn]) };
  svc.toolLoop = { takeModelCalls: () => [{ ms: 900 }] };
  svc._traceTurn("t", { startedAt: 1, activity: [] }, { config: { turnTrace: "on", model: "m" }, profile: { id: "text" }, options: {}, userText: "hi", hints: ["cmd:calendar today", "mem:3"], result: { type: "message", message: { content: "Hello" } } });
  await new Promise((r) => setImmediate(r));
  assert.equal(recorded[0][0], "on");
  assert.deepEqual(recorded[0][1].hints, ["calendar today"]);
  assert.deepEqual(recorded[0][1].modelCalls, [{ ms: 900 }]);
  assert.equal(recorded[0][1].reply, "Hello");
});

// What ran after an approval was missing from the trace.
test("the rest of a turn resumed after an approval is recorded too", async () => {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = { info() {}, warn() {}, debug() {}, error() {} };
  const lines = [];
  svc.turnTrace = { record: async (_setting, turn) => { lines.push(turn); } };
  svc.getAgentConfig = async () => ({ turnTrace: "on", model: "m" });
  svc._storeForCurrentUser = () => ({});
  svc.permissionService = { getPendingApproval: () => null };
  svc._activeControllers ??= new Map();
  const done = { type: "message", message: { content: "Typed it.", toolActivity: [{ toolName: "os", command: "do app:x:type", outcome: "executed" }] } };
  svc.toolLoop = { resumeApproval: async (_id, _ok, onToolActivity) => { onToolActivity({ phase: "finished", toolName: "os" }); return done; }, takeModelCalls: () => [] };
  svc._handleLoopOutcome = async (_t, _s, outcome) => outcome;
  await svc._resumeToolApprovalNow("voice-probe-x", "ap1", true);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].threadId, lines[0].wakeKind, lines[0].said, lines[0].reply], ["voice-probe-x", "approval", "(approved)", "Typed it."]);
  assert.equal(lines[0].activity[0].command, "do app:x:type");
});

// b4 on a test VM 2026-12-11: the trace cut a long reply before its closing question
test("a long reply keeps its end in the trace", async () => {
  const { clipReply } = await import("../src/server/ai/diagnostics/AgentTurnTrace.js");
  const long = `${"I built the holiday countdown widget. ".repeat(14)}Do you want me to install it set to the Goa trip, or would you prefer it blank?`;
  const clipped = clipReply(long);
  assert.ok(clipped.length <= 403, String(clipped.length));
  assert.ok(clipped.endsWith("or would you prefer it blank?"));
  assert.ok(clipped.startsWith("I built the holiday countdown widget."));
  assert.equal(clipReply("Short."), "Short.");
});
