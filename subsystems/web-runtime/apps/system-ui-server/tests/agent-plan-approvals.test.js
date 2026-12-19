// Asking once, up front (request_permissions). Each planned action is checked like the
// real call; Auto's reviewer answers what it can; the rest goes to the user on one card; approved
// actions then run without asking, exactly as listed, for the lifetime the user's request implies.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { PlanApprovals, actionKey, normalizeLifetime, normalizePlanItems } from "../src/server/ai/permissions/PlanApprovals.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-plan-")));
const reply = (content) => ({ message: { role: "assistant", content } });
const toolCall = (name, args, id = "c1") => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });

function loopWith(responses, policy) {
  let n = 0;
  const seen = [];
  const inference = { chat: async (_p, _m, messages) => { seen.push(messages.map((m) => ({ role: m.role, content: m.content }))); return responses[Math.min(n++, responses.length - 1)]; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: [] }) };
  return { loop, seen };
}

test("the same action is the same target; incidental arguments do not matter", () => {
  assert.equal(actionKey("run_shell_command", { command: "make  install", cwd: "/a", yield_ms: 5 }), actionKey("run_shell_command", { command: "make install", cwd: "/a/" }));
  assert.notEqual(actionKey("run_shell_command", { command: "make install", cwd: "/a" }), actionKey("run_shell_command", { command: "make install", cwd: "/b" }), "another folder");
  assert.equal(actionKey("run_shell_command", { command: "make install" }), null, "which folder is not known");
  assert.notEqual(actionKey("run_shell_command", { command: "make install", cwd: "/a" }), actionKey("run_shell_command", { command: "make install", cwd: "/a", unsandboxed: true }));
  assert.notEqual(actionKey("os_rpc_call", { method: "A.b", params: { x: 1 } }), actionKey("os_rpc_call", { method: "A.b", params: { x: 2 } }));
  assert.equal(normalizePlanItems([{ tool: "permissions_status", args: {} }, { tool: "write_file", args: { path: "a" } }, { tool: "write_file", args: { path: "a" } }]).length, 1);
});

test("lifetimes follow the request: task (default), conversation, until a named time", () => {
  let now = 1_000_000;
  const store = new PlanApprovals({ now: () => now });
  const a = { tool: "write_file", args: { path: "~/a" } };
  const b = { tool: "write_file", args: { path: "~/b" } };
  const c = { tool: "write_file", args: { path: "~/c" } };
  store.grant("t", [a], { byUser: true, lifetime: normalizeLifetime(undefined) });
  store.grant("t", [b], { byUser: true, lifetime: normalizeLifetime("conversation") });
  store.grant("t", [c], { byUser: true, lifetime: normalizeLifetime({ type: "until", until: new Date(now + 3600_000).toISOString() }, now) });
  assert.ok(store.covers("t", "write_file", { path: "~/a" }));
  store.endTask("t");
  assert.equal(store.covers("t", "write_file", { path: "~/a" }), null, "task approvals end with the task");
  assert.ok(store.covers("t", "write_file", { path: "~/b" }), "conversation approvals stay");
  assert.ok(store.covers("t", "write_file", { path: "~/c" }));
  now += 3601_000;
  assert.equal(store.covers("t", "write_file", { path: "~/c" }), null, "until a time");
  assert.ok(store.covers("t", "write_file", { path: "~/b" }));
  assert.equal(normalizeLifetime({ type: "until", until: "yesterday" }).type, "task", "an unreadable time falls back to the task");
  store.grant("t", [b], { byUser: false, lifetime: { type: "task" } });
  store.endTask("t");
  assert.ok(store.covers("t", "write_file", { path: "~/b" }), "a later shorter grant never shortens a longer one");
});

test("a gate (credentials) is covered only by the user's own approval", () => {
  const store = new PlanApprovals();
  store.grant("t", [{ tool: "request_sandbox_access", args: { kind: "read", target: "~/.gnupg" } }], { byUser: false });
  assert.equal(store.covers("t", "request_sandbox_access", { kind: "read", target: "~/.gnupg" }, { gate: true }), null);
  store.grant("t", [{ tool: "request_sandbox_access", args: { kind: "read", target: "~/.gnupg" } }], { byUser: true });
  assert.ok(store.covers("t", "request_sandbox_access", { kind: "read", target: "~/.gnupg" }, { gate: true }));
});

test("in Auto, one card lists only what the reviewer left; approved, the task runs without asking again", async () => {
  const h = home();
  fs.mkdirSync(path.join(h, "Documents"));
  const plan = {
    reason: "Set up the project notes.",
    lifetime: "task",
    items: [
      { tool: "run_shell_command", args: { command: "ls" }, why: "look" },                                         // profile allows
      { tool: "write_file", args: { path: "~/Documents/notes.md", content: "x" }, why: "write notes" },             // reviewer allows
      { tool: "request_sandbox_access", args: { kind: "read", target: "~/.gnupg", reason: "r" }, why: "keys" },     // gate: the user
      { tool: "write_file", args: { path: "~/.ssh/config", content: "x" }, why: "nope" },                           // deny rule
    ],
  };
  const { loop, seen } = loopWith([toolCall("request_permissions", plan), toolCall("write_file", { path: "~/Documents/notes.md", content: "hello" }, "c2"), reply("Done.")],
    { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  const reviewed = [];
  loop._review = async (_t, input) => { reviewed.push(input.toolName); return { decision: "allow", source: "reviewer" }; };
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: h }, "set up my notes");
  assert.equal(first.type, "pendingApproval");
  assert.deepEqual(first.approval.args.items.map((i) => i.tool), ["request_sandbox_access"], "only the gate reaches the user");
  assert.match(first.approval.formattedInput, /until this task is done/u);
  assert.deepEqual(reviewed, ["write_file"], "the reviewer was asked once, up front");
  const done = await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(done.type, "message");
  const planResult = JSON.parse(seen[1].at(-1).content);
  assert.equal(planResult.notAllowed.length, 1, "the deny rule is reported, not asked");
  assert.equal(planResult.sandboxGrantsApplied[0].ok, true);
  const write = done.message.toolActivity.find((e) => e.toolName === "write_file");
  assert.equal(write.outcome, "executed");
  assert.equal(write.permission.source, "pre-approved");
  assert.deepEqual(reviewed, ["write_file"], "and not again when it ran");
  assert.equal(fs.readFileSync(path.join(h, "Documents", "notes.md"), "utf8"), "hello");
  assert.equal(loop.planApprovals.covers("t1", "write_file", { path: "~/Documents/notes.md" }), null, "the task ended with the final reply");
});

