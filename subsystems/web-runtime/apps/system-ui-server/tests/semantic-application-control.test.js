import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import AutomationCatalogService from "../src/server/automation/AutomationCatalogService.js";
import AutomationExecutionService from "../src/server/automation/AutomationExecutionService.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const systemRoot = path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/automation");

async function harness(verification = { supported: true, passed: true, evidence: { source: "authoritative" } }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-semantic-control-"));
  const calls = [];
  let catalog;
  const ui = {
    async executeSemantic(target, operation) {
      calls.push({ target, operation });
      return { ok: true, generation: target.generation, results: [{ ok: true, value: { verification, after: { currentView: target.currentView || null, currentTabId: "tab-2" } } }] };
    }
  };
  const appServer = { async getService(name) {
    if (name === "AutomationCatalogService") return catalog;
    if (name === "UiControllerService") return ui;
    if (name === "DesktopWindowService") return { listWindows: async () => [] };
    throw new Error(`Unexpected service: ${name}`);
  } };
  catalog = new AutomationCatalogService(appServer, { systemRoot, userRoot: path.join(root, "missing"), uid: 1000 });
  const execution = new AutomationExecutionService(appServer, { historyRoot: path.join(root, "history"), uid: 1000 });
  return { catalog, execution, calls };
}

const cases = [
  { reference: "system:org.appmage.settings.wifi.set", parameters: { enabled: true }, appId: "org.appmage.Settings", view: "wifi", operation: { kind: "control", id: "wifi.enabled", operation: "set", value: true } },
  { reference: "system:org.appmage.terminal.new-tab", parameters: {}, appId: "org.appmage.Terminal", operation: { kind: "command", id: "terminal.new-tab", operation: "activate" } },
  { reference: "system:org.appmage.text-editor.save", parameters: { filePath: "/home/user/Documents/report.md" }, appId: "org.appmage.TextEditor", operation: { kind: "command", id: "document.save", operation: "activate", value: "/home/user/Documents/report.md" } },
];

test("Settings, Terminal, and Text Editor Actions retain one exact live target through verified semantic execution", async () => {
  const { catalog, execution, calls } = await harness();
  for (const [index, item] of cases.entries()) {
    const subject = await catalog.describe(item.reference);
    const surface = { surface: `app:${item.appId.split(".").at(-1).toLowerCase()}`, surfaceKind: "application", appId: item.appId,
      windowInstanceId: `window-${index}`, controllerInstanceId: `controller-${index}`, generation: index + 1,
      topLevelRoute: `/${item.appId.split(".").at(-1).toLowerCase()}`, currentView: item.view || null };
    const plan = await catalog.plan(item.reference, item.parameters, { ...execution.planningEnvironment(subject), surface, nowMs: Date.now() });
    const policy = await execution.inspectPlanPolicy(plan);
    assert.deepEqual({ effect: policy.effect, adapter: policy.adapter, planDigest: policy.planDigest },
      { effect: "local-write", adapter: "semantic-ui", planDigest: plan.digest });
    assert.equal(calls.length, index, "approval classification must not dispatch the UI action");
    const result = await execution.run(plan);
    assert.equal(result.status, "succeeded", item.reference);
    assert.equal(result.steps[0].verification[0].passed, true);
    assert.deepEqual(calls.at(-1), { target: surface, operation: item.operation });
  }
});

test("semantic Action fails durably when the control verifier fails", async () => {
  const { catalog, execution } = await harness({ supported: true, passed: false, evidence: { actual: false } });
  const subject = await catalog.describe(cases[0].reference);
  const surface = { surface: "app:settings", surfaceKind: "application", appId: cases[0].appId, windowInstanceId: "window", controllerInstanceId: "controller", generation: 4, topLevelRoute: "/settings", currentView: "wifi" };
  const plan = await catalog.plan(cases[0].reference, cases[0].parameters, { ...execution.planningEnvironment(subject), surface, nowMs: Date.now() });
  const result = await execution.run(plan);
  assert.equal(result.status, "failed");
  assert.equal(result.steps[0].errorCode, "VERIFICATION_FAILED");
});
