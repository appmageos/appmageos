// Speed (2026-12-07 trace): a quarter of corpus turns were one confirmed change
// followed by a second model call (~0.83 s) only to say "I've done it". A change its own method
// confirmed finishes the turn with a reply built from that result; anything unsure still goes
// back to the model, and the templated reply never claims what the turn did not do.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const osCall = (args) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: "a", function: { name: "os", arguments: JSON.stringify(args) } }] } });
const said = { message: { role: "assistant", content: "I've done that for you." } };

/** A loop whose model makes one os call, then (if asked again) answers; rpc answers `answer`. */
function loopWith({ call, answer, risk = "local-write", voiceMode = true, threadId = "t1", enabled = true }) {
  const calls = [];
  const inference = { chat: async (_p, _m, messages) => { calls.push(messages.length); return calls.length === 1 ? osCall(call) : said; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = enabled === null ? undefined : enabled; // null: the default
  loop.policyByThread.set(threadId, { mode: "assisted", profile: DEFAULT });
  loop._rpcRisk = new Map([[call.cmd.replace(/^do rpc:/u, ""), { risk }]]);
  loop.toolRegistry._osRpcCall = async ({ method }) => ({ ok: true, method, dispatched: true, verified: false, result: typeof answer === "function" ? answer() : answer });
  const deltas = [];
  const turn = (text) => loop.startTurn({ threadId, config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode, onTextDelta: (d) => deltas.push(d),
    homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "appmage-one-call-")) }, text);
  return { turn, calls, deltas };
}

const setting = (value, extra = {}) => ({ ok: true, verified: true, changed: true, setting: "accessibility.magnifier", label: "Magnifier", observed: { value }, previous: !value, ...extra });
const SET = { cmd: "do rpc:OSConfigurationRpc.setSetting", args: { group: "accessibility", key: "magnifier", value: true } };

test("a confirmed setting change finishes the turn in one model call, said from the result", async () => {
  const { turn, calls, deltas } = loopWith({ call: SET, answer: setting(true) });
  const outcome = await turn("turn on the magnifier");
  assert.equal(calls.length, 1, "no second model call");
  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, "Done, magnifier is on.");
  assert.equal(outcome.message.oneCallFinish, true);
  assert.deepEqual(deltas, ["Done, magnifier is on."], "streamed (spoken) like a model reply");
  assert.equal(outcome.message.toolActivity.filter((a) => a.toolName).length, 1);
});

test("off by default: the model writes the reply (accuracy first)", async () => {
  const prev = process.env.APPMAGE_ONE_CALL_FINISH;
  delete process.env.APPMAGE_ONE_CALL_FINISH;
  try {
    const { turn, calls } = loopWith({ call: SET, answer: setting(true), enabled: null });
    const outcome = await turn("turn on the magnifier");
    assert.equal(calls.length, 2, "a second model call writes the reply");
    assert.notEqual(outcome.message?.oneCallFinish, true);
  } finally { if (prev !== undefined) process.env.APPMAGE_ONE_CALL_FINISH = prev; }
});

test("the same in a typed conversation; a level is said with its number", async () => {
  const { turn, calls } = loopWith({ call: { cmd: "do rpc:SystemRpc.adjustSystemControl", args: { type: "volume", value: 25 } }, answer: { ok: true, verified: true, type: "volume", from: 90, to: 25, asked: 25 }, voiceMode: false });
  const outcome = await turn("volume 25");
  assert.equal(calls.length, 1);
  assert.equal(outcome.message.content, "Done, the volume is at 25 now.");
});

test("anything unsure goes back to the model for the reply", async (t) => {
  const cases = [
    ["not confirmed by the method", { answer: { success: true } }, "pin the calculator to the dock"],
    ["a no-op (already so)", { answer: setting(true, { changed: false }) }, "turn on the magnifier"],
    ["failed", { answer: { ok: false, error: "No such setting" } }, "turn on the magnifier"],
    ["a note to relay", { answer: setting(true, { note: "The layout is now custom." }) }, "turn on the magnifier"],
    ["two requests in one", { answer: setting(true) }, "turn on the magnifier and mute the sound"],
    ["a question", { answer: setting(true) }, "what did you just change?"],
    ["not English", { answer: setting(true) }, "Lupe einschalten bitte"],
    ["another language in ASCII", { answer: setting(true) }, "activa la lupa"],
    ["a read, not a change", { answer: setting(true), risk: "read" }, "turn on the magnifier"],
    ["a level other than the one said", { call: { cmd: "do rpc:SystemRpc.adjustSystemControl", args: { type: "volume", value: 50 } }, answer: { ok: true, verified: true, type: "volume", from: 90, to: 50, asked: 50 } }, "volume 25"],
  ];
  for (const [name, options, text] of cases) {
    await t.test(name, async () => {
      const { turn, calls } = loopWith({ call: SET, ...options });
      const outcome = await turn(text);
      assert.ok(calls.length >= 2, `${name}: the model writes the reply`);
      assert.notEqual(outcome.message.oneCallFinish, true);
    });
  }
});

test("every templated reply passes the claim check for the change behind it", async () => {
  const { confirmationText } = await import("../src/server/ai/tools/OneCallFinish.js");
  for (const answer of [setting(true), setting(false), setting("large"), { ok: true, verified: true, type: "brightness", from: 10, to: 40, asked: 40 }, { ok: true, verified: true }]) {
    const result = { ok: true, dispatched: true, verified: false, result: answer };
    const reply = confirmationText(result);
    assert.equal(claimCheck(reply, [recordOf("do rpc:X.y", "local-write", result)], { said: "do it" }), null, reply);
  }
});

test("the turn trace keeps the setup time before the first model call and a one-call finish", async () => {
  const { AgentTurnTrace } = await import("../src/server/ai/diagnostics/AgentTurnTrace.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "one-call-trace-"));
  const trace = new AgentTurnTrace({ dir: () => dir });
  await trace.record("on", { threadId: "t", startedAt: Date.now(), preMs: 42, oneCallFinish: true, modelCalls: [{ ms: 600, toolCalls: 1 }] });
  await trace.record("on", { threadId: "t", startedAt: Date.now(), preMs: 7, modelCalls: [] });
  const [first, second] = fs.readFileSync(path.join(dir, "turn-trace.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(first.preMs, 42);
  assert.equal(first.oneCallFinish, true);
  assert.equal(second.oneCallFinish, undefined);
});
