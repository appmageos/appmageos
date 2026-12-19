// The one `os` tool inside the real tool loop. A command becomes the same operation
// as before, decided and approved by the same pipeline; grants are checked first; a batch runs
// only the items allowed outright and stops at the first that needs the user.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { z } from "zod";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { definePack } from "../src/server/ai/commands/CommandRegistry.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

/** A model that makes the given os calls, one per model call, then answers "done". */
function scripted(calls) {
  const seen = [];
  const inference = {
    async chat(_p, _m, messages, opts) {
      seen.push({ messages: messages.map((m) => ({ ...m })), tools: opts?.tools?.map((t) => t.function.name) });
      const next = calls.shift();
      if (!next) return { message: { role: "assistant", content: "done" } };
      return { message: { role: "assistant", content: "", tool_calls: [{ id: `c${seen.length}`, type: "function", function: { name: "os", arguments: JSON.stringify(next) } }] } };
    },
  };
  return { inference, seen };
}

const toolReplies = (seen) => seen.at(-1).messages.filter((m) => m.role === "tool").map((m) => ({ name: m.name, content: JSON.parse(m.content) }));

function setup(calls) {
  const { inference, seen } = scripted(calls);
  const l = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  const home = fs.mkdtempSync(`${os.tmpdir()}/os-loop-`);
  return { l, seen, home };
}

test("every profile is offered exactly one tool, os", async () => {
  for (const voiceMode of [false, true]) {
    const { l, seen, home } = setup([]);
    await l.startTurn({ threadId: voiceMode ? "v1" : "t1", voiceMode, config: { provider: "x", model: "m" }, history: [], homeDir: home }, "hi");
    assert.deepEqual(seen[0].tools, ["os"]);
  }
});

test("files read of several paths runs each read and answers as os", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/a.txt`, "alpha");
  fs.writeFileSync(`${home}/b.txt`, "beta");
  const { inference, seen } = scripted([{ cmd: "files read", args: { paths: [`${home}/a.txt`, `${home}/b.txt`] } }]);
  l.inference = inference;
  await l.startTurn({ threadId: "t-read", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "read both");
  const [reply] = toolReplies(seen);
  assert.equal(reply.name, "os");
  assert.equal(reply.content.results.length, 2, JSON.stringify(reply.content));
  assert.match(JSON.stringify(reply.content.results[0].result), /alpha/u);
  assert.match(JSON.stringify(reply.content.results[1].result), /beta/u);
});

test("a batch stops at the first item that needs approval; later items do not run", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/f.txt`, "one two three");
  const { inference, seen } = scripted([{ cmd: "files edit", args: { path: `${home}/f.txt`, edits: [{ find: "one", replace: "1" }, { find: "two", replace: "2" }, { find: "three", replace: "3" }] } }]);
  l.inference = inference;
  let edits = 0;
  const decide = l._decide.bind(l);
  l._decide = (tool, args, scope, risk) => (tool === "edit_file" ? (++edits === 2 ? { decision: "ask", source: "test" } : { decision: "allow", source: "test" }) : decide(tool, args, scope, risk));
  await l.startTurn({ threadId: "t-batch", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "edit");
  const [reply] = toolReplies(seen);
  assert.equal(reply.content.stopped, true);
  assert.equal(reply.content.results[1].notRun, true);
  assert.match(reply.content.note, /item 2 in a call of its own/u);
  assert.equal(fs.readFileSync(`${home}/f.txt`, "utf8"), "1 two three", "only the allowed first edit ran");
});

test("a reviewer's block is never covered inside a batch", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/g.txt`, "x");
  const { inference, seen } = scripted([{ cmd: "files read", args: { paths: [`${home}/g.txt`, `${home}/g.txt`] } }]);
  l.inference = inference;
  l._timedAllow = () => true;
  l._decide = () => ({ decision: "block", source: "reviewer" });
  await l.startTurn({ threadId: "t-block", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "read");
  const [reply] = toolReplies(seen);
  assert.equal(reply.content.results[0].notRun, true);
});

// 2026-12-09: in Auto, a batch item the profile left open ("review") stopped the batch as
// "Needs the user's approval" instead of going to the reviewer like a single call does.
test("in Auto, the reviewer answers each open item of a batch; allowed items run", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/h.txt`, "one two three");
  const { inference, seen } = scripted([{ cmd: "files edit", args: { path: `${home}/h.txt`, edits: [{ find: "one", replace: "1" }, { find: "two", replace: "2" }, { find: "three", replace: "3" }] } }]);
  l.inference = inference;
  const reviewed = [];
  l.reviewer = { review: async ({ toolName }) => { reviewed.push(toolName); return { decision: "allow", reason: "fits the request" }; } };
  const decide = l._decide.bind(l);
  l._decide = (tool, args, scope, risk) => (tool === "edit_file" ? { decision: "review", source: "category" } : decide(tool, args, scope, risk));
  await l.startTurn({ threadId: "t-auto-batch", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "edit");
  const [reply] = toolReplies(seen);
  assert.equal(reply.content.stopped, undefined, JSON.stringify(reply.content));
  assert.deepEqual(reviewed, ["edit_file", "edit_file", "edit_file"]);
  assert.equal(fs.readFileSync(`${home}/h.txt`, "utf8"), "1 2 3");
});

