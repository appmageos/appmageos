// The validator is what stops an agent storing a workflow that fails later with nobody
// watching. Each broken workflow below gets one specific error: where (at), which rule (code),
// and what fits (expected). Commands are checked against the real command packs and the real
// agent catalogue; one RPC's schema stands in for the live registry.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { validateWorkflow } from "../src/server/ai/workflows/WorkflowValidator.js";
import { commandInfoFrom, jsonCheck } from "../src/server/ai/workflows/WorkflowCommands.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { LIMITS } from "../src/server/ai/workflows/WorkflowFormat.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const catalogue = new AgentCatalogue({ roots: [path.join(repo, "project/agent-contracts/generated")] });
const commands = createCommandRegistry({ catalogue });
const RPC_SCHEMAS = { "NotificationRpc.setDndEnabled": z.object({ enabled: z.boolean() }).strict() };
const commandInfo = commandInfoFrom({ commands, rpcSchema: async (method) => RPC_SCHEMAS[method] || null });

const sample = { event: { file: { path: "/home/me/Downloads/a.pdf", name: "a.pdf", size: 10 }, files: ["/a", "/b"], count: 3 } };
const wf = (steps, extra = {}) => ({ name: "Test", sample, steps, ...extra });
const check = (workflow) => validateWorkflow(workflow, { commandInfo });

/** Exactly one error, with this at and code; its message matches when given. */
async function oneError(workflow, at, code, message = null) {
  const result = await check(workflow);
  assert.equal(result.ok, false, "expected the workflow to be refused");
  const found = result.errors.filter((e) => e.code === code && e.at === at);
  assert.equal(found.length, 1, `expected ${code} at ${at}; got ${JSON.stringify(result.errors, null, 1)}`);
  if (message) assert.match(found[0].message, message);
  assert.equal(result.digest, null, "a refused workflow has no digest to approve");
  return found[0];
}

test("a correct workflow validates, lists its approvals, scripts and digest", async () => {
  const result = await check(wf([
    { id: "text", do: "files read", args: { paths: "{{event.file.path}}" } },
    { id: "kind", agent: "Is this an invoice? Answer yes or no.", input: "{{steps.text.result}}", answers: ["yes", "no"] },
    { if: { field: "steps.kind.answer", equals: "yes" },
      then: [{ do: "files move", args: { paths: "{{event.file.path}}", to: "~/Documents/Invoices" } }, { notify: "Filed {{event.file.name}}" }],
      else: [{ stop: "Not an invoice" }] },
    { id: "dnd", do: "setting:accessibility.colorFilter", args: { value: "grayscale" } },
    { id: "zip", script: "zip -r ~/out.zip ~/Reports" },
    { do: "setting:accessibility.colorFilter" },
  ]));
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.match(result.digest, /^sha256:[0-9a-f]{64}$/u);
  const approvals = Object.fromEntries(result.approvals.map((a) => [a.command, a]));
  assert.equal(approvals["files move"].risk, "destructive");
  assert.deepEqual(approvals["files move"].steps, ["steps[2].then[0]"]);
  assert.equal(approvals["setting:accessibility.colorFilter"].risk, "local-write");
  assert.deepEqual(approvals["setting:accessibility.colorFilter"].steps, ["steps[3]"], "reading a setting (no value) needs no approval");
  assert.equal(approvals["files read"], undefined, "reads need no approval");
  assert.deepEqual(result.scripts, [{ at: "steps[4]", step: "zip", text: "zip -r ~/out.zip ~/Reports" }]);
});

test("the shape of the file", async () => {
  await oneError("x", "", "NOT_AN_OBJECT");
  await oneError({ steps: [{ notify: "hi" }] }, "name", "NAME_REQUIRED");
  await oneError({ name: "x", steps: [] }, "steps", "STEPS_REQUIRED");
  await oneError({ name: "x", steps: [{ notify: "hi" }], trigger: "daily" }, "trigger", "UNKNOWN_KEY", /Unknown top-level key "trigger"/u);
  await oneError({ name: "x", id: "Bad Id", steps: [{ notify: "hi" }] }, "id", "BAD_ID");
  await oneError({ name: "x", sample: { events: {} }, steps: [{ notify: "hi" }] }, "sample", "BAD_SAMPLE");
  await oneError(wf([{ notify: "hi" }], { limits: { maxLoop: 5000 } }), "limits.maxLoop", "BAD_LIMIT", /1 to 1000/u);
  await oneError(wf([{ notify: "hi" }], { limits: { retries: 3 } }), "limits.retries", "UNKNOWN_KEY");
});

