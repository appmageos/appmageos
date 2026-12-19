// One up-front approval for the changes a task makes to a thing it creates (ResourceScopes,
// A launch video asked 16 times). A write to the granted document passes
// without a card once this task created it; another document asks; nothing survives the task.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../src/server/ai/commands/cli/index.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { PlanApprovals } from "../src/server/ai/permissions/PlanApprovals.js";
import { resourceOf, normalizeResources } from "../src/server/ai/permissions/ResourceScopes.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const rpc = (method, params) => ["os_rpc_call", { method, params }];
const OK = { ok: true, result: { ok: true, data: {} } };

test("studio declares its document: the methods that change it, never a delete", () => {
  assert.deepEqual(resourceOf(...rpc("StudioRpc.projectCreate", { id: "v1", title: "V" })), { kind: "studio.document", id: "v1", creates: true });
  assert.deepEqual(resourceOf(...rpc("StudioRpc.assetsImport", { project: "v1", file: "/x" })), { kind: "studio.document", id: "v1", creates: false });
  assert.equal(resourceOf(...rpc("StudioRpc.libraryList", {})), null, "a read is not a change");
  assert.equal(resourceOf("run_shell_command", { command: "rm -rf ~/Videos/Studio/v1.amstudio" }), null);
  assert.equal(resourceOf(...rpc("FilesRpc.delete", { project: "v1" })), null, "another app's method is never covered");
  assert.deepEqual(normalizeResources([{ kind: "studio.document", id: "v1" }, { kind: "nope", id: "x" }, { kind: "studio.document", id: "v1" }]), [{ kind: "studio.document", id: "v1" }]);
});

test("a granted document: creating it and then changing it pass; another document, or one that already existed, asks", () => {
  const store = new PlanApprovals();
  store.grantResources("t", [{ kind: "studio.document", id: "v1" }], { byUser: true });
  assert.ok(store.covers("t", ...rpc("StudioRpc.projectCreate", { id: "v1", title: "V" })), "creating it");
  assert.equal(store.covers("t", ...rpc("StudioRpc.assetsImport", { project: "v1" })), null, "not before this task created it");
  store.noteResult("t", ...rpc("StudioRpc.projectCreate", { id: "v1" }), { ok: true, result: { ok: false, error: { code: "EXISTS" } } });
  assert.equal(store.covers("t", ...rpc("StudioRpc.projectPatch", { project: "v1" })), null, "a create that failed (it existed) owns nothing");
  store.noteResult("t", ...rpc("StudioRpc.projectCreate", { id: "v1" }), OK);
  for (const m of ["StudioRpc.assetsImport", "StudioRpc.generateNarration", "StudioRpc.projectPatch", "StudioRpc.soundMusic", "StudioRpc.renderStart"]) {
    assert.ok(store.covers("t", ...rpc(m, { project: "v1" })), m);
  }
  assert.equal(store.covers("t", ...rpc("StudioRpc.projectPatch", { project: "other" })), null, "another document asks");
  assert.equal(store.covers("t", ...rpc("StudioRpc.projectPatch", { project: "v1" }), { gate: true }), null, "never a gate");
  assert.match(store.list("t").map((e) => e.action).join(" "), /Changes to the video 'v1' this task creates/u);
});

test("the grant ends with the task, and a new session starts without it", () => {
  const store = new PlanApprovals();
  store.grantResources("t", [{ kind: "studio.document", id: "v1" }], { byUser: true });
  store.noteResult("t", ...rpc("StudioRpc.projectCreate", { id: "v1" }), OK);
  assert.ok(store.covers("t", ...rpc("StudioRpc.projectPatch", { project: "v1" })));
  store.endTask("t");
  assert.equal(store.covers("t", ...rpc("StudioRpc.projectPatch", { project: "v1" })), null, "ended with the task");
  assert.equal(new PlanApprovals().covers("t", ...rpc("StudioRpc.projectPatch", { project: "v1" })), null, "a new session has nothing");
});

test("one card for the video; afterwards its writes run without a card and another document's asks", async () => {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-resource-")));
  const call = (name, args, id) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });
  const responses = [
    call("request_permissions", { reason: "Make the launch video", resources: [{ kind: "studio.document", id: "v1" }] }, "c1"),
    call("os_rpc_call", { method: "StudioRpc.projectCreate", params: { id: "v1", title: "V" } }, "c2"),
    call("os_rpc_call", { method: "StudioRpc.assetsImport", params: { project: "v1", file: "/tmp/a.png" } }, "c3"),
    call("os_rpc_call", { method: "StudioRpc.projectPatch", params: { project: "other", ops: [] } }, "c4"),
    { message: { role: "assistant", content: "Done." } },
  ];
  let n = 0;
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => responses[Math.min(n++, responses.length - 1)] }, log);
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: [] }) };
  loop._operationRisk = async (tool) => ({ risk: tool === "os_rpc_call" ? "local-write" : "read" });
  const execute = loop.toolRegistry.execute.bind(loop.toolRegistry);
  loop.toolRegistry.execute = async (tool, args, scope) => (tool === "os_rpc_call" ? OK : execute(tool, args, scope));
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: h }, "make the launch video");
  assert.equal(first.type, "pendingApproval");
  assert.match(first.approval.formattedInput, /Changes to the video 'v1' this task creates/u);
  const second = await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(second.type, "pendingApproval", "the other document asks");
  assert.equal(second.approval.args.params.project, "other");
  const ran = second.toolActivity ?? [];
  const done = ran.length ? ran : (await loop.resumeApproval(second.approval.id, false, null, {})).message.toolActivity;
  const byMethod = Object.fromEntries(done.filter((e) => e.toolName === "os_rpc_call").map((e) => [e.args.method, e]));
  assert.equal(byMethod["StudioRpc.projectCreate"].permission.source, "pre-approved");
  assert.equal(byMethod["StudioRpc.assetsImport"].permission.source, "pre-approved");
});
