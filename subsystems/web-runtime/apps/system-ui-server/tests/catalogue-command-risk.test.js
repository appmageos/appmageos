// A command that ends in one of the engine's tools has the class of what it does with it. A tool nobody
// had classed was taken for "destructive": listing the triggers was marked like deleting something, and an
// automation that only read asked the person for an approval.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalogue, enforce } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { validateWorkflow } from "../src/server/ai/workflows/WorkflowValidator.js";
import { commandInfoFrom } from "../src/server/ai/workflows/WorkflowCommands.js";

const generated = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../.."), "project/agent-contracts/generated");
const ORDER = ["read", "local-write", "outward", "destructive", "privileged"];
const made = (...commands) => buildCatalogue({ commands: commands.map((command) => ({ description: "A command for this test", evidence: "event", ...command })) });
const riskOf = (command) => made({ path: "a b", ...command }).entries[0].risk;

test("the action a command names decides, not the worst one its tool has", () => {
  assert.equal(riskOf({ risk: "read", to: () => ({ tool: "manage_triggers", args: { action: "list" } }) }), "read");
  assert.equal(riskOf({ risk: "local-write", to: (a) => ({ tool: "manage_triggers", args: { action: "cancel", triggerId: a.id } }) }), "local-write");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "phone_call", args: { action: "plan-status", planId: a.id } }) }), "read");
});

test("a command is never milder than what it runs, whatever it says of itself", () => {
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "manage_triggers", args: { action: "create", ...a } }) }), "destructive", "a monitor starts a program");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "phone_call", args: { action: "dial", target: a.to } }) }), "outward");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "manage_triggers", args: { action: a.action } }) }), "destructive", "an action only known when it runs is the worst one");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "manage_triggers", args: a }) }), "destructive");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "manage_triggers", args: { action: "list", filter: [a.x], ...a } }) }), "destructive", "what follows may replace the action");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ tool: "manage_triggers", args: { action: "list", filter: { ...a } } }) }), "read", "a spread inside another object doesn't");
  assert.equal(riskOf({ risk: "read", to: (a) => ({ ops: [{ tool: "manage_triggers", args: { action: "list" } }, { tool: "run_shell_command", args: a }] }) }), "destructive");
  assert.equal(riskOf({ effect: "outward", to: () => ({ tool: "phone_call", args: { action: "hangup" } }) }), "outward", "its effect counts where it states no risk");
});

test("a tool or an action nobody classed is refused, and until then shown as the worst", () => {
  for (const [to, named] of [[() => ({ tool: "new_tool", args: {} }), /a b: runs new_tool, whose class/u],
    [() => ({ tool: "manage_triggers", args: { action: "pause" } }), /runs manage_triggers \(pause\), whose class/u]]) {
    const catalogue = made({ path: "a b", risk: "read", to });
    assert.equal(catalogue.entries[0].risk, "destructive");
    assert.throws(() => enforce(catalogue, ["*"]), named);
  }
});

test("no command in the catalogue is milder than it says, and every stricter one is known", async () => {
  const entries = new Map(JSON.parse(await readFile(path.join(generated, "catalogue.json"), "utf8")).entries.map((entry) => [entry.id, entry]));
  const stricter = [];
  for (const command of createCommandRegistry().commands.values()) {
    const entry = entries.get(`cmd:${command.path}`);
    if (!entry || !command.risk) continue;
    assert.ok(ORDER.indexOf(entry.risk) >= ORDER.indexOf(command.risk), `${command.path}: ${command.risk} in its spec, ${entry.risk} in the catalogue`);
    if (entry.risk !== command.risk) stricter.push(`${command.path}: ${entry.risk}`);
  }
  // Each runs something that is more than its spec says. A new line here needs the reason, not a milder class.
  assert.deepEqual(stricter.sort(), [
    "agent permissions request: destructive", // the yes covers the steps it names, whatever they do
    "agent permissions sandbox: outward", // may open a host
    "agent subagents followup: outward", "agent subagents interrupt: outward", "agent subagents message: outward", // said to the other person when that agent is on the phone
    "agent triggers create: destructive", // a monitor starts a program
    "app install: privileged", "app remove: privileged", "app update: privileged", // the methods run as root
    "files move: destructive", // may trash what is there
    "secrets fill: outward", "secrets show: local-write", // into a page; onto the screen
    "shell kill: destructive", // what the job had not saved is lost
    "ui act: destructive", // any control; the class of the one it runs decides when it runs
  ].sort());
});

test("an automation that only reads needs no approval", async () => {
  const commandInfo = commandInfoFrom({ commands: createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [generated] }) }) });
  const approvals = async (step) => {
    const result = await validateWorkflow({ name: "Test", steps: [step] }, { commandInfo });
    assert.deepEqual(result.errors, []);
    return result.approvals.map(({ command, risk }) => `${command}: ${risk}`);
  };
  assert.deepEqual(await approvals({ do: "agent triggers list" }), []);
  assert.deepEqual(await approvals({ do: "create context", args: { phase: "design" } }), []);
  assert.deepEqual(await approvals({ do: "agent triggers cancel", args: { triggerId: "t7" } }), ["agent triggers cancel: local-write"]);
});
