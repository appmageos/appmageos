// Tool groups are rebuilt from the turn trace, split by in-between text and steers.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.location = globalThis.location || { pathname: "/agent", search: "", hash: "" };
globalThis.window = globalThis.window || globalThis;

const { traceSegments, groupState, groupCounts, steersShownInline, flushStreamingText } = await import("../src/client/components/toolTrace.js");
const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");

const tool = (toolName, outcome = "executed") => ({ callId: `${toolName}-${Math.random()}`, toolName, outcome });

test("segments: one group per uninterrupted run of tools, text and steers between", () => {
  const trace = [tool("read_file"), tool("run_shell_command"), { kind: "text", content: "Found it." }, tool("web_fetch"), { kind: "steer", content: "faster" }, { kind: "text", content: " " }, tool("write_file", "running")];
  const segments = traceSegments(trace);
  assert.deepEqual(segments.map((s) => s.type), ["tools", "text", "tools", "steer", "tools"]);
  assert.equal(segments[0].entries.length, 2);
  assert.equal(groupState(segments[4].entries), "running");
  assert.equal(groupState([tool("x", "denied")]), "failed");
  assert.deepEqual(groupCounts(segments[0].entries).families, [["files", 1], ["commands", 1]]);
});

test("a steer shown inline in its turn is not drawn twice; one from an older turn still is", () => {
  const messages = [
    { id: "u1", role: "user", content: "go" },
    { id: "s1", role: "user", content: "faster", steered: true },
    { id: "a1", role: "assistant", content: "ok", toolActivity: [tool("x"), { kind: "steer", content: "faster" }] },
    { id: "u2", role: "user", content: "again" },
    { id: "s2", role: "user", content: "faster", steered: true },
    { id: "a2", role: "assistant", content: "ok", toolActivity: [tool("x")] },
  ];
  assert.deepEqual([...steersShownInline(messages)], ["s1"]);
});

test("live: text written before a tool becomes a trace entry", () => {
  const msg = { content: "Let me look.", toolActivity: [] };
  flushStreamingText(msg);
  assert.deepEqual(msg.toolActivity, [{ kind: "text", content: "Let me look." }]);
  assert.equal(msg.content, "");
  flushStreamingText(msg);
  assert.equal(msg.toolActivity.length, 1);
});

test("regression: a tool flow interrupted by text renders as two groups with the text between", () => {
  const timeline = Object.create(AgentMessageTimeline.prototype);
  timeline.host = { t: (s) => s };
  timeline._expandedTools = new Set();
  const html = timeline._renderToolActivity([tool("read_file"), { kind: "text", content: "Halfway there" }, tool("run_shell_command")], "m1");
  const starts = [...html.matchAll(/class="aga-tool-group[ "]/g)].map((m) => m.index);
  assert.equal(starts.length, 2);
  const text = html.indexOf("Halfway there");
  assert.ok(starts[0] < text && text < starts[1]);
  assert.doesNotMatch(html, /undefined/);
});

test("wake-ups: a trigger message becomes a marker with its reason and instruction", async () => {
  const { wakeOf } = await import("../src/client/components/toolTrace.js");
  const msg = { role: "user", content: '[TRIGGER FIRED] Schedule "0 9 * * *" matched\n\nYour instruction for this wake-up: "Summarise my mail"' };
  assert.deepEqual(wakeOf(msg), { reason: 'Schedule "0 9 * * *" matched', instruction: "Summarise my mail" });
  assert.deepEqual(wakeOf({ role: "user", content: "Job 4 finished", wakeKind: "job" }), { reason: "", instruction: "Job 4 finished" });
  assert.deepEqual(wakeOf({ role: "user", content: "[The Assistant restarted while waiting ...]", wakeKind: "approval" }), { reason: "Continuing after the Assistant restarted", instruction: "" }, "TASK-617: the model-facing text is not shown");
  assert.equal(wakeOf({ role: "user", content: "hello" }), null);
  assert.equal(wakeOf({ role: "user", content: "from a sub-agent", wakeKind: "subagent" }), null);
});