test("in Auto, a reviewer block inside a batch stops it with the reviewer's reason, not an approval", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/k.txt`, "one two");
  const { inference, seen } = scripted([{ cmd: "files edit", args: { path: `${home}/k.txt`, edits: [{ find: "one", replace: "1" }, { find: "two", replace: "2" }] } }]);
  l.inference = inference;
  let n = 0;
  l.reviewer = { review: async () => (++n === 2 ? { decision: "block", reason: "not what was asked" } : { decision: "allow", reason: "ok" }) };
  const decide = l._decide.bind(l);
  l._decide = (tool, args, scope, risk) => (tool === "edit_file" ? { decision: "review", source: "category" } : decide(tool, args, scope, risk));
  await l.startTurn({ threadId: "t-auto-block", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "edit");
  const [reply] = toolReplies(seen);
  assert.equal(reply.content.stopped, true);
  assert.equal(reply.content.results[1].blockedByReviewer, true);
  assert.equal(reply.content.results[1].reason, "not what was asked");
  assert.equal(fs.readFileSync(`${home}/k.txt`, "utf8"), "1 two");
});

test("a single os command needing approval pauses with the real operation, and the reply is named os", async () => {
  const { l, home } = setup([]);
  const { inference, seen } = scripted([{ cmd: "files write", args: { path: `${home}/new.txt`, content: "hi" } }]);
  l.inference = inference;
  l._decide = () => ({ decision: "ask", source: "test" });
  const outcome = await l.startTurn({ threadId: "t-ask", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "write");
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.toolName, "write_file");
  assert.equal(fs.existsSync(`${home}/new.txt`), false, "nothing ran before approval");
  await l.resumeApproval(outcome.approval.id, false);
  const [reply] = toolReplies(seen);
  assert.equal(reply.name, "os");
  assert.equal(reply.content.denied, true);
});

test("voice cannot run the shell: refused before any decision", async () => {
  const { l, home } = setup([]);
  const { inference, seen } = scripted([{ cmd: "shell run", args: { command: "touch pwned" } }]);
  l.inference = inference;
  let decided = 0;
  l._decide = () => { decided++; return { decision: "allow", source: "test" }; };
  await l.startTurn({ threadId: "v-shell", voiceMode: true, config: { provider: "x", model: "m" }, history: [], homeDir: home }, "run it");
  const [reply] = toolReplies(seen);
  assert.equal(reply.content.code, "NOT_GRANTED");
  assert.equal(decided, 0);
});

test("only file operations run several in one call", async () => {
  const { l, home } = setup([]);
  l.commands.register(definePack({ namespace: "multi", commands: { go: { description: "Two RPCs", args: z.object({}), to: () => ({ ops: [{ rpc: "A.b" }, { rpc: "C.d" }] }) } } }));
  const { inference, seen } = scripted([{ cmd: "multi go" }]);
  l.inference = inference;
  await l.startTurn({ threadId: "t-multi", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "go");
  assert.equal(toolReplies(seen)[0].content.code, "NOT_BATCHABLE");
});

// 2026-12-04: the probe and turn trace saw only "read_file"/"os_rpc_call", not which command ran.
test("each step of a turn names the os command it came from; model calls are kept for the trace", async () => {
  const { l, home } = setup([]);
  fs.writeFileSync(`${home}/n.txt`, "note");
  const { inference } = scripted([{ cmd: "files read", args: { paths: [`${home}/n.txt`] } }, { cmd: "help" }]);
  l.inference = inference;
  const out = await l.startTurn({ threadId: "t-tag", config: { provider: "x", model: "m" }, history: [], homeDir: home }, "read it");
  const steps = (out.message?.toolActivity || []).filter((a) => a.toolName);
  assert.ok(steps.some((a) => a.toolName === "read_file" && a.command === "files read"), JSON.stringify(steps));
  assert.equal(l.takeModelCalls("t-tag").length, 3);
  assert.deepEqual(l.takeModelCalls("t-tag"), [], "taking them clears them");
});