test("each step has exactly one kind, known keys and a unique, well-formed id", async () => {
  await oneError(wf([{ id: "a" }]), "steps[0]", "NO_KIND");
  await oneError(wf([{ notify: "a", stop: "b" }]), "steps[0]", "SEVERAL_KINDS", /notify and stop/u);
  const e = await oneError(wf([{ notify: "a", text: "b" }]), "steps[0]", "UNKNOWN_KEY", /Unknown key "text" on a notify step/u);
  assert.match(e.expected, /title/u);
  await oneError(wf([{ id: "x", notify: "a" }, { id: "x", notify: "b" }]), "steps[1]", "DUPLICATE_ID", /already used at steps\[0\]/u);
  await oneError(wf([{ id: "Move File", notify: "a" }]), "steps[0]", "BAD_ID");
  await oneError(wf(["notify"]), "steps[0]", "STEP_NOT_OBJECT");
});

test("commands must exist in the packs or the catalogue, with arguments that fit", async () => {
  const unknown = await oneError(wf([{ do: "files shred", args: { paths: "/a" } }]), "steps[0].do", "UNKNOWN_COMMAND");
  assert.match(unknown.expected, /one of: .*cmd:files/u, "offers the nearest commands");
  await oneError(wf([{ do: "rpc:NoSuchRpc.doThing" }]), "steps[0].do", "UNKNOWN_COMMAND");
  await oneError(wf([{ do: "rpc call", args: { method: "X.y" } }]), "steps[0].do", "UNKNOWN_COMMAND", /rpc:Class\.method/u);
  await oneError(wf([{ do: "files move ~/a ~/b" }]), "steps[0].do", "UNKNOWN_COMMAND", /only the command \("files move"\)/u);
  await oneError(wf([{ do: "files {{event.verb}}" }]), "steps[0].do", "COMMAND_TEMPLATE");
  await oneError(wf([{ do: "files move", args: { paths: "/a" } }]), "steps[0].args", "BAD_ARGS", /"files move": to: Required/u);
  await oneError(wf([{ do: "files move", args: ["/a"] }]), "steps[0].args", "ARGS_OBJECT");
  await oneError(wf([{ do: "setting:accessibility.colorFilter", args: { value: "sepia" } }]), "steps[0].args", "BAD_ARGS", /value: expected one of/u);
  await oneError(wf([{ do: "rpc:NotificationRpc.setDndEnabled", args: { enabled: "yes" } }]), "steps[0].args", "BAD_ARGS", /enabled: Expected boolean/u);
  await oneError(wf([{ do: "rpc:NotificationRpc.setDndEnabled", args: { enabled: true, until: 5 } }]), "steps[0].args", "BAD_ARGS", /Unrecognized key/u);
  await oneError(wf([{ do: "files move", args: { paths: "/a", to: "/b" }, onError: "retry" }]), "steps[0].onError", "BAD_ON_ERROR");
});

test("templates over the sample are checked with the sample's values; run-time values only for presence", async () => {
  // event.count is a number in the sample; files move wants text.
  await oneError(wf([{ do: "files move", args: { paths: "/a", to: "{{event.count}}" } }]), "steps[0].args", "BAD_ARGS", /to: Expected string, received number/u);
  // A step's result is only known when it runs: no type error now.
  const later = await check(wf([{ id: "dir", do: "files read", args: { paths: "/a" } }, { do: "files move", args: { paths: "/x", to: "{{steps.dir.result}}" } }]));
  assert.equal(later.ok, true, JSON.stringify(later.errors));
});

test("commands a workflow may not run", async () => {
  await oneError(wf([{ do: "admin run", args: { reason: "x", argv: ["id"] } }]), "steps[0].do", "PRIVILEGED", /administrator password/u);
  await oneError(wf([{ do: "shell run", args: { command: "ls" } }]), "steps[0].do", "USE_SCRIPT");
  await oneError(wf([{ script: "rm -rf {{event.file.path}}" }]), "steps[0].script", "SCRIPT_TEMPLATE");
  await oneError(wf([{ script: "" }]), "steps[0]", "SCRIPT_REQUIRED");
});