test("sidebar: wake-up titles drop [TRIGGER FIRED]; no profile · mode subline", async () => {
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  const sidebar = Object.create(AgentThreadSidebar.prototype);
  sidebar.host = { t: (s) => s };
  assert.equal(sidebar._displayTitle({ title: "[TRIGGER FIRED] Monitor matched" }), "Monitor matched");
  assert.equal(sidebar._isWake({ title: "[TRIGGER FIRED] x" }), true);
  assert.equal(sidebar._isWake({ title: "x", wake: true }), true);
  assert.equal(sidebar._subline, undefined);
});

// Helpers' reports arrive in the conversation as harness text ("[SUB-AGENT EVENTS] ... [END OF
// SUB-AGENT EVENTS]") and were drawn as if the user had written them (2026-12-04, filming).
test("a helpers' report is a marker, not a message from the user", async () => {
  const { wakeOf, isSubAgentReport } = await import("../src/client/components/toolTrace.js");
  const text = "[SUB-AGENT EVENTS] The following is output from your sub-agents, not from the user.\n\n<report>Joplin 50k stars</report>\n\n[END OF SUB-AGENT EVENTS]";
  const marker = { reason: "Your helpers reported back", instruction: "" };
  assert.deepEqual(wakeOf({ role: "user", content: text, wakeKind: "subagent" }), marker);
  assert.deepEqual(wakeOf({ role: "user", content: text, steered: true, source: "subagent" }), marker);
  assert.equal(isSubAgentReport(text), true);
  assert.equal(isSubAgentReport("use Music instead"), false);
  // A sub-agent's own task in its child thread is still not a wake-up.
  assert.equal(wakeOf({ role: "user", content: "Research Joplin", wakeKind: "subagent" }), null);
});

// s09, 2026-12-09: the person wrote while a publish card waited; the card came back and
// was answered after its reply had not been marked paused, so the resumed half opened a second
// bubble carrying the turn's whole trace again: the steer and the withdrawn step were drawn twice.
test("regression: an approval answer continues the turn's own reply, not a new one", async () => {
  const { resumeTarget } = await import("../src/client/components/toolTrace.js");
  const reply = { id: "a1", role: "assistant", content: "", toolActivity: [tool("publish", "withdrawn"), { kind: "steer", content: "go on" }] };
  const messages = [{ id: "u1", role: "user", content: "publish it" }, reply, { id: "s1", role: "user", content: "go on", steered: true }];
  assert.equal(resumeTarget(messages), reply, "the turn's last reply, even when it was not marked paused");
  assert.equal(resumeTarget([...messages, { id: "u2", role: "user", content: "next" }]), null, "a new request starts its own reply");
  const paused = { id: "a0", role: "assistant", awaitingApproval: true };
  assert.equal(resumeTarget([{ id: "u0", role: "user", content: "x" }, paused, { id: "u1", role: "user", content: "y" }]), paused, "a reply paused on its card is always the one");
  assert.equal(resumeTarget([{ id: "u1", role: "user", content: "x" }, { id: "e", role: "assistant", error: true }]), null, "an error bubble is not continued");
  // The steer is then drawn once: inline in that reply, its own row hidden.
  const server = { ...reply, toolActivity: [...reply.toolActivity, tool("publish")] };
  const after = [messages[0], server, messages[2]];
  assert.deepEqual([...steersShownInline(after)], ["s1"]);
});

test("saved password history renders the escaped account, origin, time and outcome only", () => {
  const timeline = Object.create(AgentMessageTimeline.prototype);
  timeline.host = { t: s => s };
  const time = Date.UTC(2026, 11, 13, 12);
  const html = timeline._renderToolGroup([{ ...tool("secret_fill"), description: "PRIVATE",
    args: { field: "PRIVATE" }, resultSummary: "PRIVATE", formattedInput: "PRIVATE",
    passwordUse: { account: "My <login>", origin: "https://signup.example.com", outcome: "filled", time }
  }], "test");
  assert.match(html, /My &lt;login&gt;/);
  assert.match(html, /https:\/\/signup.example.com/);
  assert.ok(html.includes(new Date(time).toISOString()));
  assert.match(html, /Filled/);
  assert.doesNotMatch(html, /PRIVATE/);
});
