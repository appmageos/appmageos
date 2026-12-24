import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { AgentToolRegistry, NO_APPROVAL_TOOLS, TOOL_DEFINITIONS } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

function registryWith(catalog, executor) {
  return new AgentToolRegistry({
    getService: async name => {
      if (name === "AutomationCatalogService") return catalog;
      if (name === "AutomationExecutionService") return executor;
      throw new Error(`Unexpected service ${name}`);
    }
  }, log);
}

test("Assistant exposes one generic Actions tool with effect-aware approval", () => {
  const definition = TOOL_DEFINITIONS.find(tool => tool.function.name === "actions");
  assert.ok(definition);
  assert.deepEqual(definition.function.parameters.required, ["operation"]);
  assert.equal(NO_APPROVAL_TOOLS.has("actions"), true);
  assert.match(definition.function.description, /semantic-UI local writes require a fresh human approval/u);
  assert.match(definition.function.description, /Other writes and permissioned plans fail closed/u);
});

test("Assistant exposes bounded creator context without approval", async () => {
  const definition = TOOL_DEFINITIONS.find(tool => tool.function.name === "creator_context");
  assert.ok(definition);
  assert.equal(NO_APPROVAL_TOOLS.has("creator_context"), true);
  const registry = new AgentToolRegistry({
    getService: async name => {
      assert.equal(name, "CreatorService");
      return { context: async input => ({ projectId: "racing", ...input, digest: "sha256:context" }) };
    }
  }, log);
  const result = await registry.execute("creator_context", { phase: "build", artifactKind: "browser-game" }, {});
  assert.equal(result.ok, true);
  assert.equal(result.data.projectId, "racing");
  assert.equal(result.data.phase, "build");
});

test("Actions planning binds server-observed handler capabilities and fingerprint", async () => {
  const calls = [];
  const subject = { namespace: "system", id: "org.appmage.window.list" };
  const registry = registryWith({
    describe: async reference => { calls.push(["describe", reference]); return subject; },
    plan: async (reference, parameters, environment) => { calls.push(["plan", reference, parameters, environment]); return { id: "plan.1" }; }
  }, {
    planningEnvironment: value => {
      assert.equal(value, subject);
      return { capabilities: ["desktop.windows.read"], targetFingerprint: "sha256:handler" };
    }
  });

  const result = await registry.execute("actions", {
    operation: "plan",
    reference: "system:org.appmage.window.list",
    parameters: {},
    environment: { surface: { name: "desktop" }, capabilities: ["caller.must.not.control"] }
  }, {});

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    ["describe", "system:org.appmage.window.list"],
    ["plan", "system:org.appmage.window.list", {}, {
      surface: { name: "desktop" },
      capabilities: ["desktop.windows.read"],
      targetFingerprint: "sha256:handler"
    }]
  ]);
});

test("Actions executes only through the shared executor and preserves typed failures", async () => {
  const plan = { id: "plan.1" };
  const registry = registryWith({}, {
    inspectPlanPolicy: async () => {
      throw Object.assign(new Error("Unsupported write action"), { code: "AUTHORIZATION_REQUIRED", details: { effect: "local-write" } });
    },
    run: async received => {
      assert.fail(`Unsupported plan reached executor: ${received.id}`);
    }
  });
  const result = await registry.execute("actions", { operation: "run", plan }, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, "AUTHORIZATION_REQUIRED");
  assert.deepEqual(result.details, { effect: "local-write" });
});

