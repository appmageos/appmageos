import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import AutomationCatalogService from "../src/server/automation/AutomationCatalogService.js";
import AutomationExecutionService from "../src/server/automation/AutomationExecutionService.js";
import AutomationActionRegistry from "../src/server/automation/AutomationActionRegistry.js";
import { canonicalJson, digestOf } from "../src/server/automation/AutomationCatalogService.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const systemRoot = path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/automation");

async function fixture(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-execution-test-"));
  const windows = options.windows || [{ id: 7, title: "Private title", appId: "org.appmage.Terminal" }];
  let catalog;
  const appServer = {
    async getService(name) {
      if (name === "AutomationCatalogService") return catalog;
      if (name === "DesktopWindowService") return { listWindows: async () => windows };
      if (name === "AssetEngineService") return { validate: async assetId => options.assetValidation?.(assetId) || { ok: true, reason: null } };
      throw new Error(`Unexpected service: ${name}`);
    }
  };
  catalog = new AutomationCatalogService(appServer, {
    systemRoot,
    userRoot: path.join(root, "missing-user"),
    projectRootResolver: async () => null,
    uid: 1000
  });
  const execution = new AutomationExecutionService(appServer, { historyRoot: path.join(root, "history"), uid: 1000, ...(options.execution || {}) });
  const subject = await catalog.describe("system:org.appmage.window.list");
  const plan = await catalog.plan("system:org.appmage.window.list", {}, {
    ...execution.planningEnvironment(subject),
    nowMs: Date.now()
  });
  return { catalog, execution, plan, windows };
}

test("executor revalidates an exact plan, verifies output, redacts evidence, and persists history", async () => {
  const { execution, plan } = await fixture();
  const policy = await execution.inspectPlanPolicy(plan);
  assert.deepEqual({ effect: policy.effect, adapter: policy.adapter, actionId: policy.actionId, planDigest: policy.planDigest },
    { effect: "read", adapter: "service", actionId: "org.appmage.window.list", planDigest: plan.digest });
  assert.deepEqual(await execution.history(), [], "read-only inspection must not execute or persist a record");
  const result = await execution.run(plan);
  assert.equal(result.status, "succeeded");
  assert.equal(result.steps[0].verification[0].passed, true);
  assert.equal(result.sanitizedOutputs.result[0].title, "[REDACTED]");
  assert.equal(result.sanitizedOutputs.result[0].appId, "org.appmage.Terminal");
  assert.deepEqual(await execution.show(result.id), result);
  assert.equal((await execution.history()).length, 1);
});

test("asset integrity action succeeds only when the existing content hash validates", async () => {
  const validated = [];
  const { catalog, execution } = await fixture({ assetValidation: async assetId => {
    validated.push(assetId);
    return assetId === "seed:valid" ? { ok: true, reason: null } : { ok: false, reason: "hash_mismatch" };
  } });
  const subject = await catalog.describe("system:org.appmage.asset.validate");
  const planFor = assetId => catalog.plan(subject.id, { assetId }, { ...execution.planningEnvironment(subject), nowMs: Date.now() });
  const succeeded = await execution.run(await planFor("seed:valid"));
  assert.equal(succeeded.status, "succeeded");
  assert.deepEqual(succeeded.sanitizedOutputs.result, { assetId: "seed:valid", ok: true, reason: null });
  const failed = await execution.run(await planFor("seed:corrupt"));
  assert.equal(failed.status, "failed");
  assert.equal(failed.steps[0].errorCode, "ASSET_VALIDATION_FAILED");
  assert.deepEqual(validated, ["seed:valid", "seed:corrupt"]);
});

test("executor fails closed before dispatch for tampered, foreign-UID, and stale-capability plans", async () => {
  const { execution, plan } = await fixture();
  await assert.rejects(execution.inspectPlanPolicy({ ...plan, effects: ["local-write"] }), error => error.code === "PLAN_DIGEST_MISMATCH");
  await assert.rejects(execution.run({ ...plan, maximumCalls: 2 }), error => error.code === "PLAN_DIGEST_MISMATCH");

  const { id: _id, digest: _digest, ...originalCore } = plan;
  const foreignCore = { ...originalCore, executionContext: { uid: 2000 } };
  const foreignDigest = digestOf(canonicalJson(foreignCore));
  const foreignPlan = { ...foreignCore, id: `plan.${foreignDigest.slice(7, 23)}`, digest: foreignDigest };
  await assert.rejects(execution.run(foreignPlan), error => error.code === "PLAN_UID_MISMATCH");

  execution.registry = new AutomationActionRegistry();
  await assert.rejects(execution.run(plan), error => error.code === "PLAN_CAPABILITIES_STALE");
  assert.deepEqual(await execution.history(), []);
});

test("cooperative cancellation produces a durable cancelled record", async () => {
  let release;
  const delayed = new Promise((resolve, reject) => { release = { resolve, reject }; });
  const handlers = new Map([["system:org.appmage.window.list@1.0.0", {
    adapter: "service",
    target: "DesktopWindowService.listWindows",
    capabilities: ["desktop.windows.read"],
    run: async ({ signal }) => {
      if (signal.aborted) throw signal.reason;
      signal.addEventListener("abort", () => release.reject(signal.reason), { once: true });
      return delayed;
    }
  }]]);
  const { execution, plan } = await fixture({ execution: { handlers } });
  const pending = execution.run(plan);
  const cancellableDeadline = Date.now() + 2000;
  while (execution.active.size === 0 && Date.now() < cancellableDeadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(execution.active.size, 1, "execution did not become cancellable");
  const [executionId] = execution.active.keys();
  assert.deepEqual(execution.cancel(executionId), { accepted: true, executionId });
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.equal((await execution.show(executionId)).status, "cancelled");
});

test("execution doctor proves exact catalog and handler consistency", async () => {
  const { execution } = await fixture();
  assert.deepEqual(await execution.doctor(), { ok: true, generation: 5, registered: 5, findings: [] });
  execution.registry = new AutomationActionRegistry();
  const missing = await execution.doctor();
  assert.equal(missing.ok, false);
  assert.equal(missing.findings[0].code, "ACTION_HANDLER_MISSING");
});
