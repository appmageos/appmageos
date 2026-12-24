// The Voice conversation remembers like a person -- this call in full, a sentence or
// two about each of the last few calls, and lasting facts -- instead of the whole thread.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VoiceMemory, parseSummary, transcriptOf, MAX_CALL_SUMMARIES } from "../src/server/ai/memory/VoiceMemory.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "voice-memory-"));
const call = (id, words) => words.flatMap(([u, a]) => [{ role: "user", content: u, voiceSessionId: id }, { role: "assistant", content: a, voiceSessionId: id }]);

test("a finished call leaves a summary and new facts; repeated facts are not added twice", async () => {
  const dir = tmpDir();
  const replies = [
    '{"summary":"The user asked to move the dentist appointment to Thursday; done.","facts":["Dentist is Dr. Mehta","Prefers mornings"]}',
    '```json\n{"summary":"The user asked about the weather.","facts":["prefers mornings!","Sister is Priya"]}\n```',
  ];
  const seen = [];
  const memory = new VoiceMemory({ dir: () => dir, summarize: async (messages) => { seen.push(messages); return replies.shift(); }, log: quiet });
  await memory.endCall("vs_1", call("vs_1", [["move my dentist to Thursday", "Done, Thursday at ten."]]));
  await memory.endCall("vs_2", call("vs_2", [["weather?", "Sunny."]]));
  const { calls, facts } = await memory.read();
  assert.deepEqual(calls.map((c) => c.voiceSessionId), ["vs_1", "vs_2"]);
  assert.deepEqual(facts.map((f) => f.text), ["Dentist is Dr. Mehta", "Prefers mornings", "Sister is Priya"]);
  assert.match(seen[1][0].content, /Known facts:\n- Dentist is Dr\. Mehta/u, "the summariser is told what is already known");
  assert.match(seen[0][1].content, /^User: move my dentist to Thursday\nAssistant: Done/u);
});

test("an empty call, a repeated end and an unreadable summary keep nothing", async () => {
  const dir = tmpDir();
  let calls = 0;
  const memory = new VoiceMemory({ dir: () => dir, summarize: async () => { calls++; return "not json"; }, log: quiet });
  assert.equal(await memory.endCall("vs_1", [{ role: "assistant", content: "Hi!", voiceSessionId: "vs_1" }]), null);
  assert.equal(calls, 0, "nothing said, no model call");
  assert.equal(await memory.endCall("vs_2", call("vs_2", [["hello", "hi"]])), null);
  assert.deepEqual(await memory.read(), { calls: [], facts: [] });
  assert.equal(parseSummary('{"summary":"","facts":[]}'), null);
  assert.deepEqual(parseSummary('{"summary":"x","facts":["a","b","c","d"]}').facts, ["a", "b", "c"]);
});

test("only the last few calls are kept, and the block is deterministic", async () => {
  const dir = tmpDir();
  let n = 0;
  const memory = new VoiceMemory({ dir: () => dir, summarize: async () => `{"summary":"Call ${++n}.","facts":[]}`, log: quiet });
  for (let i = 1; i <= MAX_CALL_SUMMARIES + 2; i++) await memory.endCall(`vs_${i}`, call(`vs_${i}`, [["hi", "hello"]]));
  const { calls } = await memory.read();
  assert.equal(calls.length, MAX_CALL_SUMMARIES);
  assert.equal(calls[0].summary, "Call 3.");
  const now = Date.now();
  const block = await memory.block(now);
  assert.equal(block, await memory.block(now));
  assert.match(block, /^\[Voice memory/u);
  assert.match(block, /- today \d\d:\d\d: Call 7\./u);
  assert.equal(await new VoiceMemory({ dir: () => tmpDir() }).block(), "", "nothing yet, no block");
});

test("transcripts skip harness notes and keep the end of a long call", () => {
  const text = transcriptOf([{ role: "user", harnessNote: true, content: "[Voice memory ...]" }, { role: "user", content: "a".repeat(20_000) }, { role: "assistant", content: "last words" }]);
  assert.ok(text.length <= 12_001);
  assert.match(text, /last words$/u);
  assert.doesNotMatch(text, /Voice memory/u);
});

test("a voice call sees the memory block and this call only; with memory off, no block", async () => {
  const svc = Object.create(AIAgentService.prototype);
  svc.log = quiet;
  svc.voiceMemory = { kept: async () => ({ block: "[Voice memory: earlier calls]\n- today 09:00: The user asked about lunch.", own: true }) };
  const history = [
    { role: "user", content: "last week's question", voiceSessionId: "vs_old" },
    { role: "assistant", content: "old answer", voiceSessionId: "vs_old" },
    { role: "user", content: "typed in the app" },
    { role: "user", content: "what's on today", voiceSessionId: "vs_now" },
  ];
  svc._memoryAllowed = async () => true;
  const seen = await svc._voiceCallHistory({}, "avatar-live", history, "vs_now", {});
  assert.deepEqual(seen.map((m) => m.content), ["[Voice memory: earlier calls]\n- today 09:00: The user asked about lunch.", "what's on today"]);
  assert.equal(seen[0].harnessNote, true);
  svc._memoryAllowed = async () => false;
  assert.deepEqual((await svc._voiceCallHistory({}, "avatar-live", history, "vs_now", {})).map((m) => m.content), ["what's on today"]);
});

test("ending a call remembers the thread's last voice session, only for the Voice conversation", async () => {
  const svc = Object.create(AIAgentService.prototype);
  svc.log = quiet;
  const ended = [];
  svc.voiceMemory = { endCall: async (id, messages) => { ended.push([id, messages.length]); return { summary: "x" }; } };
  svc._storeForCurrentUser = () => ({ loadAgentContext: async () => [...call("vs_a", [["a", "b"]]), ...call("vs_b", [["c", "d"], ["e", "f"]])] });
  svc._memoryAllowed = async () => true;
  svc.getAgentConfig = async () => ({});
  await svc.endVoiceCall("avatar-live");
  assert.deepEqual(ended, [["vs_b", 4]]);
  assert.equal(await svc.endVoiceCall("voice-probe-1-day"), null);
  svc._memoryAllowed = async () => false;
  assert.equal(await svc.endVoiceCall("avatar-live"), null, "memory off: nothing is summarised");
  assert.equal(ended.length, 1);
});

test("notes kept from a call that held somebody else's text say so by missing the mark", async () => {
  for (const [mark, own] of [[{ readNothing: true }, true], [{ outsideFrom: [] }, true], [{ outsideFrom: ["your mail"] }, false], [{}, false]]) {
    const dir = tmpDir();
    const memory = new VoiceMemory({ dir: () => dir, summarize: async () => '{"summary":"A call.","facts":["Likes tea"]}', log: quiet });
    assert.equal((await memory.kept()).own, true, "nothing kept yet");
    await memory.endCall("vs_1", call("vs_1", [["hi", "hello"]]).map((row) => (row.role === "assistant" ? { ...row, ...mark } : row)));
    assert.equal((await memory.kept()).own, own, JSON.stringify(mark));
  }
});