test("nothing left for the user: no card at all", async () => {
  const { loop } = loopWith([toolCall("request_permissions", { reason: "r", items: [{ tool: "run_shell_command", args: { command: "ls" }, why: "w" }] }), reply("ok")],
    { mode: "assisted", profile: DEFAULT });
  const out = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home() }, "go");
  assert.equal(out.type, "message");
});

test("a conversation-long approval survives the task's end", async () => {
  const plan = { reason: "r", lifetime: "conversation", items: [{ tool: "write_file", args: { path: "~/Documents/log.md", content: "x" }, why: "w" }] };
  const { loop } = loopWith([toolCall("request_permissions", plan), reply("ok")], { mode: "assisted", profile: DEFAULT });
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home() }, "keep a log from now on");
  assert.match(first.approval.formattedInput, /for the rest of this conversation/u);
  await loop.resumeApproval(first.approval.id, true, null, {});
  assert.ok(loop.planApprovals.covers("t1", "write_file", { path: "~/Documents/log.md" }));
});

test("a plan's result is never shown as a refusal", async () => {
  const { loop } = loopWith([reply("ok")], { mode: "assisted", profile: DEFAULT });
  const text = loop.toolRegistry.formatOutput("request_permissions", { ok: true, ready: [], approvedByReviewer: [], notAllowed: [{ tool: "write_file", args: {}, reason: "x" }] });
  assert.doesNotMatch(String(text), /^Refused/u);
});

test("check_permission lists what the sandbox will need, so the plan can include it", async () => {
  const h = home();
  const { loop } = loopWith([reply("ok")], { mode: "auto", profile: DEFAULT });
  loop.toolRegistry._sandboxInstance = () => ({});
  const out = await loop.checkPermission({ threadId: "t1", homeDir: h }, { tool: "run_shell_command", args: { command: "curl -sS https://example.org/ -o ~/Documents/p.html" } });
  assert.deepEqual(out.sandboxNeeds.map((n) => n.kind).sort(), ["host", "write"]);
});

test("sandbox access the reviewer approved in a plan applies at once", async () => {
  const h = home();
  const plan = { reason: "r", items: [{ tool: "request_sandbox_access", args: { kind: "host", target: "example.org", reason: "r" }, why: "download" }] };
  const { loop } = loopWith([toolCall("request_permissions", plan), reply("ok")], { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  loop._review = async () => ({ decision: "allow", source: "reviewer" });
  const out = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: h }, "download example.org");
  assert.equal(out.type, "message");
  assert.deepEqual(loop.toolRegistry.sandboxGrantsFor("t1").hosts, ["example.org"]);
});

test("credential reads can be planned: one card for both", async () => {
  const plan = { reason: "r", items: [
    { tool: "read_file", args: { path: "~/.config/gh/hosts.yml" }, why: "accounts" },
    { tool: "read_file", args: { path: "~/.config/rclone/rclone.conf" }, why: "accounts" }] };
  const { loop } = loopWith([toolCall("request_permissions", plan), reply("ok")], { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  loop._review = async () => ({ decision: "allow", source: "reviewer" });
  const out = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home() }, "which accounts");
  assert.equal(out.type, "pendingApproval");
  assert.equal(out.approval.args.items.length, 2, "both on one card (credentials always go to the user)");
});

test("a sub-agent is covered by what the user approved up front in the conversation that started it -- the same actions only", () => {
  const plan = new PlanApprovals();
  const append = { tool: "os_semantic_ui", args: { kind: "command", id: "office.writer.append-plain-text", value: "Summary: over by 3,170." } };
  plan.grant("avatar-live", [append], { byUser: true, lifetime: { type: "task" } });
  plan.link("subagent-sa-1", "avatar-live");
  plan.link("subagent-sa-2", "subagent-sa-1");
  assert.ok(plan.covers("subagent-sa-1", append.tool, append.args));
  assert.ok(plan.covers("subagent-sa-2", append.tool, append.args), "and its own sub-agents");
  assert.equal(plan.covers("subagent-sa-1", append.tool, { ...append.args, id: "office.writer.save-docx-as", value: "/tmp/x.docx" }), null, "nothing broader");
  assert.equal(plan.covers("unrelated", append.tool, append.args), null);
  // The parent's task ends: so does what the sub-agent inherited.
  plan.endTask("avatar-live");
  assert.equal(plan.covers("subagent-sa-1", append.tool, append.args), null);
  // A parent can't be covered by its child's grants.
  plan.grant("subagent-sa-1", [append], { byUser: true });
  assert.equal(plan.covers("avatar-live", append.tool, append.args), null);
});
