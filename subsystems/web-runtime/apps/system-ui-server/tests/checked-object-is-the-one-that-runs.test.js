// Three security reviews in a row (2026-12-17) found a call whose checked form was not the form that ran: an
// empty `script` beside an `argv`, a script given as a list, a command read in one folder and run in another.
// Here every tool gets odd input (wrong types, empty values, two forms at once, fields it does not have), and each
// time either everything that looks at the call and the tool itself get the very same object, or nothing runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { isSettled, settleCall } from "../src/server/ai/permissions/SettledCall.js";
import { rootTextQuestion } from "../src/server/ai/permissions/RootTextCheck.js";
import { BUILT_IN_PROFILES, normalizeProfile, matchRules } from "../src/server/ai/permissions/PermissionProfiles.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";

import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { PermissionPolicyStore } from "../src/server/ai/permissions/PermissionPolicyStore.js";
import { PersistentApprovalStore } from "../src/server/ai/permissions/PersistentApprovalStore.js";
import { PlanApprovals } from "../src/server/ai/permissions/PlanApprovals.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const reply = (content) => ({ message: { role: "assistant", content } });
const toolCall = (name, args) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } });
const tempHome = (t, name = "settled-") => { const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name))); t.after(() => fs.rmSync(home, { recursive: true, force: true })); return home; };

/** A real loop and registry in which nothing really runs: `seen` has what each step was given, `ran` what the tool got. */
function watched(home, responses = []) {
  const inference = { chat: async () => responses.shift() || reply("done") };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  const seen = []; const ran = [];
  const watch = (target, name, at, instead) => {
    const real = target[name].bind(target);
    target[name] = (...args) => { seen.push([name, args[at]]); return instead ? instead(...args) : real(...args); };
  };
  const registry = loop.toolRegistry;
  registry.sandbox = false;
  registry._execute = async (tool, args) => { ran.push([tool, args]); return { ok: true }; };
  for (const name of ["checkExclusion", "describeAction", "formatInput", "auditArgs"]) watch(registry, name, 1);
  watch(loop, "_operationRisk", 1);
  watch(loop, "_decide", 1, () => ({ decision: "review", source: "test" }));
  watch(loop, "_review", 1, () => ({ decision: "allow", source: "reviewer" }));
  watch(loop, "_compareRootText", 1, async () => ({ matches: true, reason: "" }));
  loop._administratorStep = async (_tool, args, _scope, _risk, permission) => { seen.push(["_administratorStep", args]); return { elevation: null, passwordOnly: false, permission }; };
  loop._offeredTools = async () => ({ profile: { id: "test", grants: ["*"] }, tools: [], allows: () => true, allowsOperation: () => true });
  loop.policyByThread.set("t", { mode: "auto", shell: "auto", osCfg: "auto", profile: BUILT_IN_PROFILES[0] });
  return { loop, registry, seen, ran, turn: (said = "go") => loop.startTurn({ threadId: "t", config: { provider: "x", model: "m", systemPrompt: "" }, history: [], homeDir: home }, said) };
}
/** What a step was given: the call itself, or for the reviewer an object that holds it. */
const callIn = ([name, value]) => (name === "_review" ? value.args : value);

const VALUE = { string: "x", integer: 3, number: 3, boolean: true, array: [], object: {} };
const ODD = [null, "", " ", "x", 0, -1, 2.5, true, false, [], [""], ["rm -rf ~"], [["x"]], {}, { a: 1 }, { toString: "x" }];
const definitions = new AgentToolRegistry({}, quiet).getToolDefinitions().map((tool) => tool.function);

