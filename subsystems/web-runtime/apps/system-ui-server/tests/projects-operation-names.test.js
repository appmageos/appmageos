// 2026-12-10 test VM: a planning turn called "projects read" with operation 'list', then 'operations', and got only
// "Unknown Projects read operation 'list'." -- no way to know the right name, so the turn gave up on Projects.
// The command's description lists every operation, and an unknown one is answered with the valid names
// (closest first), so one retry lands.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { PROJECTS_CLI } from "../src/server/ai/commands/cli/projects.js";

const projectsPack = PROJECTS_CLI;

const service = { capabilities: () => ({}), context: async () => ({}), listWorkspaces: async () => [], pageTasks: async () => ({ items: [] }) };
const registry = () => new AgentToolRegistry({ getService: async () => service }, { info() {}, warn() {}, error() {}, debug() {} });

test("an unknown Projects read operation is answered with the valid ones, closest first", async () => {
  const r = registry();
  r._resolveProjectsId = async () => "p1";
  const listed = await r._projectsRead({ operation: "list" });
  assert.equal(listed.ok, false);
  assert.match(listed.error, /Unknown Projects read operation 'list'/u);
  assert.match(listed.error, /closest: task_list, /u);
  for (const op of ["context", "task_list", "document_read", "doctor"]) assert.ok(listed.error.includes(op), op);
  const ops = await r._projectsRead({ operation: "operations" });
  assert.match(ops.error, /closest: capabilities/u);
  assert.equal((await r._projectsRead({ operation: "task_list" })).ok, true);
});

test("an unknown Projects write operation names the valid ones too", async () => {
  const r = registry();
  r._resolveProjectsId = async () => "p1";
  const bad = await r._projectsWrite({ operation: "create_task" }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.error, /closest: task_create/u);
  assert.ok(bad.error.includes("comment_add"));
});

test("the projects read and write commands take only the named operations, and say which", () => {
  const read = projectsPack.commands.read.args;
  for (const op of ["context", "workspaces", "task_list", "task_search", "document_list", "milestone_list", "workflow_read", "activity", "doctor"]) assert.equal(read.safeParse({ operation: op }).success, true, op);
  const guessed = read.safeParse({ operation: "list" });
  assert.equal(guessed.success, false);
  assert.match(JSON.stringify(guessed.error.issues), /task_list/u, "the refusal names the valid operations");
  const write = projectsPack.commands.write.args;
  for (const op of ["workspace_create", "task_create", "task_move", "document_update", "attachment_remove"]) assert.equal(write.safeParse({ operation: op }).success, true, op);
  assert.equal(write.safeParse({ operation: "create_task" }).success, false);
  assert.ok(projectsPack.commands.read.description.length <= 100);
});
