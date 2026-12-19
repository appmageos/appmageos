import test from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry, NO_APPROVAL_TOOLS, TOOL_DEFINITIONS, TOOL_PERMISSION_CATEGORY } from "../src/server/ai/tools/AgentToolRegistry.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

function registryWith(service) {
  return new AgentToolRegistry({
    getService: async name => {
      assert.equal(name, "ProjectWorkspaceService");
      return service;
    }
  }, log);
}

test("Assistant exposes separate in-process Projects read and approved write tools", () => {
  assert.ok(TOOL_DEFINITIONS.some(tool => tool.function.name === "projects_read"));
  assert.ok(TOOL_DEFINITIONS.some(tool => tool.function.name === "projects_write"));
  assert.equal(NO_APPROVAL_TOOLS.has("projects_read"), true);
  assert.equal(NO_APPROVAL_TOOLS.has("projects_write"), false);
  assert.equal(TOOL_PERMISSION_CATEGORY.projects_write, "osCfg");
});

test("Projects read resolves the active workspace and calls the service directly", async () => {
  const calls = [];
  const registry = registryWith({
    listWorkspaces: async () => ({ activeProject: "active", projects: [] }),
    readTask: async (projectId, taskId) => { calls.push({ projectId, taskId }); return { metadata: { id: taskId } }; }
  });
  const result = await registry.execute("projects_read", { operation: "task_read", taskId: "TASK-1" }, {});
  assert.equal(result.ok, true);
  assert.equal(result.projectId, "active");
  assert.deepEqual(calls, [{ projectId: "active", taskId: "TASK-1" }]);
});

test("Projects write stamps the Assistant actor and preserves mutation guards", async () => {
  let received;
  const registry = registryWith({
    listWorkspaces: async () => ({ activeProject: "active", projects: [] }),
    claimTask: async (...args) => { received = args; return { metadata: { assignees: [args[2]] } }; }
  });
  const result = await registry.execute("projects_write", {
    operation: "task_claim",
    taskId: "TASK-1",
    options: { ifMatch: "sha256:revision", idempotencyKey: "assistant-request-001" }
  }, { threadId: "thread-7" });
  assert.equal(result.ok, true);
  assert.equal(received[0], "active");
  assert.equal(received[1], "TASK-1");
  assert.equal(received[2], "assistant:thread-7");
  assert.deepEqual(received[3], {
    actor: "assistant:thread-7",
    ifMatch: "sha256:revision",
    idempotencyKey: "assistant-request-001"
  });
});

test("Projects tools preserve typed service errors for model recovery", async () => {
  const registry = registryWith({
    listWorkspaces: async () => ({ activeProject: "active", projects: [] }),
    updateTask: async () => { throw Object.assign(new Error("Task changed"), { code: "REVISION_CONFLICT", details: { currentRevision: "sha256:new" } }); }
  });
  const result = await registry.execute("projects_write", { operation: "task_update", taskId: "TASK-1", patch: {} }, { threadId: "thread-7" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "REVISION_CONFLICT");
  assert.deepEqual(result.details, { currentRevision: "sha256:new" });
});