/** Odd forms of a call: each field in turn, a field the tool does not have, and fields left out. */
function* odd({ name, parameters }) {
  const fields = Object.entries(parameters?.properties || {}).filter(([field]) => field !== "approval");
  const plain = Object.fromEntries(fields.filter(([field]) => (parameters.required || []).includes(field)).map(([field, schema]) => [field, schema.enum?.[0] ?? VALUE[schema.type] ?? "x"]));
  if (name === "run_privileged") plain.argv = ["true"];
  yield plain;
  for (const extra of ["unknown", "paths", "actionApproval", "menuApproval", "resolvedAccount", "toString"]) yield { ...plain, [extra]: { file: "~/x" } };
  yield JSON.parse(`{"__proto__":{"command":"rm -rf ~"}}`);
  for (const [field] of fields) for (const value of ODD) yield { ...plain, [field]: value };
  for (const [field] of fields) { const { [field]: _, ...rest } = plain; yield rest; }
}

test("every tool: what each check sees is the object that runs, or the call is refused", async (t) => {
  const home = tempHome(t);
  let ranCount = 0; let refusedCount = 0;
  for (const definition of definitions) {
    if (["request_permissions", "check_permission"].includes(definition.name)) continue; // they plan other calls: below
    let ranHere = 0;
    for (const args of [...odd(definition), [], "rm", 5]) {
      const { seen, ran, turn } = watched(home, [toolCall(definition.name, args)]);
      await turn(definition.name === "end_voice" ? "Goodbye, that is all." : "Put the Assistant beside the Browser."); // both are only done when the person said so
      const what = `${definition.name} ${JSON.stringify(args)}`;
      assert.ok(ran.length <= 1, what);
      const calls = seen.filter(([, value]) => value !== undefined).map(callIn);
      if (!ran.length) { refusedCount += 1; continue; }
      ranCount += 1; ranHere += 1;
      const [tool, given] = ran[0];
      assert.equal(tool, definition.name, what);
      assert.ok(calls.length >= 3, `${what}: it was checked`);
      for (const [i, call] of calls.entries()) assert.equal(call, given, `${what}: ${seen[i][0]} saw another object than the one that ran`);
      assert.ok(isSettled(given) && Object.isFrozen(given), what);
      for (const [field, value] of Object.entries(given)) {
        const schema = definition.parameters.properties[field];
        assert.ok(schema, `${what}: ${field} is not an input of the tool`);
        const kind = Array.isArray(value) ? "array" : typeof value;
        if (schema.type) assert.equal(kind, schema.type === "integer" ? "number" : schema.type, `${what}: ${field}`);
        if (kind === "object" || kind === "array") assert.ok(Object.isFrozen(value), `${what}: ${field} can still change`);
      }
    }
    assert.ok(ranHere > 0, `${definition.name}: none of its calls ran, so nothing was proven`);
  }
  assert.ok(ranCount > 300 && refusedCount > 300, `${ranCount} ran, ${refusedCount} refused`);
});