test("every template reference resolves to something that exists before it", async () => {
  await oneError({ name: "x", steps: [{ notify: "{{event.subject}}" }] }, "steps[0].notify", "UNDECLARED_INPUT", /"sample.event" does not declare/u);
  const field = await oneError(wf([{ notify: "{{event.file.title}}" }]), "steps[0].notify", "UNKNOWN_FIELD", /no field file\.title/u);
  assert.match(field.expected, /file\.name/u);
  await oneError(wf([{ notify: "{{steps.later.result}}" }, { id: "later", do: "files read", args: { paths: "/a" } }]), "steps[0].notify", "UNKNOWN_STEP", /before it has run/u);
  await oneError(wf([{ notify: "{{steps.nope.result}}" }]), "steps[0].notify", "UNKNOWN_STEP", /no earlier step has id "nope"/u);
  await oneError(wf([{ id: "say", notify: "a" }, { notify: "{{steps.say.result}}" }]), "steps[1].notify", "NO_RESULT");
  await oneError(wf([{ id: "r", do: "files read", args: { paths: "/a" } }, { notify: "{{steps.r.output}}" }]), "steps[1].notify", "BAD_STEP_FIELD");
  await oneError(wf([{ notify: "{{vars.total}}" }]), "steps[0].notify", "UNKNOWN_VAR");
  await oneError(wf([{ notify: "{{item}}" }]), "steps[0].notify", "ITEM_OUTSIDE_EACH");
  await oneError(wf([{ notify: "{{env.HOME}}" }]), "steps[0].notify", "BAD_REFERENCE", /starts with "env"/u);
  await oneError(wf([{ notify: "{{run.secret}}" }]), "steps[0].notify", "BAD_REFERENCE");
  await oneError(wf([{ notify: "{{event..x}}" }]), "steps[0].notify", "BAD_REFERENCE", /is not a path/u);
  // A step in one branch may not have run after the if; one in both branches has.
  const onlyThen = { if: { field: "event.count", gt: 1 }, then: [{ id: "a", do: "files read", args: { paths: "/a" } }], else: [{ notify: "{{steps.a.result}}" }] };
  await oneError(wf([onlyThen]), "steps[0].else[0].notify", "UNKNOWN_STEP");
  await oneError(wf([{ ...onlyThen, else: [{ notify: "no" }] }, { notify: "{{steps.a.ok}}" }]), "steps[1].notify", "UNKNOWN_STEP");
  await oneError(wf([{ each: "{{event.files}}", max: 3, steps: [{ set: { last: "{{item}}" } }] }, { notify: "{{vars.last}}" }]), "steps[1].notify", "UNKNOWN_VAR");
  const both = await check(wf([{ if: { field: "event.count", gt: 1 }, then: [{ set: { size: "big" } }], else: [{ set: { size: "small" } }] }, { notify: "{{vars.size}}" }]));
  assert.equal(both.ok, true, JSON.stringify(both.errors));
  const ok = await check(wf([{ set: { n: "{{event.count}}" } }, { each: "{{event.files}}", max: 5, steps: [{ notify: "{{item}} {{vars.n}}" }] }]));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test("conditions are well-formed data rules", async () => {
  const at = "steps[0].if";
  const iff = (cond) => wf([{ if: cond, then: [{ notify: "x" }] }]);
  await oneError(iff("event.count > 2"), at, "BAD_CONDITION", /must be an object/u);
  await oneError(iff({ field: "event.count" }), at, "BAD_CONDITION", /needs one operator/u);
  await oneError(iff({ field: "event.count", gt: 1, lt: 5 }), at, "BAD_CONDITION", /one operator; found gt, lt/u);
  await oneError(iff({ field: "event.count", gt: "many" }), at, "BAD_CONDITION", /compares numbers/u);
  await oneError(iff({ field: "event.file.name", matches: "([" }), at, "BAD_CONDITION", /not a valid regular expression/u);
  await oneError(iff({ field: "{{event.count}}", equals: 1 }), at, "BAD_CONDITION", /plain path, not a template/u);
  await oneError(iff({ all: [] }), at, "BAD_CONDITION", /non-empty list/u);
  await oneError(iff({ field: "event.count", equals: 1, also: 2 }), at, "BAD_CONDITION", /Unknown key in a rule: also/u);
  await oneError(iff({ field: "event.count", in: "a" }), at, "BAD_CONDITION", /needs a list/u);
  await oneError(iff({ field: "event.nope", equals: 1 }), at, "UNKNOWN_FIELD");
  await oneError(wf([{ if: { field: "event.count", equals: 1 } }]), "steps[0].then", "BRANCH_REQUIRED");
  const ok = await check(iff({ any: [{ field: "event.file.name", matches: "^inv", ignoreCase: true }, { not: { field: "event.count", lte: 2 } }] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test("loops and waits are bounded", async () => {
  await oneError(wf([{ each: "{{event.files}}", steps: [{ notify: "{{item}}" }] }]), "steps[0].max", "UNBOUNDED_LOOP", /1 to 100 items/u);
  await oneError(wf([{ each: "{{event.files}}", max: 101, steps: [{ notify: "x" }] }]), "steps[0].max", "UNBOUNDED_LOOP");
  await oneError(wf([{ each: "{{event.file.name}}", max: 3, steps: [{ notify: "x" }] }]), "steps[0].each", "EACH_NOT_LIST", /is string in the sample/u);
  await oneError(wf([{ each: "files", max: 3, steps: [{ notify: "x" }] }]), "steps[0].each", "EACH_LIST");
  await oneError(wf([{ repeat: { until: { field: "event.count", gt: 1 } }, steps: [{ notify: "x" }] }]), "steps[0].repeat.max", "UNBOUNDED_LOOP");
  await oneError(wf([{ repeat: { until: { field: "event.count", gt: 1 }, max: 3, forever: true }, steps: [{ notify: "x" }] }]), "steps[0].repeat.forever", "UNKNOWN_KEY");
  await oneError(wf([{ wait: { event: "mail" } }]), "steps[0].wait", "WAIT_SHAPE", /watch, not a step/u);
  await oneError(wf([{ wait: { ms: LIMITS.maxWaitMs.cap + 1 } }]), "steps[0].wait.ms", "WAIT_UNBOUNDED");
  await oneError(wf([{ wait: { ms: 40 * 60_000 } }]), "steps[0].wait.ms", "WAIT_PAST_RUN_LIMIT");
  await oneError(wf([{ wait: { until: "next tuesday" } }]), "steps[0].wait.until", "WAIT_UNTIL");
  const raised = await check(wf([{ wait: { ms: 40 * 60_000 } }], { limits: { maxRunMs: 3_600_000 } }));
  assert.equal(raised.ok, true, "a larger run limit allows the wait");
});

test("no unreachable steps", async () => {
  await oneError(wf([{ stop: "done" }, { notify: "never" }]), "steps[1]", "UNREACHABLE", /the stop at steps\[0\]/u);
  await oneError(wf([{ id: "gate", if: { field: "event.count", gt: 1 }, then: [{ stop: "a" }], else: [{ stop: "b" }] }, { notify: "never" }]), "steps[1]", "UNREACHABLE", /step "gate"/u);
  await oneError(wf([{ if: { field: "event.count", gt: 1 }, then: [{ stop: "a" }, { notify: "never" }] }]), "steps[0].then[1]", "UNREACHABLE");
  const fine = await check(wf([{ if: { field: "event.count", gt: 1 }, then: [{ stop: "a" }] }, { notify: "sometimes" }]));
  assert.equal(fine.ok, true, "an if with one stopping branch can fall through");
});

test("other step rules", async () => {
  await oneError(wf([{ agent: "Classify it" }]), "steps[0]", "AGENT_ID");
  await oneError(wf([{ id: "k", agent: "Classify it", answers: ["only"] }]), "steps[0].answers", "AGENT_ANSWERS");
  await oneError(wf([{ id: "q", ask: "OK?", options: ["yes"] }]), "steps[0].options", "ASK_OPTIONS");
  await oneError(wf([{ set: { "Total Count": 1 } }]), "steps[0].set.Total Count", "BAD_NAME");
  await oneError(wf([{ stop: "x", status: "cancelled" }]), "steps[0].status", "STOP_STATUS");
  await oneError(wf([{ switch: "{{event.file.name}}", cases: {} }]), "steps[0].cases", "CASES_REQUIRED");
  await oneError(wf([{ notify: "" }]), "steps[0].notify", "NOTIFY_TEXT");
  let deep = [{ notify: "x" }];
  for (let i = 0; i < 9; i += 1) deep = [{ if: { field: "event.count", gt: 0 }, then: deep }];
  const nested = await check(wf(deep));
  assert.ok(nested.errors.some((e) => e.code === "TOO_DEEP"), JSON.stringify(nested.errors));
  const warn = await check(wf([{ ask: "OK?" }]));
  assert.equal(warn.ok, true);
  assert.equal(warn.warnings[0].code, "UNREAD_ANSWER");
});

test("every error says where, what rule and what fits", async () => {
  const result = await check(wf([{ do: "files move", args: { paths: "/a" } }, { notify: "{{steps.x.result}}" }, { wait: {} }]));
  assert.equal(result.errors.length, 3);
  for (const error of result.errors) {
    assert.ok(error.at && error.code && error.message && error.expected, JSON.stringify(error));
  }
});

test("the small JSON-schema check used for app commands and settings", () => {
  const schema = { type: "object", properties: { filter: { type: "string", enum: ["all", "starred"] }, n: { type: "integer" } }, required: ["filter"], additionalProperties: false };
  assert.deepEqual(jsonCheck(schema, { filter: "all" }), []);
  assert.deepEqual(jsonCheck(schema, {}), ["filter: Required"]);
  assert.deepEqual(jsonCheck(schema, { filter: "x" }), ['filter: expected one of "all", "starred"']);
  assert.deepEqual(jsonCheck(schema, { filter: "all", n: 1.5 }), ["n: expected integer, received number"]);
  assert.match(jsonCheck(schema, { filter: "all", extra: 1 })[0], /extra: not an input/u);
  assert.deepEqual(jsonCheck(schema, { filter: "{{steps.a.result}}" }, { dynamicKeys: new Set(["filter"]) }), []);
});

test("a step that may replace what is there is put before the person as destructive", async () => {
  const risk = async (command, args) => (await check(wf([{ do: command, args }]))).approvals.map((a) => a.risk);
  assert.deepEqual(await risk("rpc:FileManagerRpc.renameOrMove", { sourcePath: "/a", targetPath: "/b" }), ["local-write"]);
  assert.deepEqual(await risk("rpc:FileManagerRpc.renameOrMove", { sourcePath: "/a", targetPath: "/b", onConflict: "replace" }), ["destructive"]);
  assert.deepEqual(await risk("rpc:FileManagerRpc.renameOrMove", { sourcePath: "/a", targetPath: "/b", onConflict: "{{event.file.name}}" }), ["destructive"], "only known when it runs");
  assert.deepEqual(await risk("rpc:CaptureRpc.trimRecording", { path: "/v.mp4", startSeconds: 0, endSeconds: 1, replace: true }), ["destructive"]);
  assert.deepEqual(await risk("rpc:FileManagerRpc.writeFile", { filePath: "/a", content: "x" }), ["destructive"], "the file may be there by then");
  // A pack command, by the call it builds from its inputs; also when that call can't be built yet.
  const create = await commandInfoFrom({ commands })("workflow create");
  const workflow = { name: "Other", steps: [{ notify: "hi" }] };
  assert.equal(await create.riskFor({ workflow }), "local-write");
  assert.equal(await create.riskFor({ workflow, replace: true }), "destructive");
  const thrown = commandInfoFrom({ commands: { ...commands, catalogue, parse: (text) => ({ path: text, rest: [], flags: {} }), usage: () => "",
    commands: new Map([["x move", { risk: "local-write", rpcs: ["FileManagerRpc.renameOrMove"], to() { throw new Error("not a boolean"); } }],
      ["x moves", { risk: "local-write", to: () => ({ ops: [{ rpc: "FileManagerRpc.renameOrMove", params: { onConflict: "replace" } }] }) }]]) } });
  const move = await thrown("x move");
  assert.equal(await move.riskFor({ replace: "{{event.count}}" }), "destructive");
  assert.equal(await move.riskFor({ replace: "yes" }), "local-write");
  assert.equal(await (await thrown("x moves")).riskFor({}), "destructive", "one of several calls");
  const both = await check(wf([{ do: "rpc:FileManagerRpc.renameOrMove", args: { sourcePath: "/a", targetPath: "/b" } }, { do: "rpc:FileManagerRpc.renameOrMove", args: { sourcePath: "/a", targetPath: "/b", onConflict: "replace" } }]));
  assert.deepEqual(both.approvals.map((a) => [a.risk, a.steps.length]), [["destructive", 2]]);
});
