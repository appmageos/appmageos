// A workflow step goes through the Assistant's own command path (AgentToolLoop
// .runUnattended): the same command resolution, exclusions and deny rules, redaction and
// read-back. Where a conversation would ask the person, only the workflow's approval answers,
// and only for the commands (and exact scripts) it names. The workflow and thread commands are
// the same in the os tool as in os-cfg (both call WorkflowRpc).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

function setup() {
  const rpcCalls = [];
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} }, invokeRpc: async (method, params) => { rpcCalls.push({ method, params }); return { ok: true }; } }, { chat: async () => ({}) }, log);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wf-unattended-"));
  return { loop, home, rpcCalls };
}

test("a change runs only when the workflow's approval names its command", async () => {
  const { loop, home } = setup();
  const target = path.join(home, "note.txt");
  const refused = await loop.runUnattended({ threadId: "workflow-run-test-1", cmd: "files write", args: { path: target, content: "hi" }, approved: {}, homeDir: home });
  assert.deepEqual([refused.ok, refused.code], [false, "APPROVAL_REQUIRED"]);
  assert.equal(fs.existsSync(target), false, "nothing was written");
  const other = await loop.runUnattended({ threadId: "workflow-run-test-1", cmd: "files write", args: { path: target, content: "hi" }, approved: { commands: ["files mkdir"] }, homeDir: home });
  assert.equal(other.code, "APPROVAL_REQUIRED", "an approval for another command does not cover it");
  const ran = await loop.runUnattended({ threadId: "workflow-run-test-1", cmd: "files write", args: { path: target, content: "hi" }, approved: { commands: ["files write"] }, homeDir: home });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(fs.readFileSync(target, "utf8"), "hi");
});

test("a read runs without an approval", async () => {
  const { loop, home } = setup();
  fs.writeFileSync(path.join(home, "a.txt"), "alpha");
  const read = await loop.runUnattended({ threadId: "workflow-run-test-2", cmd: "files read", args: { paths: path.join(home, "a.txt") }, approved: {}, homeDir: home });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.match(JSON.stringify(read.result), /alpha/u);
});

test("terminal commands only as approved scripts, by their exact text", async () => {
  const { loop, home } = setup();
  const viaDo = await loop.runUnattended({ threadId: "workflow-run-test-3", cmd: "shell run", args: { command: "true" }, approved: { commands: ["shell run"] }, homeDir: home });
  assert.equal(viaDo.code, "USE_SCRIPT");
  const unlisted = await loop.runUnattended({ threadId: "workflow-run-test-3", cmd: "shell run", script: "echo other", approved: { scripts: ["echo approved"] }, homeDir: home });
  assert.equal(unlisted.code, "APPROVAL_REQUIRED");
});

test("hard exclusions refuse whatever the approval says", async () => {
  const { loop, home } = setup();
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "SECRET");
  const out = await loop.runUnattended({ threadId: "workflow-run-test-4", cmd: "files write", args: { path: path.join(home, ".ssh", "id_ed25519"), content: "x" }, approved: { commands: ["files write"] }, homeDir: home });
  assert.equal(out.ok, false);
  assert.ok(["EXCLUDED", "NEEDS_PERSON", "DENIED"].includes(out.code), JSON.stringify(out));
  assert.equal(fs.readFileSync(path.join(home, ".ssh", "id_ed25519"), "utf8"), "SECRET");
});

test("an unknown command fails with the registry's own answer", async () => {
  const { loop, home } = setup();
  const out = await loop.runUnattended({ threadId: "workflow-run-test-5", cmd: "files shred", args: {}, approved: { commands: ["files shred"] }, homeDir: home });
  assert.equal(out.ok, false);
});

test("the workflow and thread commands map to WorkflowRpc, the same methods os-cfg calls", async () => {
  const reg = createCommandRegistry();
  const rpcOf = async (cmd, args = {}) => {
    const out = await reg.resolve({ cmd, args });
    assert.ok(out.ops, `${cmd}: ${JSON.stringify(out.result)}`);
    return out.ops[0].args;
  };
  const wf = { name: "x", steps: [{ notify: "hi" }] };
  assert.deepEqual(await rpcOf("workflow create", { workflow: wf }), { method: "WorkflowRpc.create", params: { workflow: wf } });
  assert.deepEqual(await rpcOf("workflow create", { workflow: JSON.stringify(wf), replace: true }), { method: "WorkflowRpc.create", params: { workflow: wf, replace: true } });
  assert.deepEqual(await rpcOf("workflow validate tidy"), { method: "WorkflowRpc.validate", params: { id: "tidy" } });
  assert.deepEqual(await rpcOf("workflow dry-run tidy", { event: { a: 1 } }), { method: "WorkflowRpc.dryRun", params: { id: "tidy", event: { a: 1 } } });
  assert.deepEqual(await rpcOf("workflow run tidy"), { method: "WorkflowRpc.run", params: { id: "tidy" } });
  assert.deepEqual(await rpcOf("workflow run show run-123-abcd"), { method: "WorkflowRpc.runShow", params: { runId: "run-123-abcd" } });
  assert.deepEqual(await rpcOf("workflow runs tidy"), { method: "WorkflowRpc.runs", params: { workflowId: "tidy" } });
  assert.deepEqual(await rpcOf("workflow resume run-123-abcd", { answer: "yes" }), { method: "WorkflowRpc.resume", params: { runId: "run-123-abcd", answer: "yes" } });
  for (const verb of ["list", "show x", "delete x", "approve x", "pause run-1234", "cancel run-1234"]) await rpcOf(`workflow ${verb}`);
  assert.deepEqual(await rpcOf("thread send", { threadId: "t", text: "hi", data: { a: 1 } }), { method: "WorkflowRpc.sendToThread", params: { threadId: "t", text: "hi", data: { a: 1 } } });
  assert.deepEqual(await rpcOf("thread new", { title: "T", agenda: "A" }), { method: "WorkflowRpc.newThread", params: { title: "T", agenda: "A" } });
  const bad = await reg.resolve({ cmd: "workflow create", args: { workflow: "{not json" } });
  assert.equal(bad.result.code, "INVALID_ARGS");

  const cli = fs.readFileSync(new URL("../src/bin/os-cfg.js", import.meta.url), "utf8");
  for (const method of ["create", "validate", "dryRun", "approve", "run", "runShow", "list", "show", "remove", "pause", "resume", "cancel", "runs", "sendToThread", "newThread"]) {
    assert.ok(cli.includes(`'WorkflowRpc.${method}'`), `os-cfg calls WorkflowRpc.${method}`);
  }
});