test("mutating Action cannot run from a forged/unapproved plan preview and approval is single-use", async () => {
  const plan = { digest: "sha256:plan", parameters: { enabled: true }, executionContext: { surface: { appId: "org.appmage.Settings", generation: 2 } } };
  let writes = 0;
  const executor = {
    inspectPlanPolicy: async received => ({ plan: received, effect: "local-write", adapter: "semantic-ui",
      actionId: "org.appmage.settings.wifi.set", planDigest: received.digest }),
    run: async () => { writes += 1; return { status: "succeeded" }; }
  };
  const registry = registryWith({}, executor);
  const request = { operation: "run", plan };
  assert.equal((await registry.execute("actions", { ...request, actionApproval: { effect: "read", planDigest: plan.digest } }, {})).code, "INVALID_CALL", "a preview is made by the server, never given");
  assert.equal((await registry.execute("actions", request, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  const prepared = await registry.prepareActionRunApproval(request);
  assert.equal(prepared.actionApproval.effect, "local-write");
  assert.match(registry.describeAction("actions", prepared), /local-write Action.*sha256:plan/u);
  assert.match(registry.formatInput("actions", prepared), /Parameters: \{"enabled":true\}/u);
  assert.equal(JSON.stringify(registry.auditArgs("actions", prepared)).includes("enabled"), false);
  assert.equal((await registry.execute("actions", prepared, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  assert.equal(registry.authorizePreparedActionRun(prepared), true);
  assert.equal((await registry.execute("actions", prepared, {})).data.status, "succeeded");
  assert.equal(writes, 1);
  assert.equal((await registry.execute("actions", prepared, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  assert.equal(writes, 1);
});

test("failed Action execution is not wrapped as semantic success", async () => {
  const plan = { digest: "sha256:read", parameters: {}, executionContext: {} };
  const registry = registryWith({}, {
    inspectPlanPolicy: async received => ({ plan: received, effect: "read", adapter: "service",
      actionId: "org.appmage.window.list", planDigest: received.digest }),
    run: async () => ({ status: "failed", steps: [{ errorCode: "VERIFICATION_FAILED" }] })
  });
  const prepared = await registry.prepareActionRunApproval({ operation: "run", plan });
  const result = await registry.execute("actions", prepared, {});
  assert.deepEqual({ ok: result.ok, code: result.code, status: result.data.status },
    { ok: false, code: "VERIFICATION_FAILED", status: "failed" });
});

test("Assistant Action local-write approval pauses even under auto policy and cannot persist", async () => {
  const plan = { digest: "sha256:plan", parameters: { enabled: true }, executionContext: { surface: { appId: "org.appmage.Settings", generation: 2 } } };
  let writes = 0;
  const executor = {
    inspectPlanPolicy: async received => ({ plan: received, effect: "local-write", adapter: "semantic-ui",
      actionId: "org.appmage.settings.wifi.set", planDigest: received.digest }),
    run: async () => { writes += 1; return { status: "succeeded" }; }
  };
  const appServer = { getService: async name => name === "AutomationExecutionService" ? executor : {} };
  let turns = 0;
  const loop = new AgentToolLoop(appServer, { chat: async () => ({ message: ++turns === 1
    ? { role: "assistant", content: null, tool_calls: [{ id: "action-call", type: "function", function: {
      name: "actions", arguments: JSON.stringify({ operation: "run", plan }) } }] }
    : { role: "assistant", content: "Action completed." } }) }, log);
  loop.toolRegistry.discovery.docsTopic = async () => ({ content: "# AppMageOS\nUse observed capabilities." });
  loop.policyByThread.set("action-write-approval", { osCfg: "auto" });
  const pending = await loop.startTurn({ threadId: "action-write-approval", config: { provider: "test", model: "small" },
    history: [], homeDir: os.tmpdir() }, "Set Wi-Fi on");
  assert.equal(pending.type, "pendingApproval");
  assert.match(pending.approval.description, /local-write Action.*sha256:plan/u);
  assert.equal(writes, 0);
  const finished = await loop.resumeApproval(pending.approval.id, true, undefined, { persist: true, pattern: "*" });
  assert.equal(finished.type, "message");
  assert.equal(writes, 1);
  assert.equal(loop.approvalStore.matches("actions", pending.approval.args), null);
});

test("Actions doctor combines catalog and registered-handler findings", async () => {
  const registry = registryWith(
    { doctor: async () => ({ ok: true, findings: [] }) },
    { doctor: async () => ({ ok: true, registered: 1, findings: [] }) }
  );
  const result = await registry.execute("actions", { operation: "doctor" }, {});
  assert.deepEqual(result.data, {
    catalog: { ok: true, findings: [] },
    execution: { ok: true, registered: 1, findings: [] }
  });
});

test("the log names a tool call by its kind and sizes, never by what the person said or got back", async () => {
  const registry = registryWith({}, {});
  const said = registry.auditArgs("os_rpc_call", { method: "MailRpc.send", params: { to: "canary@example.org", body: "canary", copies: 2, parts: ["canary"], deep: { a: { b: "canary" } } }, operation: "canary with spaces" });
  assert.equal(said.method, "MailRpc.send");
  assert.equal(said.params.copies, 2);
  assert.doesNotMatch(JSON.stringify(said), /canary/u);
  assert.equal(registry.auditArgs("run_shell_command", { command: "echo canary" }).command, "text(11)");
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/ai/tools/AgentToolLoop.js", import.meta.url), "utf8");
  for (const [call] of source.matchAll(/this\.log\.\w+\([^;]*?\);/gu)) assert.doesNotMatch(call, /summarizeResult\(|formattedInput|formattedOutput|\.content \|\| ""\)\.slice/u, call.slice(0, 200));
});
