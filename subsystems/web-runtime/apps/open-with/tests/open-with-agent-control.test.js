import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import DesktopAppRegistryService from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { OsOpenWithApp } from "../src/client/components/OsOpenWithApp.js";
import { OpenWithModel } from "../src/client/OpenWithModel.js";
import { openWithComponent } from "./helpers/open-with-component-fixture.js";

function associationService({ apps, initial = {}, persist = true } = {}) {
  const service = Object.create(DesktopAppRegistryService.prototype);
  let settings = { ...initial };
  service.getApps = async () => apps || [];
  service.configuration = {
    getSettings: async () => ({ ...settings }),
    saveSettings: async (_key, value) => { if (persist) settings = { ...value }; }
  };
  return service;
}

test("Open With stores only a registered MIME-compatible default and verifies persistence", async () => {
  const service = associationService({ apps: [
    { id: "org.appmage.TextEditor", mimeTypes: ["text/plain", "text/markdown"] },
    { id: "org.appmage.Photos", mimeTypes: ["image/png"] }
  ] });

  assert.deepEqual(await service.setFileAssociation("text/plain", "org.appmage.TextEditor"), {
    success: true,
    mimeType: "text/plain",
    defaultAppId: "org.appmage.TextEditor",
    verified: true
  });
  await assert.rejects(service.setFileAssociation("text/plain", "org.appmage.Missing"), error => error.code === "APP_NOT_FOUND");
  await assert.rejects(service.setFileAssociation("text/plain", "org.appmage.Photos"), error => error.code === "MIME_NOT_SUPPORTED");
});

test("Open With fails closed when the association store does not persist the requested default", async () => {
  const service = associationService({
    apps: [{ id: "org.appmage.TextEditor", mimeTypes: ["text/plain"] }],
    persist: false
  });
  await assert.rejects(
    service.setFileAssociation("text/plain", "org.appmage.TextEditor"),
    error => error.code === "ASSOCIATION_VERIFY_FAILED"
  );
});

