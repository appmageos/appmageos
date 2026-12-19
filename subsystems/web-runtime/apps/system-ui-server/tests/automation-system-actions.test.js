import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import AutomationCatalogService from "../src/server/automation/AutomationCatalogService.js";
import AutomationExecutionService from "../src/server/automation/AutomationExecutionService.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const systemRoot = path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/automation");

test("every shipped semantic-UI Action names a real generated runtime capability on its owning app", async () => {
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(repositoryRoot, ".missing-user-automation") });
  const generated = (await agentSource("apps"));
  const listed = await catalog.list({ namespace: "system", kind: "action" });
  for (const summary of listed.artifacts) {
    const described = await catalog.describe(`system:${summary.id}`);
    const action = described.artifact;
    if (action.implementation.adapter !== "semantic-ui") continue;
    const app = generated.apps.find(item => item.id === action.owner.app);
    assert.ok(app, `${action.id}: owning app must be in authoritative built-in registry`);
    const [kind, semanticId] = action.implementation.target.split(":");
    const capability = kind === "command" ? app.commands.find(item => item.id === semanticId)
      : app.controls.find(item => item.id === semanticId);
    assert.ok(capability, `${action.id}: target must be generated for its owning app`);
    // runtime-command: registerCommand(); feature-command: an app-spec
    // command(metadata, execute) component field. Both have a live executor.
    if (kind === "command") assert.ok(["runtime-command", "feature-command"].includes(capability.kind),
      `${action.id}: a menu ID without registered live command is not executable by this Action`);
  }
});

test("shipped window-list action is discoverable and produces a read-only plan", async () => {
  const service = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(repositoryRoot, ".missing-user-automation") });
  const action = await service.describe("system:org.appmage.window.list");
  assert.equal(action.kind, "action");
  assert.equal(action.artifact.implementation.target, "DesktopWindowService.listWindows");
  const plan = await service.plan(action.id, {}, { capabilities: ["desktop.windows.read"], nowMs: 1_800_000_000_000 });
  assert.deepEqual(plan.effects, ["read"]);
  assert.deepEqual(plan.permissions, []);
  assert.equal(plan.maximumCalls, 1);
});

test("shipped asset-integrity action binds one cached asset ID in a read-only plan", async () => {
  const service = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(repositoryRoot, ".missing-user-automation") });
  const action = await service.describe("system:org.appmage.asset.validate");
  assert.equal(action.artifact.implementation.target, "AssetEngineService.validate");
  const plan = await service.plan(action.id, { assetId: "seed:example" }, { capabilities: ["assets.integrity.read"], nowMs: 1_800_000_000_000 });
  assert.deepEqual(plan.effects, ["read"]);
  assert.deepEqual(plan.parameters, { assetId: "seed:example" });
  await assert.rejects(service.plan(action.id, {}, { capabilities: ["assets.integrity.read"] }), error => error.code === "PARAMETER_VALIDATION_FAILED");
});

test("Text Editor Save Action binds an exact approved file path to its live semantic command", async () => {
  const service = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(repositoryRoot, ".missing-user-automation") });
  const action = await service.describe("system:org.appmage.text-editor.save");
  assert.equal(action.artifact.implementation.target, "command:document.save");
  assert.equal(action.artifact.effect, "local-write");
  const filePath = "/home/user/Documents/report.md";
  const plan = await service.plan(action.id, { filePath }, { capabilities: ["document.save"],
    surface: { surface: "app:org.appmage.TextEditor", appId: "org.appmage.TextEditor", windowInstanceId: "window-1",
      controllerInstanceId: "controller-1", generation: 4 }, nowMs: 1_800_000_000_000 });
  assert.deepEqual(plan.parameters, { filePath });
  assert.deepEqual(plan.effects, ["local-write"]);
  assert.equal(plan.executionContext.surface.windowInstanceId, "window-1");
  await assert.rejects(service.plan(action.id, {}, { capabilities: ["document.save"] }), error => error.code === "PARAMETER_VALIDATION_FAILED");
  await assert.rejects(service.plan(action.id, { filePath: "relative.md" }, { capabilities: ["document.save"] }), error => error.code === "PARAMETER_VALIDATION_FAILED");
});

