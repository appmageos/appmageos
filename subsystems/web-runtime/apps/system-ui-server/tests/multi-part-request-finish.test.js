// s05 (2026-12-09 default VM): "Move my 3pm to tomorrow, tell Priya, and play some focus music"
// moved the meeting and started music, then ended with no summary: Priya was never told. A request
// of several parts finishes every part and ends with a short sentence per part (ClaimCheck.partsLeft).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { partsLeft, requestParts } from "../src/server/ai/tools/ClaimCheck.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const ARGS = { "calendar move": { event: "3pm meeting", to: "tomorrow" }, "media play": { query: "focus music" }, "messages send": { to: "Priya", text: "The 3pm moves to tomorrow." } };
const call = (id, name) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(ARGS[name] || {}) } }] } });
const answer = (text) => ({ message: { role: "assistant", content: text } });
const ASK = "Move my 3pm to tomorrow, tell Priya, and play some focus music.";

function harness(script) {
  const seen = [];
  const ran = [];
  const inference = { chat: async (provider, model, messages) => { seen.push(messages.map((m) => ({ role: m.role, content: m.content }))); return script.shift() || answer("(none)"); } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, inference, quiet);
  loop._platformBootstrap = async () => "";
  loop._decide = () => ({ decision: "allow", source: "test" });
  loop.toolRegistry = {
    settle: (_tool, args) => args,
    getToolDefinitions: () => [], describeAction: (n) => n, formatInput: () => "", formatOutput: () => "", auditArgs: () => ({}),
    checkExclusion: () => ({ excluded: false }), execute: async (name) => { ran.push(name); return { ok: true, verified: true }; },
  };
  return { loop, seen, ran };
}
const ctx = { threadId: "t-parts", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/tmp" };

test("regression s05: a multi-part request left half done is sent on once to finish and sum up", async () => {
  const { loop, seen, ran } = harness([call("c1", "calendar move"), call("c2", "media play"), answer("I've moved your 3 PM meeting to tomorrow and started some focus music."),
    call("c3", "messages send"), answer("Your 3 PM is now tomorrow at 3, Priya has a message about it, and focus music is playing.")]);
  const out = await loop.startTurn(ctx, ASK);
  assert.deepEqual(ran, ["calendar move", "media play", "messages send"], "the part left (tell Priya) was done");
  assert.match(out.message.content, /Priya/);
  const note = seen[3].find((m) => m.role === "user" && /^\[Check\]/.test(String(m.content)));
  assert.ok(note, "the model was told the request had parts left");
  assert.match(note.content, /one short sentence per part/);
});

test("a multi-part request finished in full is not sent on", async () => {
  const { loop, seen } = harness([call("c1", "calendar move"), call("c2", "messages send"), call("c3", "media play"), answer("Done: moved, told Priya, music on.")]);
  await loop.startTurn(ctx, ASK);
  assert.equal(seen.length, 4);
});

test("parts: verbs that tell someone count, honest or asking replies pass", () => {
  assert.deepEqual(requestParts(ASK), ["Move my 3pm to tomorrow", "tell Priya", "play some focus music."]);
  const record = [{ tool: "calendar move", family: "calendar move", change: true, ok: true }];
  assert.ok(partsLeft({ said: ASK, record, reply: "I've moved it." }));
  assert.equal(partsLeft({ said: ASK, record, reply: "I moved it, but I couldn't reach Priya." }), null);
  assert.equal(partsLeft({ said: ASK, record, reply: "Which Priya do you mean?" }), null);
  assert.equal(partsLeft({ said: "open my calendar", record: [], reply: "Opened." }), null, "one part only");
});