test("Open With never reports a stale incompatible configured app as the default", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-open-with-"));
  const filePath = path.join(directory, "note.txt");
  await writeFile(filePath, "hello\n", "utf8");
  try {
    const service = associationService({
      initial: { "text/plain": "org.appmage.Photos" },
      apps: [
        { id: "org.appmage.TextEditor", name: "Text Editor", icon: "editor", mimeTypes: ["text/plain"] },
        { id: "org.appmage.Photos", name: "Photos", icon: "photos", mimeTypes: ["image/png"] }
      ]
    });
    service.resolveFilePath = value => value;
    service.resolveMimeType = async () => "text/plain";
    service.appServer = { getService: async () => ({ findArchiveSegment: () => null }) };

    const associations = await service.getAssociationsForFile(filePath);
    assert.equal(associations.defaultAppId, "org.appmage.TextEditor");
    assert.deepEqual(associations.apps.map(app => app.id), ["org.appmage.TextEditor"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// =============================================================================
// Client Component & Feature Contract Tests
// =============================================================================
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const APPS = [
  { id: "org.appmage.DocumentViewer", name: "Document Viewer", icon: "file-earmark-pdf" },
  { id: "org.appmage.Browser", name: "Web Browser", icon: "globe" }
];
const ALL = [...APPS, { id: "org.appmage.TextEditor", name: "Text Editor", icon: "textarea-t" }, { id: "org.appmage.OpenWith", name: "Open With", icon: "app" }];

/** A fake application registry behind the same RPC names the window uses; each behavior is switchable per test. */
function fakeBackend({ windows = [], defaults = {}, launch = {}, persistAssociation = true, appears = true } = {}) {
  const calls = [];
  const state = { windows: [...windows], defaults: { ...defaults }, closed: [] };
  const backend = {
    calls, state,
    closeSoon: delay => state.closed.push(delay),
    rendered: undefined,
    rpc: async (method, params) => {
      calls.push([method, params]);
      switch (method) {
        case "DesktopWindowRpc.listWindows": return state.windows.map(item => ({ ...item }));
        case "DesktopAppRegistryRpc.listRunningApps": return [];
        case "DesktopAppRegistryRpc.launchApp":
          if (launch.reject) throw launch.reject;
          if (launch.result) return launch.result;
          if (appears) state.windows.push({ id: `w${state.windows.length + 1}`, appId: params.id });
          return { success: true };
        case "DesktopAppRegistryRpc.setFileAssociation":
          if (persistAssociation) state.defaults[params.mimeType] = params.appId;
          return { success: true };
        case "DesktopAppRegistryRpc.getAssociationsForFile": return { mimeType: "application/pdf", defaultAppId: state.defaults["application/pdf"] ?? "org.appmage.DocumentViewer" };
        default: throw new Error(`unexpected RPC ${method}`);
      }
    }
  };
  return backend;
}
function build(options = {}, domainOptions = {}) {
  const backend = fakeBackend(options);
  const app = openWithComponent();
  app.model.destroy();
  const domain = new OpenWithModel({ filePath: "/home/user/document.pdf", mimeType: "application/pdf", recommendedApps: APPS, allApps: ALL, defaultAppId: "org.appmage.DocumentViewer", selectedAppId: "org.appmage.Browser", waitMs: 300, backend, ...domainOptions });
  app.model = domain;
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const registry = app.applicationContract;
  return { app, backend, domain, registry };
}
const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };
const code = expected => error => error.code === expected;

test("generated schemas match all actual component capability schemas", () => {
  const { registry } = build();
  const generated = agentSourceSync("apps");
  const app = generated.apps.find(item => item.id === "org.appmage.OpenWith");
  assert.equal(app.package.name, "open-with");
  for (const kind of ["commands", "states"]) for (const live of registry.describe()[kind]) {
    const baked = app[kind].find(item => item.id === live.id);
    assert.equal(baked?.schemaCoverage, "source-derived", live.id);
    assert.deepEqual(baked.inputSchema, JSON.parse(JSON.stringify(live.inputSchema)), live.id);
  }
});

test("actual component teardown releases model observers and callable helpers", () => {
  const { app, domain } = build();
  assert.equal(domain.listeners.size, 2);
  app.destroy();
  assert.equal(domain.destroyed, true);
  assert.equal(domain.listeners.size, 0);
  assert.throws(() => app.chooseApp({ appId: "org.appmage.TextEditor" }), code("CONTRACT_CLOSED"));
});

test("contract describes the 6 commands and 2 states with strict bounded schemas", () => {
  const { registry } = build();
  const description = registry.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["open-with.always-use.set", "open-with.app.get", "open-with.app.select", "open-with.cancel", "open-with.other-apps.toggle", "open-with.submit"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["open-with.apps", "open-with.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
});

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", () => {
  const { registry } = build();
  const controller = realController();
  const disconnect = registry.connectUi(controller);
  const ids = registry.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => registry.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2, "a rejected second connection leaves the first intact");
  disconnect();
  assert.equal(controller.commands.size, 0);
  registry.connectUi(controller);
  registry.destroy();
  assert.equal(controller.commands.size, 0);
});

test("shared lifecycle owns registration with no app-specific Feature or registry", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsOpenWithApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("installAgentCommands") && !source.includes("proxyController"), "no proxy registration path");
  assert.ok(!/constructor[\s\S]*this\.applicationContract = this\.commands/u.test(source.slice(0, source.indexOf("async initialize"))), "pre-assigning applicationContract would make attachApplicationContract a no-op");
  assert.equal([...source.matchAll(/attachApplicationContract\(/gu)].length, 0);
  assert.ok(source.includes("= command({") && source.includes("= state({"));
  assert.ok(!source.includes("OpenWithCommandRegistry") && !source.includes("openWithFeature"));
  assert.ok(!source.includes("handleOpen"), "submit logic lives in the domain, not in a swallowing UI handler");
});

test("selecting an application accepts only registered, non-chooser ids, even when the lists are empty", async () => {
  const { registry, domain } = build();
  assert.equal((await registry.execute("open-with.app.select", { appId: "org.appmage.TextEditor" })).verification.passed, true);
  await assert.rejects(registry.execute("open-with.app.select", { appId: "org.appmage.Missing" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(registry.execute("open-with.app.select", { appId: "org.appmage.OpenWith" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("open-with.app.select", { appId: "x".repeat(129) }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("open-with.app.select", {}), code("INVALID_COMMAND_INPUT"));
  assert.equal(domain.selectedAppId, "org.appmage.TextEditor", "rejected selections changed nothing");
  const empty = build({}, { recommendedApps: [], allApps: [], selectedAppId: null });
  await assert.rejects(empty.registry.execute("open-with.app.select", { appId: "anything" }), code("TARGET_NOT_FOUND"));
});

test("toggle and always-use are verified against what the window renders", async () => {
  const { registry, domain } = build();
  const shown = { selectedAppId: "org.appmage.Browser", showOtherApps: false, alwaysUse: false };
  domain.backend.rendered = () => ({ ...shown });
  shown.showOtherApps = true;
  assert.equal((await registry.execute("open-with.other-apps.toggle", { visible: true })).verification.passed, true);
  shown.alwaysUse = true;
  assert.equal((await registry.execute("open-with.always-use.set", { enabled: true })).verification.passed, true);
  shown.alwaysUse = false;   // the checkbox did not follow the model
  await assert.rejects(registry.execute("open-with.always-use.set", { enabled: true }).then(() => registry.execute("open-with.always-use.set", { enabled: true })), code("VERIFICATION_FAILED"));
  await assert.rejects(registry.execute("open-with.always-use.set", { enabled: "yes" }), code("INVALID_COMMAND_INPUT"));
});

test("submit launches, observes the window, optionally persists the default, then closes the chooser after verification", async () => {
  const { registry, backend, domain } = build();
  const outcome = await registry.execute("open-with.submit");
  assert.equal(outcome.verification.passed, true);
  assert.equal(outcome.result.launch.observed, true);
  assert.deepEqual(backend.calls.filter(([m]) => m === "DesktopAppRegistryRpc.launchApp"), [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Browser", filePath: "/home/user/document.pdf" }]]);
  assert.equal(backend.calls.some(([m]) => m === "DesktopAppRegistryRpc.setFileAssociation"), false, "no default is touched without always-use");
  assert.deepEqual(backend.state.closed, [600], "the chooser closes later, so verification still runs in this window");
  assert.equal(domain.submitting, false);
  const always = build();
  always.domain.alwaysUse = true;
  const saved = await always.registry.execute("open-with.submit");
  assert.equal(saved.verification.passed, true);
  assert.deepEqual(saved.result.association, { mimeType: "application/pdf", defaultAppId: "org.appmage.Browser" });
  const order = always.backend.calls.map(([m]) => m);
  assert.ok(order.indexOf("DesktopAppRegistryRpc.launchApp") < order.indexOf("DesktopAppRegistryRpc.setFileAssociation"), "a user default is changed only after the launch is observed");
});

test("submit failures propagate, change nothing the user owns, and never close the chooser", async () => {
  const cases = {
    "launch rejected": [{ launch: { reject: Object.assign(new Error("no such app"), { code: "APP_NOT_FOUND" }) } }, "APP_NOT_FOUND"],
    "launch reports failure": [{ launch: { result: { success: false, error: "denied" } } }, "LAUNCH_FAILED"],
    "launched but nothing appears": [{ appears: false }, "LAUNCH_NOT_OBSERVED"]
  };
  for (const [name, [options, expected]] of Object.entries(cases)) {
    const fixture = build(options);
    fixture.domain.alwaysUse = true;
    await assert.rejects(fixture.registry.execute("open-with.submit"), code(expected), name);
    assert.deepEqual(fixture.backend.state.closed, [], `${name}: chooser stays open`);
    assert.deepEqual(fixture.backend.state.defaults, {}, `${name}: no default was written`);
    assert.equal(fixture.domain.submitting, false, `${name}: can retry`);
  }
  const unpersisted = build({ persistAssociation: false });
  unpersisted.domain.alwaysUse = true;
  await assert.rejects(unpersisted.registry.execute("open-with.submit"), code("ASSOCIATION_VERIFY_FAILED"));
  assert.deepEqual(unpersisted.backend.state.closed, []);
  const unknownType = build({}, { mimeType: "" });
  unknownType.domain.alwaysUse = true;
  await assert.rejects(unknownType.registry.execute("open-with.submit"), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal(unknownType.backend.calls.length, 0, "refused before any RPC");
});

test("submit verification re-reads the stores: a default that reverts afterwards fails the command", async () => {
  const { registry, backend, domain } = build();
  domain.alwaysUse = true;
  const original = backend.rpc;
  let reads = 0;
  backend.rpc = async (method, params) => {
    if (method === "DesktopAppRegistryRpc.getAssociationsForFile" && ++reads > 1) return { mimeType: "application/pdf", defaultAppId: "org.appmage.DocumentViewer" };
    return original(method, params);
  };
  await assert.rejects(registry.execute("open-with.submit"), code("VERIFICATION_FAILED"));
  assert.deepEqual(backend.state.closed, [], "a failed verification leaves the chooser open");
});

test("a second submit while one runs is refused, and a destroyed chooser is stale", async () => {
  const { registry, domain, backend } = build({}, { waitMs: 50 });
  const first = registry.execute("open-with.submit");
  await assert.rejects(registry.execute("open-with.submit"), anyBusy => ["COMMAND_BUSY", "CONTROL_NOT_ACTIONABLE"].includes(anyBusy.code));
  await first;
  domain.destroy();
  assert.throws(() => domain.cancel(), code("STALE_TARGET"));
  await assert.rejects(domain.submit(), code("STALE_TARGET"));
  assert.deepEqual(backend.state.closed, [600]);
});

test("cancel closes the chooser without any RPC and honestly reports unsupported in-window verification", async () => {
  const { registry, backend } = build();
  const outcome = await registry.execute("open-with.cancel");
  assert.equal(outcome.result.cancelled, true);
  assert.equal(outcome.verification.supported, false, "the window closing is observed externally, not claimed in-window");
  assert.equal(outcome.verification.passed, undefined);
  assert.deepEqual(backend.state.closed, [300]);
  assert.equal(backend.calls.length, 0);
});

test("state is bounded: hostile paths and huge registries are truncated", () => {
  const apps = Array.from({ length: 500 }, (_, i) => ({ id: `app.${i}`, name: "n".repeat(500), icon: "x" }));
  const domain = new OpenWithModel({ filePath: `/${"p".repeat(10_000)}`, mimeType: "m".repeat(1000), recommendedApps: apps.slice(0, 250), allApps: apps });
  const state = domain.getState();
  assert.ok(state.filePath.length <= 4096 && state.mimeType.length <= 255);
  const listed = domain.getApps();
  assert.ok(listed.recommended.length <= 200 && listed.other.length <= 200 && listed.truncated === true);
  assert.ok(listed.recommended.every(app => app.name.length <= 128));
});

test("human controls: buttons and the checkbox run the shared executor, dynamic bindings are released, hostile icons never reach a class attribute", async () => {
  const { app, registry, domain } = build();
  Object.assign(app, { model: domain, applicationContract: registry, _commandBindings: new Map(), _agentControlCleanups: new Map(), _agentControlElements: new Map(), log: { warn() {} }, t: x => x });
  const element = {
    dataset: {}, disabled: false, isConnected: true, listeners: new Map(),
    addEventListener(event, handler) { this.listeners.set(event, handler); }, removeEventListener(event) { this.listeners.delete(event); },
    setAttribute() {}, getAttribute() { return null; }
  };
  app.bindCommand(element, { commandId: "open-with.app.select", input: { appId: "org.appmage.DocumentViewer" } });
  element.listeners.get("click")({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(domain.selectedAppId, "org.appmage.DocumentViewer");
  const checkbox = { ...element, listeners: new Map(), checked: true, dataset: {} };
  app.bindCommand(checkbox, { commandId: "open-with.always-use.set", event: "change", input: ({ element: target }) => ({ enabled: target.checked }) });
  checkbox.listeners.get("change")({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(domain.alwaysUse, true);
  assert.equal(app.releaseCommandBindings({ contains: () => true }), 2);
  assert.equal(element.dataset.agentCommandBound, undefined);
  app.button = (cls, label, binding) => ({ cls, label, binding, dataset: {}, setAttribute() {} });
  const item = app.renderAppItem({ id: "evil", name: "<img src=x onerror=alert(1)>", icon: 'x" onmouseover="alert(1)' });
  assert.ok(!item.label.includes('onmouseover') && !item.label.includes("<img src=x"), item.label);
  assert.match(item.label, /icons\?name=application-x-executable/u, "a hostile icon name falls back to the generic icon");
  assert.match(item.label, /class="bi-app"/u);
});

test("rendered state reflects the DOM the user sees", () => {
  const app = Object.create(OsOpenWithApp.prototype);
  const nodes = {
    ".oow-footer": {},
    '.oow-app-item[data-selected="true"]': { dataset: { appId: "org.appmage.Browser" } },
    ".oow-other-apps-list": null,
    "#oow-always-use": { checked: true }
  };
  app.host = { querySelector: selector => nodes[selector] ?? null };
  assert.deepEqual(app.renderedState(), { selectedAppId: "org.appmage.Browser", showOtherApps: false, alwaysUse: true });
  app.host = null;
  assert.equal(app.renderedState(), null);
});

// ---- static gates on the installed scenario ------------------------------------------------------------------------------------------
import { CONTROLS, submitPreflight } from "../../../../../scripts/test/open-with-live-contract.mjs";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";
const liveScript = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/open-with-live-contract.mjs", import.meta.url)), "utf8");
const liveWrapper = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/just/test-open-with-live.sh", import.meta.url)), "utf8");
const liveRun = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/lib/live-contract-run.sh", import.meta.url)), "utf8");

test("every live-fixture control exists in the production chooser markup", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsOpenWithApp.js", import.meta.url)), "utf8");
  for (const needle of ["oow-other-toggle", "oow-always-use", "oow-btn-primary", "oow-btn", "oow-app-item", "data-selected"]) assert.ok(source.includes(needle), needle);
  assert.equal(Object.keys(CONTROLS).length, 5);
});

test("submit preflight refuses an open Text Editor, unreadable settings, or a file type that does not offer the editor", () => {
  const ok = { editorWindows: [], associations: {}, recommendsEditor: true };
  assert.deepEqual(submitPreflight(ok), { safe: true, problems: [] });
  assert.match(submitPreflight({ ...ok, editorWindows: [{ id: "w" }] }).problems[0], /TEXT_EDITOR_OPEN/u);
  assert.match(submitPreflight({ ...ok, editorWindows: null }).problems[0], /UNREADABLE_WINDOWS/u);
  for (const bad of [null, undefined, [], "x"]) assert.match(submitPreflight({ ...ok, associations: bad }).problems[0], /UNREADABLE_ASSOCIATIONS/u);
  assert.match(submitPreflight({ ...ok, recommendsEditor: false }).problems[0], /EDITOR_NOT_RECOMMENDED/u);
});

test("the live scenario is wired to the production adapter, owns its windows, uses file batches, and prints evidence only after cleanup", () => {
  assert.match(liveScript, /import \{ semanticResult \} from "\.\/appmage-live-lib\.mjs"/u);
  assert.ok(!/step\.value\.result|console\./u.test(liveScript));
  assert.match(liveScript, /startupIntent: "new", windowInstanceId: instance/u);
  assert.match(liveScript, /"ui", "batch", file, "--surface", target\.controllerInstanceId/u);
  assert.ok(liveScript.indexOf('batch("inspect"') > 0 && liveScript.indexOf('batch("inspect"') < liveScript.indexOf('batch("other-toggle-on"'), "live inspection precedes the first click");
  assert.match(liveScript, /await a\.gone\(\)/u);
  const finallyAt = liveScript.indexOf("} finally {");
  assert.equal([...liveScript.matchAll(/passed: true/gu)].length, 1);
  assert.ok(liveScript.indexOf("passed: true") > finallyAt && liveScript.indexOf("passed: true") > liveScript.indexOf("remove fixture directory"));
  assert.ok(liveScript.indexOf("restore desktop.associations") > liveScript.indexOf("close editor window"), "windows close before settings are restored");
  assert.match(liveScript, /performAction", \{ id, action: "close" \}/u);
  assert.match(liveScript, /assert\.deepEqual\(await rpc\("OSConfigurationRpc\.getSettings"/u, "restoration is compared, not assumed");
});

test("the submit phase is opt-in and the wrapper validates its argument before touching the instance", () => {
  assert.match(liveScript, /process\.argv\[3\] === "submit"/u);
  assert.match(liveScript, /opt-in: pass 'submit'/u);
  const run = liveWrapper.indexOf("run_live_contract ");
  assert.ok(run > 0 && liveWrapper.indexOf("Unsupported argument") > 0 && liveWrapper.indexOf("Unsupported argument") < run);
  assert.match(liveRun, /just write/u);
  assert.match(liveRun, /\bappmage-live-lib\b/u);
  assert.ok(!/\b(?:ssh|scp|qga)\b/iu.test(liveWrapper));
});

test("the chooser is scheduled to close only when verification passes (submit alone never schedules it)", async () => {
  const { domain, backend, registry } = build();
  await domain.submit();
  assert.deepEqual(backend.state.closed, [], "submit() alone leaves the window open for the verifier");
  const verified = await registry.execute("open-with.submit");
  assert.deepEqual(backend.state.closed, [600]);
  assert.equal(verified.verification.passed, true);
});

test("Enter opens and Escape cancels through the same commands; keys on controls and composing input are ignored", async () => {
  const { registry, backend } = build();
  const app = Object.create(OsOpenWithApp.prototype);
  Object.assign(app, { applicationContract: registry, log: { warn() {} } });
  const prevented = [];
  const key = (name, extra = {}) => app.handleDialogKey({ key: name, target: { tagName: "DIV" }, preventDefault: () => prevented.push(name), ...extra });
  key("Enter", { target: { tagName: "BUTTON" } });
  key("Enter", { isComposing: true });
  key("Enter", { defaultPrevented: true });
  key("a");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(backend.calls.some(([m]) => m === "DesktopAppRegistryRpc.launchApp"), false);
  key("Enter");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(backend.calls.filter(([m]) => m === "DesktopAppRegistryRpc.launchApp").length, 1);
  key("Escape");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(backend.state.closed.includes(300), "Escape cancelled");
  assert.deepEqual(prevented, ["Enter", "Escape"]);
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsOpenWithApp.js", import.meta.url)), "utf8");
  assert.ok(source.includes('removeEventListener("keydown"'), "the key listener is released on destroy");
});

test("submit phase: a connected editor controller blocks it, the recovery snapshot is written before any mutation, and a failed submit still gets its new editor window removed", () => {
  const ok = { editorWindows: [], editorControllers: [], associations: { "text/plain": "x" }, recommendsEditor: true };
  assert.deepEqual(submitPreflight(ok), { safe: true, problems: [] });
  assert.match(submitPreflight({ ...ok, editorControllers: [{ appId: "org.appmage.TextEditor" }] }).problems[0], /TEXT_EDITOR_CONTROLLER_CONNECTED/u);
  assert.match(submitPreflight({ ...ok, editorControllers: null }).problems[0], /UNREADABLE_CONTROLLERS/u);
  const live = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/open-with-live-contract.mjs", import.meta.url)), "utf8");
  assert.ok(live.indexOf("restore.recoveryFile = `/var/tmp/") < live.indexOf('await c.command("open-with.app.select"') && live.indexOf("await writeFile(restore.recoveryFile") < live.indexOf('await c.command("open-with.submit")'), "the original values are persisted before the first mutation");
  assert.ok(live.indexOf("await rm(restore.recoveryFile") > live.indexOf("associations not restored exactly"), "the recovery file is removed only after a verified restoration");
  assert.ok(live.includes("!restore.editorBefore.has(window.id)"), "editor windows created by a failed submit are found by comparing with the baseline");
  assert.ok(live.indexOf('restore.editorStorage = await c.diagnostic("editor-storage"') < live.indexOf("await writeFile(restore.recoveryFile") && live.includes("editorStorage: { key: EDITOR_STORAGE_KEY"), "the editor's saved tabs are in the recovery snapshot before any mutation");
  assert.ok(live.indexOf('attempt("discard recovery snapshot"') > live.indexOf('attempt("restore text editor saved tabs"'), "the snapshot is discarded only after both restorations");
  assert.ok(live.includes("the owned editor's controller to disconnect"), "the owned editor controller disconnect is observed, not only the window disappearing");
  assert.ok(live.includes('id: "document-load"') && live.includes("text-editor.state"), "document load is proven (or reported unsupported) separately from the launch");
});

// Test of 2026-12-17: "Always use" + Open opened the .log, but saving the choice was refused, so the chooser stayed
// on screen with no message and asked again next time. Each assertion fails on the code before.
test("a choice that cannot be remembered is refused before the file opens, and a failure is shown, not a silent window", async () => {
  const other = build();
  await other.registry.execute("open-with.app.select", { appId: "org.appmage.TextEditor" });   // an app that does not declare PDFs
  assert.equal(other.domain.canRemember(), false);
  await assert.rejects(other.registry.execute("open-with.always-use.set", { enabled: true }), code("CONTROL_NOT_ACTIONABLE"));
  other.domain.alwaysUse = true;   // even if forced, nothing opens
  await assert.rejects(other.registry.execute("open-with.submit"), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal(other.backend.calls.some(([m]) => m === "DesktopAppRegistryRpc.launchApp"), false, "refused before the file opened");
  assert.equal(other.domain.getState().error?.code, "CONTROL_NOT_ACTIONABLE", "the refusal is in the chooser's state for the window to show");

  const refused = build({ persistAssociation: false });
  refused.domain.alwaysUse = true;
  await assert.rejects(refused.registry.execute("open-with.submit"), code("ASSOCIATION_VERIFY_FAILED"));
  assert.deepEqual(refused.domain.getState().error, { code: "ASSOCIATION_VERIFY_FAILED", launched: true }, "the person is told the file opened but the choice was not kept");
});

test("selecting an app that cannot be remembered unticks 'Always use'; the registry's own other-app list replaces the full app list", () => {
  const { domain } = build();
  domain.setAlwaysUse(true);
  domain.selectApp("org.appmage.TextEditor");
  assert.equal(domain.alwaysUse, false);
  domain.setAssociations({ mimeType: "text/x-log", apps: [{ id: "org.appmage.TextEditor", name: "Text Editor" }], defaultAppId: "org.appmage.TextEditor", otherApps: [{ id: "vim", name: "Vim" }] });
  assert.deepEqual(domain.getApps().other.map(app => app.id), ["vim"]);
});

test("the chooser is a dialog window: close-only chrome, no menu, no resize edges, and asks the registry once", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsOpenWithApp.js", import.meta.url)), "utf8");
  assert.match(source, /dialog: true, menuEnabled: false/u);
  assert.ok(!source.includes("DesktopAppRegistryRpc.listApps"), "never lists every app (App Center, Settings) as a way to open a file");
  const shell = fs.readFileSync(fileURLToPath(new URL("../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js", import.meta.url)), "utf8");
  assert.match(shell, /this\.config\.dialog \? \{ controls: \["close"\] \}/u);
  assert.match(shell, /if \(this\.config\.dialog\) this\.container\.dataset\.dialog = "true";\s*else this\.createResizeHandles\(\);/u);
});

test("the chooser sits centred over the window it came from, sized to its content, its heading in the window bar", () => {
  const app = Object.create(OsOpenWithApp.prototype);
  app.chrome = { offsetHeight: 60 };
  const saved = { innerWidth: globalThis.innerWidth, screen: globalThis.screen };
  globalThis.innerWidth = 480;
  globalThis.screen = { availWidth: 1920, availHeight: 1080 };
  try {
    // A Files window at 200,100 sized 1000x700: the 480-wide chooser is centred over it.
    assert.deepEqual(app.rectOver({ localX: 200, localY: 100, width: 1000, height: 700 }, { width: 480, height: 300 }), { x: 460, y: 300, width: 480, height: 300 });
    // Near the screen's edge it stays on the screen; growing keeps its top where it was.
    assert.deepEqual(app.rectOver({ localX: 1700, localY: 900, width: 300, height: 300 }, { width: 480, height: 680 }), { x: 1440, y: 400, width: 480, height: 680 });
    assert.deepEqual(app.rectOver({ localX: 100, localY: 120, width: 480, height: 300 }, { width: 480, height: 420 }, { keepTop: true }), { x: 100, y: 120, width: 480, height: 420 });
    assert.equal(app.rectOver({ width: 10, height: 10 }, { width: 480, height: 300 }), null);
    // Height: what the content needs in the compositor's pixels (a zoomed page), between 260 and 680.
    assert.equal(app.dialogHeight(400, 0.85), 340);
    assert.equal(app.dialogHeight(100), 260);
    assert.equal(app.dialogHeight(5000), 680);
  } finally {
    globalThis.innerWidth = saved.innerWidth;
    globalThis.screen = saved.screen;
  }
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsOpenWithApp.js", import.meta.url)), "utf8");
  assert.match(source, /this\.setDialogHeader\(head\)/u);
  // The list of more apps must keep its height: squeezed to nothing, it is not counted and the window does not grow.
  assert.match(source, /\.oow-other-apps-list \{ flex: 0 0 auto;/u);
  const shell = fs.readFileSync(fileURLToPath(new URL("../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js", import.meta.url)), "utf8");
  assert.match(shell, /setDialogHeader\(node\)/u);
  assert.match(shell, /fitDialogToContent\(contentHeight/u);
});

test("no app opens the file: the chooser offers the one from App Center, shows it there and installs nothing", async () => {
  const offer = { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  const calls = [];
  let associations = { mimeType: "application/msword", apps: [], otherApps: [{ id: "org.appmage.Files", name: "Files" }], suggestedApp: offer }, closed = 0;
  const model = new OpenWithModel({ filePath: "/home/a/letter.doc", backend: { closeSoon: () => { closed++; }, rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("getAssociationsForFile") ? associations : { success: true }; } } });
  model.setAssociations(associations);
  assert.equal(model.getState().suggestedApp.name, "LibreOffice");
  assert.equal(model.getState().canSubmit, false, "Enter opens it in no other app by mistake");
  assert.deepEqual(await model.getSuggestedApp(), { installed: false, shownInAppCenter: offer.id, name: "LibreOffice" });
  assert.deepEqual(calls.at(-1), ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.AppCenter", tab: offer.tab }]);
  assert.equal(calls.some(([method]) => method.startsWith("AppCenterRpc")), false);
  assert.equal(closed, 1);
  associations = { mimeType: "application/msword", apps: [{ id: "org.libreoffice.LibreOffice.writer", name: "LibreOffice Writer" }], otherApps: [], suggestedApp: null };
  assert.equal((await model.getSuggestedApp()).installed, true);
  assert.equal(model.getState().suggestedApp, null);
  assert.equal(model.getState().selectedAppId, "org.libreoffice.LibreOffice.writer");
  await assert.rejects(model.getSuggestedApp(), { code: "CONTROL_NOT_ACTIONABLE" });
});

test("App Center does not open: the chooser says so and stays, and the next try clears the message", async () => {
  const associations = { mimeType: "application/msword", apps: [], otherApps: [], suggestedApp: { id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", tab: "catalog/x" } };
  let answer = () => ({ success: false, error: "no" }), closed = 0, drawn = 0;
  const model = new OpenWithModel({ filePath: "/home/a/letter.doc", delegate: { onStateChange: () => { drawn++; } },
    backend: { closeSoon: () => { closed++; }, rpc: async (method) => (method.endsWith("getAssociationsForFile") ? associations : answer()) } });
  model.setAssociations(associations);
  drawn = 0;
  await assert.rejects(model.getSuggestedApp(), { code: "LAUNCH_FAILED" });
  assert.deepEqual([model.getState().error?.code, closed, drawn], ["APP_CENTER_NOT_SHOWN", 0, 1]);
  assert.equal(OsOpenWithApp.prototype.errorText.call({ t: (text) => text }, model.error), "App Center did not open. Try again.");
  answer = () => { throw new Error("gone"); };
  await assert.rejects(model.getSuggestedApp(), /gone/u);
  assert.equal(model.getState().error?.code, "APP_CENTER_NOT_SHOWN");
  answer = () => ({ success: true });
  await model.getSuggestedApp();
  assert.deepEqual([model.getState().error, closed], [null, 1]);
});

test("every job of the review is in the lists of what the host and the live check cover", () => {
  const plan = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./qualification.json", import.meta.url)), "utf8"));
  const jobs = plan.operationInventory.jobs.map((job) => job.id).sort();
  // A check may cover some of the jobs only; together they cover all, and none names a job that is not there.
  for (const check of plan.qualification.checks) assert.deepEqual(check.jobs.filter((job) => !jobs.includes(job)), [], check.id);
  assert.deepEqual([...new Set(plan.qualification.checks.flatMap((check) => check.jobs))].sort(), jobs);
  for (const job of jobs) assert.ok(liveScript.includes(`"${job}"`), job);
});