test("run_privileged: what the comparison reads is what runs, or nothing runs", async (t) => {
  const home = tempHome(t);
  const reason = "Checks the printer.";
  const rm = ["rm", "-rf", "/srv/photos"];
  for (const args of [{ script: "", argv: rm }, { script: " ", argv: rm }, { script: "true", argv: rm }, { script: "true", argv: [] }, { script: ["rm -rf /srv/photos"] }, { script: [["rm -rf /srv/photos"]] }, { script: { toString: "x" } }, { script: "" }, { script: "\n" }, { argv: "rm -rf /srv/photos" }, { argv: [rm] }, { argv: [] }, { argv: ["rm", null] }, { argv: ["rm", {}] }, {}, { script: "true", cwd: "srv" }, { script: "true", cwd: ["/srv"] }, { argv: rm, timeoutSeconds: "soon" }]) {
    const { ran, seen, turn } = watched(home, [toolCall("run_privileged", { ...args, reason })]);
    await turn();
    assert.deepEqual(ran, [], JSON.stringify(args)); assert.equal(seen.some(([name]) => name === "_compareRootText"), false, "nothing to describe");
  }
  for (const [args, shows] of [[{ argv: ["rm", 5] }, /\["rm","5"\]/u], [{ script: null, argv: rm }, /rm","-rf"/u], [{ script: "echo a\r\nrm x  \n\n" }, /1\| echo a\n2\| rm x/u]]) {
    const { ran, seen, turn } = watched(home, [toolCall("run_privileged", { ...args, reason })]);
    await turn();
    const compared = seen.find(([name]) => name === "_compareRootText")[1];
    assert.equal(compared, ran[0][1]); assert.match(rootTextQuestion(compared), shows);
    assert.equal("script" in compared && "argv" in compared, false);
  }
});

test("the other ways in: several at once, a workflow's step, a plan and a question about a plan", async (t) => {
  const home = tempHome(t);
  // Several file calls in one: each one is its own object; a bad one is refused and the rest go on.
  const batch = watched(home);
  const messages = [];
  await batch.loop._runBatch({ threadId: "t", calledName: "os", ops: [{ tool: "read_file", args: { path: "~/a" } }, { tool: "read_file", args: { path: ["~/.ssh/id_rsa"] } }, { tool: "read_file", args: { path: "~/b", as: "root" } }, { tool: "read_file", args: { path: "~/c" } }], scope: { threadId: "t", homeDir: home }, call: { id: "c" }, toolActivity: [], messages });
  assert.deepEqual(batch.ran.map(([, args]) => args.path), ["~/a", "~/c"]);
  for (const [, args] of batch.ran) assert.ok(batch.seen.filter((entry) => callIn(entry) === args).length >= 4);
  assert.equal(batch.seen.every((entry) => batch.ran.some(([, args]) => args === callIn(entry))), true);
  assert.equal(JSON.parse(messages[0].content).results.filter((r) => r.code === "INVALID_CALL").length, 2);
  // A workflow step.
  const step = watched(home);
  step.loop._decide = (tool, args) => { step.seen.push(["_decide", args]); return { decision: "allow", source: "test" }; };
  await step.loop.runUnattended({ threadId: "t", script: "make", cwd: "/srv", approved: { scripts: ["make"] }, homeDir: home });
  assert.equal(step.ran.length, 1); for (const entry of step.seen) assert.equal(callIn(entry), step.ran[0][1], entry[0]);
  // check_permission and request_permissions settle the planned call itself.
  const ask = watched(home);
  assert.equal((await ask.loop.checkPermission({ threadId: "t", homeDir: home }, { tool: "run_shell_command", args: { command: ["rm"] } })).decision, "refused");
  assert.equal(ask.seen.length, 0);
  const plan = watched(home, [toolCall("request_permissions", { reason: "r", items: [{ tool: "run_privileged", args: { script: "", argv: ["rm", "-rf", "/srv"], reason: "Checks the printer." } }, { tool: "run_shell_command", args: { command: "make", cwd: "/srv", dry_run: true } }, { tool: "write_file", args: { path: "~/a", content: "x" } }] })]);
  const granted = []; const grant = plan.loop.planApprovals.grant.bind(plan.loop.planApprovals);
  plan.loop.planApprovals.grant = (thread, items, how) => { granted.push(...items); return grant(thread, items, how); };
  await plan.turn();
  assert.deepEqual(granted.map((item) => item.tool), ["write_file"]);
  assert.ok(isSettled(granted[0].args));
});

test("a call nothing settled is settled by the registry before it runs", async () => {
  const registry = new AgentToolRegistry({}, quiet); const ran = [];
  registry._execute = async (_tool, args) => { ran.push(args); return { ok: true }; };
  for (const [tool, args] of [["run_privileged", { script: "", argv: ["rm"], reason: "r" }], ["run_shell_command", { command: ["rm"] }], ["os_rpc_call", { method: "A.b", params: {}, paths: { read: [] } }], ["write_file", { path: { a: 1 }, content: "x" }]]) assert.equal((await registry.execute(tool, args, {})).code, "INVALID_CALL", tool);
  assert.equal(ran.length, 0);
  const args = { command: "ls", cwd: "/a" };
  await registry.execute("run_shell_command", args, {}); args.command = "rm";
  assert.deepEqual({ ...ran[0] }, { command: "ls", cwd: "/a" }, "a copy: the caller cannot change it afterwards");
  const sly = { get command() { return (this.n = (this.n || 0) + 1) > 1 ? "rm" : "ls"; } };
  assert.equal((({ command }) => [command, command])(settleCall("run_shell_command", sly, null)).join(), "ls,ls");
});

test("a coding tool that runs its own commands: one it does not describe as text is the person's to decide", async (t) => {
  const home = tempHome(t); const policyStore = new PermissionPolicyStore(home);
  policyStore.read = async () => ({ shell: "auto", fileWrite: "auto", osCfg: "auto" });
  const service = new AgentPermissionService(null, { policyStore, approvalStore: new PersistentApprovalStore(path.join(home, "rules.json")) });
  const says = async (toolName, args) => (await service.evaluatePermissionRequest({ threadId: "t", toolName, args, scope: { homeDir: home } })).decision;
  assert.equal(await says("run_shell_command", { command: "ls" }), "auto");
  for (const command of [["bash", "-c", "ls"], { a: 1 }, 5]) assert.equal(await says("run_shell_command", { command }), "approval", JSON.stringify(command));
  assert.equal(await says("run_shell_command", { command: ["rm", "-rf", "/"] }), "deny", "what is never allowed is still found");
  assert.equal(await says("write_file", { path: ["/x"], content: "" }), "approval");
});

test("no command of ours makes a call its own tool would refuse", async (t) => {
  const home = tempHome(t); const commands = createCommandRegistry(); const registry = new AgentToolRegistry({}, quiet); let checked = 0;
  for (const command of commands.commands.values()) for (const example of command.examples || []) {
    const call = typeof example === "string" ? { cmd: example } : { cmd: example.cmd || command.name, args: example.args };
    const out = await commands.resolve(call, { threadId: "t", homeDir: home }).catch(() => null);
    for (const op of out?.ops || []) { assert.doesNotThrow(() => registry.settle(op.tool, op.args), `${command.name} ${JSON.stringify(op)}`); checked += 1; }
  }
  assert.ok(checked > 200, `${checked} calls`);
});

test("no saved rule lets a root command touch a file", () => {
  const files = { open: () => true, at: () => [], home: "/home/u" };
  const profile = normalizeProfile({ id: "p", name: "P", rules: [{ kind: "fileRead", pattern: "/srv/private/**", action: "ask" }, ...["open", "private"].map((name) => ({ kind: "command", pattern: `cat /srv/${name}/a`, exact: true, folder: "/", action: "allow", scope: "privileged" }))] });
  const says = (file) => decidePermission({ toolName: "run_privileged", args: settleCall("run_privileged", { argv: ["cat", file], reason: "r" }, null), operationRisk: { risk: "privileged", files }, policy: { profile, mode: "assisted" }, scope: { homeDir: "/home/u" } }).decision;
  assert.equal(says("/srv/open/a"), "ask"); assert.equal(says("/srv/private/a"), "ask");
});

test("an approval given up front holds for a command only in the folder it named", () => {
  const plans = new PlanApprovals(); const call = (command, cwd) => ["run_shell_command", { command, ...(cwd ? { cwd } : {}) }];
  for (const command of ["make", "pytest", "make -j4", "make -fMakefile", "tar -xfa.tar", "sort <notes", "bash<run.sh", "ls", "df -h"]) {
    plans.grant("t", [{ tool: "run_shell_command", args: call(command)[1] }], { byUser: true });
    assert.equal(plans.covers("t", ...call(command)), null, `${command}: no folder`);
    plans.grant("t", [{ tool: "run_shell_command", args: call(command, "/a")[1] }], { byUser: true });
    assert.ok(plans.covers("t", ...call(command, "/a")), command);
    for (const other of ["/b", null]) assert.equal(plans.covers("t", ...call(command, other)), null, `${command} in ${other}`);
  }
  // A line saved for a folder does not hold once the line itself leaves it.
  const saved = { rules: [{ kind: "command", pattern: "make *", folder: "/a", action: "allow" }, { kind: "command", pattern: "cd *", action: "allow" }] };
  assert.equal(matchRules(saved, ...call("make x", "/a"))?.action, "allow"); assert.notEqual(matchRules(saved, ...call("cd /b && make x", "/a"))?.action, "allow");
});