test("Text Editor Save Action adapter forwards its approved path and requires semantic verification", async () => {
  const execution = new AutomationExecutionService(null, { uid: 1000,
    home: path.join(repositoryRoot, ".runtime", "missing-agent-action-home") });
  const handler = execution.registry.resolve({ namespace: "system", id: "org.appmage.text-editor.save", version: "1.0.0" });
  assert.ok(handler);
  const filePath = "/home/user/Documents/report.md";
  const surface = { surface: "app:org.appmage.TextEditor", appId: "org.appmage.TextEditor",
    windowInstanceId: "window-1", controllerInstanceId: "controller-1", generation: 4 };
  let observed = null;
  const appServer = { getService: async name => {
    assert.equal(name, "UiControllerService");
    return { executeSemantic: async (target, operation) => {
      observed = { target, operation };
      return { ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true }, after: { currentTab: "doc-1" } } }] };
    } };
  } };
  const result = await handler.run({ appServer, parameters: { filePath }, executionContext: { surface } });
  assert.deepEqual(observed, { target: surface, operation: { kind: "command", id: "document.save", operation: "activate", value: filePath } });
  assert.equal(result.verification.passed, true);
  const noVerifier = { getService: async () => ({ executeSemantic: async () => ({ ok: true,
    results: [{ ok: true, value: { verification: { supported: false } } }] }) }) };
  await assert.rejects(handler.run({ appServer: noVerifier, parameters: { filePath }, executionContext: { surface } }),
    error => error.code === "VERIFICATION_UNSUPPORTED");
  observed = null;
  await assert.rejects(handler.run({ appServer, parameters: { filePath }, executionContext: { surface: { ...surface, appId: "org.appmage.Office" } } }),
    error => error.code === "WRONG_APP_TARGET");
  await assert.rejects(handler.run({ appServer, parameters: { filePath }, executionContext: { surface: { ...surface, controllerInstanceId: null } } }),
    error => error.code === "WRONG_APP_TARGET");
  assert.equal(observed, null, "wrong or incomplete surface must not dispatch UI control");
});

test("Terminal new-tab Action resolves its real live command on an exact Terminal target", async () => {
  const catalog = new AutomationCatalogService(null, { systemRoot, userRoot: path.join(repositoryRoot, ".missing-user-automation") });
  const action = await catalog.describe("system:org.appmage.terminal.new-tab");
  assert.equal(action.artifact.implementation.target, "command:terminal.new-tab");
  const surface = { surface: "app:org.appmage.Terminal", appId: "org.appmage.Terminal",
    windowInstanceId: "window-2", controllerInstanceId: "controller-2", generation: 5 };
  const plan = await catalog.plan(action.id, {}, { capabilities: ["terminal.tabs.write"], surface, nowMs: 1_800_000_000_000 });
  assert.deepEqual(plan.effects, ["local-write"]);
  assert.deepEqual(plan.executionContext.surface, surface);
  const execution = new AutomationExecutionService(null, { uid: 1000,
    home: path.join(repositoryRoot, ".runtime", "missing-agent-action-home") });
  const handler = execution.registry.resolve({ namespace: "system", id: action.artifact.id, version: action.artifact.version });
  let operation;
  await handler.run({ parameters: {}, executionContext: { surface }, appServer: { getService: async () => ({
    executeSemantic: async (_target, value) => {
      operation = value;
      return { ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true }, after: { activeTabId: "new-session" } } }] };
    } }) } });
  assert.deepEqual(operation, { kind: "command", id: "terminal.new-tab", operation: "activate" });
});
