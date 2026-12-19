// 2026-12-10 test laptop s05 showcase take: one voice turn said "Let me check your calendar.",
// then its answer, then the same answer again reworded. Every reply streamed straight to speech,
// and a check that sent the reply back for correction could not take back what was already said,
// so the corrected reply was spoken after it. A voice turn says its words before a step at once,
// and its one final answer once, after the checks have kept it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const READ = { cmd: "do rpc:CalendarRpc.listEvents", args: { range: "weekend" } };
const INTERIM = "Let me check your calendar.";
const CHECKED = "I've added lunch with Priya to your calendar on Saturday, and the weekend looks sunny with highs around 30 degrees.";
const FINAL = "Saturday you have lunch with Priya at one, and the weekend looks sunny with highs around 30 degrees.";

/** Streamed model calls: words then a calendar read, a reply the claim check sends back, the corrected reply. */
function loopWith({ voiceMode }) {
  const calls = [];
  const streams = [
    [{ type: "text_delta", content: "Let me check " }, { type: "text_delta", content: "your calendar." },
      { type: "tool_call_start", index: 0, callId: "c1", toolName: "os" }, { type: "tool_call_delta", index: 0, argumentChunk: JSON.stringify(READ) }],
    [{ type: "text_delta", content: CHECKED.slice(0, 40) }, { type: "text_delta", content: CHECKED.slice(40) }],
    [{ type: "text_delta", content: FINAL.slice(0, 30) }, { type: "text_delta", content: FINAL.slice(30) }],
  ];
  const inference = {
    async *streamChat(_p, _m, messages) {
      calls.push(messages.at(-1)?.content);
      for (const event of streams[Math.min(calls.length - 1, streams.length - 1)]) yield event;
      yield { type: "done", reason: "stop" };
    },
    chat: async () => { throw new Error("streamed turns only"); },
  };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  loop._rpcRisk = new Map([["CalendarRpc.listEvents", { risk: "read" }]]);
  loop.toolRegistry._osRpcCall = async ({ method }) => ({ ok: true, method, result: { events: [{ title: "Lunch with Priya", start: "Saturday 13:00" }] } });
  const deltas = [];
  const turn = (text) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode, onTextDelta: (d) => deltas.push(d),
    homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "voice-one-answer-")) }, text);
  return { turn, calls, deltas };
}

test("a voice turn whose reply a check sends back says the interim line and one final answer", async () => {
  const { turn, calls, deltas } = loopWith({ voiceMode: true });
  const outcome = await turn("put lunch with Priya on my calendar for Saturday");
  assert.equal(calls.length, 3, "the checked reply was sent back once");
  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, FINAL);
  const spoken = deltas.join("");
  assert.equal(spoken.split(INTERIM).length - 1, 1, "the words before the step are said once");
  assert.ok(spoken.indexOf(INTERIM) < spoken.indexOf(FINAL), "said before the answer");
  assert.equal(spoken.split(FINAL).length - 1, 1, "the final answer is said once");
  assert.doesNotMatch(spoken, /I've added lunch/u, "the reply the check sent back is never said");
  assert.equal(spoken.replace(INTERIM, "").trim(), FINAL, "nothing else is said");
});

test("a typed turn still streams every try live; its result is the final reply", async () => {
  const { turn, deltas } = loopWith({ voiceMode: false });
  const outcome = await turn("put lunch with Priya on my calendar for Saturday");
  assert.equal(outcome.message.content, FINAL);
  assert.match(deltas.join(""), /I've added lunch/u, "typed streaming unchanged: the card replaces it with the final reply");
});
