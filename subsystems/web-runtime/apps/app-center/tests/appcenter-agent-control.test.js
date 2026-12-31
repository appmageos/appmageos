import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsAppCenterApp } from "../src/client/components/OsAppCenterApp.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const code = expected => error => error.code === expected;
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

// ---- a fake window: the same fields and DOM hooks the domain reads, with the REAL prototype methods for submit/capability logic ----------------------------
function build({ apps, view = "discover", tasks = [], rpcOverrides = {}, elevated = false, dropTasks = false } = {}) {
  const server = { tasks: [...tasks] };
  const records = apps || [
    { provider: "appmage", id: "org.appmage.Calculator", name: "Calculator", version: "1.0", installed: true, contentType: "app", capabilities: { launch: true, remove: false }, builtIn: true, categories: ["utility"] },
    { provider: "flatpak", id: "org.example.Notes", name: "Notes", version: "2.1", installed: false, contentType: "app", categories: ["office"], capabilities: { install: true } },
    { provider: "flatpak", id: "org.example.Chat", name: "Chat", version: "1.0", installed: true, updateAvailable: true, contentType: "app", categories: ["social"], capabilities: { remove: true, launch: true } },
    { provider: "subsystem", id: "extension", name: "Extension", version: "1", installed: false, contentType: "subsystem", capabilities: { install: true } },
    { provider: "appmage", id: "theme-dark", name: "Dark Theme", installed: true, contentType: "theme", capabilities: { apply: true, remove: true } },
    { provider: "oci", id: "nextcloud", name: "Nextcloud", installed: true, contentType: "container", running: true, capabilities: { remove: true } }
  ].map(item => ({ ...item }));
  const calls = [];
  const dom = { modal: null, status: { textContent: "", classList: { contains: () => false, toggle() {} } }, search: { value: "" }, selects: {
    ".ac-content-select": { options: [{ value: "all" }, { value: "app" }, { value: "theme" }], value: "all" },
    ".ac-format-select": { options: [{ value: "all" }, { value: "flatpak" }, { value: "appmage" }], value: "all" },
    ".ac-category": { options: [{ value: "all" }, { value: "utility" }, { value: "office" }], value: "all" } } };
  const app = appCenterComponent();
  Object.assign(app, {
    destroyed: false, view, discoverQuery: "", discoverContentType: "all", discoverType: "all", discoverCategory: "all", manageQuery: "", manageProvider: "all", manageCategory: "all",
    busy: false, state: { providers: [{ id: "flatpak", name: "Flatpak", supportsRepositories: true, runtimeType: "flatpak" }, { id: "oci", name: "Containers" }, { id: "subsystem", scope: "system" }], repositories: [{ provider: "flatpak", id: "mine", name: "Mine", url: "https://example.invalid/repo" }] },
    apps: view === "manage" ? { updates: records.filter(item => item.updateAvailable), installed: records.filter(item => item.installed && !item.updateAvailable) } : records,
    activeTasks: tasks, elevationTokens: new Map(elevated ? [["app.install", "token"], ["app.remove", "token"]] : []), pendingAppOperations: new Map(),
    t: value => value, log: { warn() {}, error() {} },
    escape: value => String(value), setStatus(message, error = false) { dom.status.textContent = message || ""; dom.status.classList = { contains: name => name === "error" && error, toggle() {} }; },
    patchTaskPresentations() {}, renderQueue() {}, scheduleTaskReconciliation() {},
    titlebar: { destroy() {}, sync() { dom.search.value = app.view === "manage" ? app.manageQuery : app.discoverQuery; }, shownValue: id => (id === "appcenter.view.set" ? app.view : id === "appcenter.search.set" ? dom.search.value : null) },
    workspaceHost: { querySelector(selector) {
      if (selector === ".ac-grid") return dom.grid ||= { setAttribute(name, value) { this[name] = value; } };
      if (selector === ".ac-status") return dom.status;
      if (selector === ".ac-modal-backdrop") return dom.modal;
      return dom.selects[selector] ?? null;
    } },
    async changeView(next) { app.view = next; app.apps = next === "manage" ? { updates: records.filter(item => item.updateAvailable), installed: records.filter(item => item.installed && !item.updateAvailable) } : records; },
    async loadApps() { await tick(1); },
    async refresh() { app.state = { ...app.state }; },
    async showAppDetails(record) { dom.modal = { remove() { dom.modal = null; }, querySelector: selector => (selector === ".app-details-modal" ? {} : selector.includes("data-id") || selector.includes(".ac-details") ? { dataset: { id: record.id } } : null) }; },
    showRepositories() { dom.modal = { remove() { dom.modal = null; }, querySelector: selector => (selector === ".ac-repo-form" ? {} : null) }; },
    rpc: async (method, params = {}, options) => {
      calls.push([method, params, options]);
      if (rpcOverrides[method]) return rpcOverrides[method](params, options);
      switch (method) {
        case "AppCenterRpc.install": case "AppCenterRpc.uninstall": case "AppCenterRpc.update": { const taskId = `task-${calls.length}`; if (!dropTasks) server.tasks.push({ id: taskId, appId: params.appId, status: "pending", progress: 0 }); return { taskId }; }
        case "TaskRunnerRpc.listTasks": return server.tasks;
        case "AppCenterRpc.getAppDetails": return { id: params.appId };
        case "AppCenterRpc.getState": return app.state;
        case "AppCenterRpc.launch": app.launched = params; return { success: true };
        case "DesktopWindowRpc.listWindows": return app.launched ? [{ appId: app.launched.appId }] : [];
        case "AppCenterRpc.hideApp": case "AppCenterRpc.unhideApp": { const record = records.find(item => item.id === params.appId); record.hidden = method.endsWith("hideApp") && !method.includes("unhide"); return { success: true }; }
        case "AppCenterRpc.addRepository": app.state.repositories.push({ ...params }); return { success: true };
        case "AppCenterRpc.removeRepository": app.state.repositories = app.state.repositories.filter(repo => !(repo.provider === params.provider && repo.id === params.id)); return { success: true };
        case "AppCenterRpc.listInstalled": return records.filter(item => item.installed && (!params.provider || item.provider === params.provider));
        case "AppCenterRpc.controlContainer": { const record = records.find(item => item.id === params.appId); record.running = params.action === "start"; return { record: { running: record.running } }; }
        case "AppCenterRpc.getContainerLogs": return { logs: "line one\nline two\n", state: { status: "running" } };
        case "AppCenterRpc.applyContentExtension": return { success: true };
        default: throw new Error(`unexpected RPC ${method}`);
      }
    }
  });
  app.model.isLive = () => app.liveFlag !== false;
  app.initializeCapabilities();app.markCapabilitiesReady();
  return { app, commands: app.applicationContract, model: app.model, calls, records, dom, server };
}
const run = (fixture, id, input = {}) => fixture.commands.execute(id, input);
const read = (fixture, id, input = {}) => fixture.commands.read(id, input).value;
const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };

test("all generated App Center schemas match the actual component's frozen schemas",()=>{
  const {commands}=build();
  const generated=agentSourceSync("apps");
  const app=generated.apps.find(item=>item.id==="org.appmage.AppCenter");
  assert.equal(app.package.name,"app-center");
  assert.deepEqual(app.commandCategories,["app"]);
  for(const kind of ["commands","states"]) for(const live of commands.describe()[kind]) {
    const baked=app[kind].find(item=>item.id===live.id);
    assert.equal(baked?.schemaCoverage,"source-derived",live.id);
    assert.deepEqual(baked.inputSchema,JSON.parse(JSON.stringify(live.inputSchema)),live.id);
  }
});

test("real component teardown disposes its readers and leaves existing UI method names untouched",()=>{
  const {app}=build();
  assert.equal(app.applyContent,OsAppCenterApp.prototype.applyContent,"new command must not shadow the existing button handler");
  assert.equal(app.model.listeners.size,4);
  app.destroy();
  assert.equal(app.model.listeners.size,0);
  assert.throws(()=>app.setView({view:"manage"}),code("CONTRACT_CLOSED"));
});

test("contract describes strict bounded commands and states; elevation and external links are not commands", () => {
  const { commands } = build();
  const description = commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["appcenter.account.open", "appcenter.app.change", "appcenter.app.hidden.set", "appcenter.app.launch", "appcenter.box.create", "appcenter.box.display.enable", "appcenter.boxes.open", "appcenter.container.cli", "appcenter.container.control", "appcenter.container.logs", "appcenter.content.apply", "appcenter.details.close", "appcenter.details.open", "appcenter.filter.set", "appcenter.refresh", "appcenter.repositories.open", "appcenter.repository.add", "appcenter.repository.remove", "appcenter.search.set", "appcenter.task.cancel", "appcenter.tasks.list", "appcenter.updates.automatic.set", "appcenter.updates.install", "appcenter.view.set"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["appcenter.catalog", "appcenter.repositories", "appcenter.state", "appcenter.tasks"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
  assert.ok(!description.commands.some(item => /elevat|unlock|external|clipboard/u.test(item.id)), "the administrator unlock and external links are human-only");
  assert.match(description.commands.find(item => item.id === "appcenter.app.change").description, /DESTRUCTIVE/u);
});

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", () => {
  const { commands } = build();
  const controller = realController();
  const disconnect = commands.connectUi(controller);
  const ids = commands.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => commands.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2);
  disconnect();
  assert.equal(controller.commands.size, 0);
  commands.connectUi(controller);
  commands.destroy();
  assert.equal(controller.commands.size, 0);
});

test("the shared lifecycle registers component fields and human controls still use one executor", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsAppCenterApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("attachApplicationContract("), "common lifecycle discovers component fields");
  assert.ok(source.includes("readAppCenterState = state(") && source.includes("setView = command("));
  assert.ok(!source.includes("registerCommand(") && !/this\.applicationContract\s*=/u.test(source));
  // (a name with a colon after it is a key of a command's sameAction, not a call)
  // the only direct mutation RPCs left in the window are inside submitChange (called by the command); every click goes through runCommand
  for (const method of ["install", "uninstall", "update", "launch", "hideApp", "unhideApp", "addRepository", "removeRepository", "controlContainer", "applyContentExtension"]) {
    const uses = [...source.matchAll(new RegExp(`AppCenterRpc\\.${method}["\`](?!\\s*:)`, "gu"))].length;
    assert.ok(uses <= (["install", "uninstall", "update"].includes(method) ? 1 : 0), `AppCenterRpc.${method} must not be called directly by a handler (found ${uses})`);
  }
  for (const id of ["appcenter.view.set", "appcenter.search.set", "appcenter.filter.set", "appcenter.details.open", "appcenter.app.change", "appcenter.app.launch", "appcenter.app.hidden.set", "appcenter.container.control", "appcenter.container.logs", "appcenter.content.apply", "appcenter.repository.add", "appcenter.repository.remove", "appcenter.repositories.open", "appcenter.refresh"]) assert.ok(source.includes(`"${id}"`), `${id} is used by the window`);
});

test("state is bounded and contains no catalog text; lists are explicit, paged and bounded", () => {
  const fixture = build();
  const state = read(fixture, "appcenter.state");
  assert.equal(state.ready, true);
  assert.equal(state.view, "discover");
  assert.deepEqual(state.counts, { providers: 3, repositories: 1, listed: 6, total: 6, checkingUpdates: false, updates: null, updatesUnchecked: null, installed: null });
  assert.ok(!JSON.stringify(state).includes("Calculator"), "default state never dumps catalog content");
  const page = read(fixture, "appcenter.catalog", { limit: 2, offset: 1 });
  assert.equal(page.total, 6);
  assert.equal(page.rows.length, 2);
  assert.equal(page.truncated, true);
  assert.deepEqual(Object.keys(page.rows[0]).sort(), ["builtIn", "canInstall", "canLaunch", "canRemove", "categories", "contentType", "hidden", "id", "installed", "name", "provider", "running", "runtimeType", "task", "updateAvailable", "version"]);
  assert.equal(read(fixture, "appcenter.catalog", { query: "chat" }).rows[0].id, "org.example.Chat");
  assert.throws(() => fixture.commands.read("appcenter.catalog", { limit: 101 }), code("INVALID_COMMAND_INPUT"));
  const many = build({ apps: Array.from({ length: 300 }, (_unused, index) => ({ provider: "flatpak", id: `app-${index}`, name: "x".repeat(500), installed: false, contentType: "app" })) });
  assert.equal(read(many, "appcenter.catalog", { limit: 100 }).rows.length, 100);
  assert.equal(read(many, "appcenter.catalog", { limit: 1 }).rows[0].name.length, 128);
});

test("view, search and filters change the window and are verified against what it shows; unknown values are refused", async () => {
  const fixture = build();
  assert.equal((await run(fixture, "appcenter.view.set", { view: "manage" })).verification.passed, true);
  assert.equal(read(fixture, "appcenter.state").counts.updates, 1);
  await assert.rejects(run(fixture, "appcenter.view.set", { view: "settings" }), code("INVALID_COMMAND_INPUT"));
  assert.equal((await run(fixture, "appcenter.search.set", { query: "chat" })).verification.passed, true);
  assert.equal(read(fixture, "appcenter.state").filters.query, "chat");
  assert.equal(fixture.dom.search.value, "chat");
  await assert.rejects(run(fixture, "appcenter.filter.set", { contentType: "theme" }), code("CONTROL_NOT_ACTIONABLE"), "the content type filter exists only in Discover");
  await run(fixture, "appcenter.view.set", { view: "discover" });
  assert.equal((await run(fixture, "appcenter.filter.set", { category: "office", contentType: "app" })).verification.passed, true);
  assert.deepEqual([fixture.app.discoverCategory, fixture.app.discoverContentType], ["office", "app"]);
  await assert.rejects(run(fixture, "appcenter.filter.set", { category: "no-such-category" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "appcenter.filter.set", { category: "no-such-category" }), /category must be one of: \S+/u, "the refusal names what can be chosen");
  assert.equal(fixture.app.discoverCategory, "office", "a rejected filter changes nothing");
  assert.equal((await run(fixture, "appcenter.refresh")).verification.passed, true);
});

test("details open exactly one listed application and close; unknown or unlisted applications are refused", async () => {
  const fixture = build();
  const opened = await run(fixture, "appcenter.details.open", { provider: "flatpak", id: "org.example.Notes" });
  assert.equal(opened.verification.passed, true);
  assert.equal(read(fixture, "appcenter.state").detail.open, true);
  assert.equal((await run(fixture, "appcenter.details.close")).verification.passed, true);
  await assert.rejects(run(fixture, "appcenter.details.close"), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "appcenter.details.open", { provider: "flatpak", id: "ghost" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "appcenter.details.open", { provider: "appmage", id: "org.example.Notes" }), code("TARGET_NOT_FOUND"), "a matching id under another provider is a different application");
  assert.equal((await run(fixture, "appcenter.repositories.open")).verification.passed, true);
  assert.equal(read(fixture, "appcenter.state").repositoriesOpen, true);
});

test("install, uninstall and update need confirm, a matching state, no running task, and (for subsystems) a human unlock; success is only task admission", async () => {
  const fixture = build();
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  assert.ok(!fixture.calls.some(([method]) => /install|uninstall|update/u.test(method)), "nothing reached the service");
  const installed = await run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes", confirm: true });
  assert.equal(installed.verification.passed, true);
  assert.match(installed.result.taskId, /^task-/u);
  assert.equal(installed.verification.evidence.status, "pending", "admission only: the final state is read from appcenter.tasks and the installed list");
  assert.ok(fixture.app.pendingAppOperations.has("flatpak:org.example.Notes"), "the card shows the operation immediately");
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "a running task for the application blocks a second one");
  assert.equal(read(fixture, "appcenter.tasks").tasks.length, 1);
  const listed = await run(fixture, "appcenter.tasks.list");
  assert.equal(listed.verification.passed, true, "every listed task is known to the task service");
  assert.equal(listed.result.tasks.length, 1);
  fixture.app.activeTasks.push({ id: "phantom", appId: "x", status: "running" });
  await assert.rejects(run(fixture, "appcenter.tasks.list"), code("VERIFICATION_FAILED"), "a task the service does not know is not reported as verified");
  fixture.app.activeTasks.pop();
  assert.equal(read(fixture, "appcenter.catalog", { query: "notes" }).rows[0].task.status, "pending");
  // state mismatches
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Chat", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "already installed");
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "uninstall", provider: "appmage", id: "org.appmage.Calculator", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "built-in apps cannot be removed");
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "update", provider: "flatpak", id: "org.example.Notes", confirm: true }), anyOf("CONTROL_NOT_ACTIONABLE"), "no update available (and a task is running)");
  await assert.rejects(run(fixture, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "ghost", confirm: true }), code("TARGET_NOT_FOUND"));
  const update = await run(fixture, "appcenter.app.change", { operation: "update", provider: "flatpak", id: "org.example.Chat", confirm: true });
  assert.equal(update.verification.passed, true);
  const uninstall = await run(build({ apps: fixture.records }), "appcenter.app.change", { operation: "uninstall", provider: "flatpak", id: "org.example.Chat", confirm: true });
  assert.equal(uninstall.verification.passed, true);
});

const anyOf = (...expected) => error => expected.includes(error.code);

test("subsystems fail closed without the human unlock, never prompt, and use the held token when it exists", async () => {
  const locked = build();
  await assert.rejects(run(locked, "appcenter.app.change", { operation: "install", provider: "subsystem", id: "extension", confirm: true }), code("ELEVATION_REQUIRED"));
  assert.ok(!locked.calls.some(([method]) => method === "AppCenterRpc.install"), "no request reached the service without the unlock");
  const unlocked = build({ elevated: true });
  const done = await run(unlocked, "appcenter.app.change", { operation: "install", provider: "subsystem", id: "extension", confirm: true });
  assert.equal(done.verification.passed, true);
  const call = unlocked.calls.find(([method]) => method === "AppCenterRpc.install");
  assert.equal(call[2].elevationToken, "token", "the token the human obtained is the one used");
});

test("a task the service does not list, or a rejected submit, is a failed command and leaves the card usable", async () => {
  const dropped = build({ dropTasks: true });
  await assert.rejects(run(dropped, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes", confirm: true }), code("VERIFICATION_FAILED"));
  const rejected = build({ rpcOverrides: { "AppCenterRpc.install": async () => { throw Object.assign(new Error("repository unavailable"), { code: "REPO_DOWN" }); } } });
  await assert.rejects(run(rejected, "appcenter.app.change", { operation: "install", provider: "flatpak", id: "org.example.Notes", confirm: true }), /repository unavailable/u);
  assert.equal(rejected.app.pendingAppOperations.has("flatpak:org.example.Notes"), false, "the pending flag is cleared so the button works again");
});

test("launch is verified by a window; hide is verified by the reloaded record; neither works on an unlisted or unsuitable application", async () => {
  const fixture = build();
  const launched = await run(fixture, "appcenter.app.launch", { provider: "appmage", id: "org.appmage.Calculator" });
  assert.equal(launched.verification.passed, true);
  await assert.rejects(run(fixture, "appcenter.app.launch", { provider: "flatpak", id: "org.example.Notes" }), code("CONTROL_NOT_ACTIONABLE"), "not installed");
  await assert.rejects(run(fixture, "appcenter.app.launch", { provider: "appmage", id: "theme-dark" }), code("CONTROL_NOT_ACTIONABLE"), "content that is not an app");
  const hide = await run(fixture, "appcenter.app.hidden.set", { provider: "flatpak", id: "org.example.Notes", hidden: true });
  assert.equal(hide.verification.passed, true);
  assert.equal(read(fixture, "appcenter.catalog", { query: "notes" }).rows[0].hidden, true);
  assert.equal((await run(fixture, "appcenter.app.hidden.set", { provider: "flatpak", id: "org.example.Notes", hidden: false })).verification.passed, true);
  const silent = build({ rpcOverrides: { "DesktopWindowRpc.listWindows": async () => [] } });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const attempt = run(silent, "appcenter.app.launch", { provider: "appmage", id: "org.appmage.Calculator" });
    const settled = attempt.then(() => "resolved", error => error.code);
    for (let elapsed = 0; elapsed < 7000; elapsed += 250) { mock.timers.tick(250); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(await settled, "VERIFICATION_FAILED", "a launch with no window is not a success");
  } finally { mock.timers.reset(); }
});

test("repositories: https only (http for this computer alone), valid ids, known formats; add and remove are verified against the service and need confirm", async () => {
  const fixture = build();
  const add = input => run(fixture, "appcenter.repository.add", { provider: "flatpak", id: "fixture-repo", url: "https://example.invalid/repo", confirm: true, ...input });
  await assert.rejects(add({ confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(add({ url: "ftp://example.invalid/repo" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(add({ url: "https://user:secret@example.invalid/repo" }), code("INVALID_COMMAND_INPUT"));
  for (const bad of ["http://example.invalid/repo", "http://localhost.example.invalid/repo", "http://192.168.1.5/repo", "file://remote.example/repo", "file:///repo/../etc", "file:///repo/./x", "file:///repo?x=1", "file:///repo#frag", "file:relative/path", "file:///a%2fb", "file:///repo/%2e%2e/etc", "https://", `https://example.invalid/${"a".repeat(600)}`, "https://exa mple.invalid/x", "javascript:alert(1)"]) await assert.rejects(add({ url: bad }), code("INVALID_COMMAND_INPUT"), bad);
  assert.ok(!fixture.calls.some(([method]) => method === "AppCenterRpc.addRepository"), "no invalid url reached the service");
  await assert.rejects(add({ id: "bad id!" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(add({ provider: "no-such-format" }), code("TARGET_NOT_FOUND"));
  assert.ok(!fixture.calls.some(([method]) => method === "AppCenterRpc.addRepository"), "nothing invalid reached the service");
  for (const good of ["http://127.0.0.1:8080/repo", "http://localhost/repo", "file:///srv/appmage/repo", "file://localhost/srv/appmage/repo"]) assert.equal((await add({ id: "local-repo", url: good })).verification.passed, true, good);
  assert.equal(fixture.calls.filter(([method]) => method === "AppCenterRpc.addRepository").at(-1)[1].url, "file://localhost/srv/appmage/repo", "the url is passed to the service exactly as given");
  assert.equal((await add({})).verification.passed, true);
  assert.equal(read(fixture, "appcenter.repositories").repositories.some(repo => repo.id === "fixture-repo"), true);
  await assert.rejects(run(fixture, "appcenter.repository.remove", { provider: "flatpak", id: "ghost", confirm: true }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "appcenter.repository.remove", { provider: "flatpak", id: "fixture-repo", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await run(fixture, "appcenter.repository.remove", { provider: "flatpak", id: "fixture-repo", confirm: true })).verification.passed, true);
  assert.equal(read(fixture, "appcenter.repositories").repositories.some(repo => repo.id === "fixture-repo"), false);
});

test("containers and content extensions: state must match the action, confirm is required, logs are bounded", async () => {
  const fixture = build();
  await assert.rejects(run(fixture, "appcenter.container.control", { id: "nextcloud", action: "start", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "already running");
  await assert.rejects(run(fixture, "appcenter.container.control", { id: "nextcloud", action: "stop", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "appcenter.container.control", { id: "ghost", action: "stop", confirm: true }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "appcenter.container.control", { id: "nextcloud", action: "restart", confirm: true }), code("INVALID_COMMAND_INPUT"));
  const stopped = await run(fixture, "appcenter.container.control", { id: "nextcloud", action: "stop", confirm: true });
  assert.equal(stopped.verification.passed, true, "the container record was re-read from the service");
  await assert.rejects(run(fixture, "appcenter.container.cli", { id: "nextcloud" }), code("CONTROL_NOT_ACTIONABLE"), "it has no command line of its own");
  const logs = await run(fixture, "appcenter.container.logs", { id: "nextcloud" });
  assert.equal(logs.result.output, "line one\nline two\n");
  assert.equal(logs.result.status, "running");
  const huge = build({ rpcOverrides: { "AppCenterRpc.getContainerLogs": async () => ({ logs: "x".repeat(100000), state: { status: "running" } }) } });
  const bounded = await run(huge, "appcenter.container.logs", { id: "nextcloud", tail: 2000 });
  assert.equal(bounded.result.output.length, 30000);
  assert.equal(bounded.result.truncated, true);
  await assert.rejects(run(fixture, "appcenter.container.logs", { id: "org.example.Notes" }), anyOf("TARGET_NOT_FOUND", "CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "appcenter.content.apply", { id: "theme-dark", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "appcenter.content.apply", { id: "org.example.Notes", confirm: true }), anyOf("CONTROL_NOT_ACTIONABLE"), "not a content extension");
  const applied = await run(fixture, "appcenter.content.apply", { id: "theme-dark", confirm: true });
  assert.equal(applied.verification.supported, false, "applying cannot be independently confirmed, and says so");
});

test("lifecycle: a replaced or closed window is stale, an unready one is not ready, subscriptions are released", async () => {
  const fixture = build();
  fixture.app.liveFlag = false;
  await assert.rejects(run(fixture, "appcenter.view.set", { view: "manage" }), anyOf("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  assert.equal(read(fixture, "appcenter.state").ready, false);
  const closed = build();
  closed.app.destroyed = true;
  await assert.rejects(run(closed, "appcenter.refresh"), anyOf("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  const live = build();
  const base = live.commands.sequence;
  await run(live, "appcenter.view.set", { view: "manage" });
  assert.ok(live.commands.sequence > base, "a view change is published to state subscribers");
  assert.ok(live.model.listeners.size > 0, "the contract subscribes to the domain");
  live.commands.destroy();
  assert.equal(live.model.listeners.size, 0);
});

test("human queue: actions that arrive while a command holds the contract for more than 3 s wait their turn instead of being dropped", async () => {
  const fixture = build();
  const { app } = fixture;
  Object.assign(app, { _humanQueue: undefined });
  const originalRefresh = app.refresh.bind(app);
  app.refresh = async () => { await new Promise(resolve => setTimeout(resolve, 5500)); return originalRefresh(); };   // holds the REAL contract busy
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { order.push(id); return execute(id, input); };
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const slow = OsAppCenterApp.prototype.runCommand.call(app, "appcenter.refresh");
    await flush();
    const search = OsAppCenterApp.prototype.runCommand.call(app, "appcenter.search.set", { query: "chat" });
    const view = OsAppCenterApp.prototype.runCommand.call(app, "appcenter.view.set", { view: "manage" });
    for (let elapsed = 0; elapsed < 5000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    assert.deepEqual([...new Set(order)], ["appcenter.refresh"], "nothing else ran while the slow command held the contract, and nothing was dropped yet");
    for (let elapsed = 0; elapsed < 12000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    const [a, b, c] = await Promise.all([slow, search, view]);
    assert.ok(a && b && c, "all three completed");
    assert.deepEqual([...new Set(order)], ["appcenter.refresh", "appcenter.search.set", "appcenter.view.set"]);
    assert.equal(app.view, "manage");
  } finally { mock.timers.reset(); }
});

test("human failures are shown in the status line and returned as null; a closed window drops the action", async () => {
  const fixture = build();
  const { app } = fixture;
  assert.equal(await OsAppCenterApp.prototype.runCommand.call(app, "appcenter.details.open", { provider: "flatpak", id: "ghost" }), null);
  assert.match(fixture.dom.status.textContent, /isn't on the list any more/u);
  app.destroyed = true;
  assert.equal(await OsAppCenterApp.prototype.runCommand.call(app, "appcenter.refresh"), null);
});

test("live scenario: refuses a user's open App Center, owns its window, installs nothing by default, fixture is loopback-only with exact restoration, evidence only after cleanup", async () => {
  const live = await import("../../../../../scripts/test/appcenter-live-contract.mjs");
  assert.deepEqual(live.startPreflight({ windows: [], controllers: [] }), { safe: true, problems: [] });
  assert.match(live.startPreflight({ windows: [{ id: "w" }], controllers: [] }).problems[0], /APP_CENTER_OPEN/u);
  assert.match(live.startPreflight({ windows: [], controllers: [{ appId: "x" }] }).problems[0], /CONTROLLER_CONNECTED/u);
  assert.match(live.startPreflight({ windows: null, controllers: [] }).problems[0], /UNREADABLE_WINDOWS/u);
  const catalog = live.fixtureCatalog("abc");
  assert.deepEqual(catalog.apps.map(item => [item.id, item.contentType]), [["fixture.contract.abc", "widget"]]);
  assert.deepEqual(Object.keys(catalog.apps[0]).sort(), ["categories", "contentType", "description", "id", "name", "version"], "only descriptive fields: no url, command, hook, package or download field");
  assert.ok(!JSON.stringify(catalog).includes("://"), "the synthetic catalog contains no URL");
  assert.match(live.rowSelector('a"b'), /data-app-id="a\\"b"/u);
  assert.match(live.repoRemoveSelector("appmage", "x"), /data-provider="appmage"\]\[data-id="x"/u);
  const read = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const script = read("../../../../../scripts/test/appcenter-live-contract.mjs");
  const wrapper = read("../../../../../scripts/just/test-appcenter-live.sh");
  const app = read("../src/client/components/OsAppCenterApp.js");
  assert.ok(!script.includes("--app-id") && script.includes("windowInstanceId") && script.includes("semanticResult") && script.includes("generation"), "locked to an owned window, generation and the shared result helper");
  assert.ok(script.includes("process.exitCode = 2"), "a user's open App Center is blocked, never passed");
  assert.ok(script.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > script.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  // nothing is installed, removed or updated outside the opt-in fixture block, and only the fixture's own extension id is ever changed
  const outsideFixture = script.slice(0, script.indexOf("if (withFixture) {")) + script.slice(script.indexOf("} else outcomes.push({ id: \"fixture\""));
  assert.ok(!/operation: "(install|update)", provider: "[a-z]+", id: [^,]*, confirm: true \}\)(?!, \/)/u.test(outsideFixture.replace(/rejects\(command\([^\n]*\n/gu, "")), "default mode never submits a change");
  assert.ok(/operation: "install", provider: "appmage", id: extensionId/u.test(script) && /operation: "uninstall", provider: "appmage", id: extensionId/u.test(script), "the fixture changes only its own extension id");
  assert.ok(script.includes('listen(0, "127.0.0.1"') && !/listen\(\d+, "0\.0\.0\.0"/u.test(script), "the catalog is served on loopback only");
  assert.ok(script.includes("repositories not restored exactly") && script.includes("delete the fixture catalog cache file") && script.includes("stop the loopback catalog server"), "snapshot comparison, cache deletion and server shutdown are part of cleanup");
  assert.ok(script.includes("owned.closeApps.includes(CALCULATOR)") && script.includes("restore the hidden flag"), "the Calculator window and the hide flag are restored");
  for (const marker of ["appcenter.view.set", "appcenter.search.set", "ac-category", "ac-list-row", "ac-launch", "ac-hide-app", "ac-repo-form", "ac-repo-remove", "app-details-modal", "ac-card"]) assert.ok(app.includes(marker), `live selector target exists in the window: ${marker}`);
  assert.ok(wrapper.includes("appmage-live-lib.mjs") && wrapper.includes('mode" != "fixture"'), "the wrapper copies the shared helper and validates its argument");
});

test("live qualification never promotes negative-only provider cases to positive jobs",()=>{
  const source=fs.readFileSync(new URL("../../../../../scripts/test/appcenter-live-contract.mjs",import.meta.url),"utf8");
  for(const id of ["update-app","apply-content","control-container","read-container-logs"])
    assert.ok(!source.includes(`covered.add("${id}")`),id);
  assert.ok(source.includes('id:"negative-only-jobs"'));
});

test("startup: the window finishes initializing and is ready BEFORE catalog I/O completes, and says the catalog is loading, then says it is slow", async () => {
  const { OsAppShellBase } = await import("@appmage/app-sdk");
  const originalBase = OsAppShellBase.prototype.initialize;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalWindow = globalThis.window;
  OsAppShellBase.prototype.initialize = async function () {};
  globalThis.requestAnimationFrame = callback => setTimeout(callback, 0);
  globalThis.window = { AppMageLoader: { hide() {} }, AppMageWindow: {} };
  const releaseCatalog = {};
  const fixture = build();
  const { app, dom } = fixture;
  const pending = new Promise(resolve => { releaseCatalog.run = resolve; });
  app.createShell = function () { this.workspaceHost.classList = { add() {} }; };
  app.setMenuModel = () => {};
  app.renderWorkspace = () => {};
  app.updateElevationHeader = () => {};
  app.renderLoadingSkeleton = () => {};
  app.scheduleCatalogRefresh = () => {};
  app.refresh = OsAppCenterApp.prototype.refresh;
  app.loadApps = async () => { app.catalogApplied = true; };
  app.reconcileCatalogTasks = () => {};
  app.renderFilters = () => {};
  app.renderApps = () => {};
  app.rpc = async method => { if (method === "AppCenterRpc.getState") { await pending; return { providers: [], repositories: [] }; } if (method === "AppCenterRpc.browse") return { apps: [], providerErrors: [] }; return []; };
  mock.timers.enable({ apis: ["setTimeout"] });
  let finished = false;
  try {
    const initialized = OsAppCenterApp.prototype.initialize.call(app).then(() => { finished = true; }, error => { finished = error.stack; });
    for (let i = 0; i < 10; i++) { mock.timers.tick(1); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(finished, true, "initialize() returned while the catalog request was still pending");
    assert.match(dom.status.textContent, /Loading catalog/u, `the window explains what it is waiting for (got ${JSON.stringify(dom.status.textContent)}, loaded=${app.catalogLoadedOnce})`);
    mock.timers.tick(9000);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(dom.status.textContent, /slow or unreachable/u, "a slow catalog is named, not hidden behind a loader");
    await initialized;
    releaseCatalog.run();
    for (let i = 0; i < 10; i++) { mock.timers.tick(300); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(app.catalogLoadedOnce, true, "the catalog result is applied when it arrives");
    assert.ok(!/slow or unreachable/u.test(dom.status.textContent), "the slow notice goes away once the catalog answered");
  } finally {
    mock.timers.reset();
    OsAppShellBase.prototype.initialize = originalBase;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.window = originalWindow;
    clearTimeout(app.slowCatalogTimer);
  }
});

test("Title bar: the view switch, search, install queue and account replace the sidebar and tall header, and every item runs an App Center command", async () => {
  const fixture = build({ tasks: [{ id: "t1", appId: "org.example.Notes", status: "running", progress: 40, type: "app-install" }, { id: "t2", appId: "x", status: "completed" }] });
  const { app, commands, calls } = fixture;
  const spec = OsAppCenterApp.prototype.titlebarSpec.call(app);
  const items = [...(spec.leading || []), ...(spec.center ? [spec.center] : []), ...(spec.trailing || [])];
  const bound = items.flatMap(item => [item.command, ...(item.items || []).map(entry => entry.command)]).filter(Boolean);
  assert.deepEqual([...new Set(bound)].sort(), ["appcenter.account.open", "appcenter.search.set", "appcenter.tasks.list", "appcenter.view.set"]);
  for (const id of bound) assert.ok(commands.commands.get(id), `${id} is an App Center command`);
  const human = items.flatMap(item => item.items || []).filter(entry => entry.humanOnly);
  assert.deepEqual(human.map(entry => entry.id), ["appcenter.unlock"], "only the administrator unlock is human-only, and it is not a command");
  const view = spec.leading.find(item => item.kind === "segmented");
  assert.deepEqual(view.options.map(option => [option.value, option.label]), [["discover", "Discover"], ["manage", "Library"], ["creations", "My creations"]], "Manage is shown as Library; the command value stays manage");
  assert.equal(view.value(), "discover");
  const queue = spec.trailing.find(item => item.id === "appcenter.queue");
  assert.equal(queue.badge(), 1, "the badge counts the active install tasks");
  assert.equal(queue.hidden(), false);
  app.activeTasks = [];
  assert.equal(queue.hidden(), true, "the badge disappears when the queue is empty");
  assert.equal(spec.center.kind, "search");
  app.view = "creations";
  assert.equal(spec.center.hidden(), true, "My creations has no search");
  await assert.rejects(run(fixture, "appcenter.search.set", { query: "x" }), code("CONTROL_NOT_ACTIONABLE"));
  app.view = "discover";
  assert.equal(spec.trailing.find(item => item.kind === "account").avatar().name, "Not signed in");
  app.account = { signedIn: true, email: "kb@example.invalid", publisher: { displayName: "Kai B" } };
  assert.equal(spec.trailing.find(item => item.kind === "account").avatar().initials, "KB");
  const source = OsAppCenterApp.prototype.renderWorkspace.toString();
  assert.ok(!/ac-sidebar|ac-header|ac-nav|ac-search/u.test(source) && source.includes("ac-filterbar"), "no sidebar, tall header or in-page search: one slim filter row");
});

test("Appcenter.account.open opens Settings > AppMage Account", async () => {
  const fixture = build({ rpcOverrides: { "DesktopAppRegistryRpc.launchApp": params => ({ launched: params.id }) } });
  const outcome = await run(fixture, "appcenter.account.open");
  assert.deepEqual(outcome.result, { opened: "org.appmage.Settings", tab: "appmage-account" });
  assert.deepEqual(fixture.calls.find(([method]) => method === "DesktopAppRegistryRpc.launchApp")[1], { id: "org.appmage.Settings", tab: "appmage-account" });
});

test("download progress shows observed bytes, unknown totals and setup have no percentage", () => {
  const { app } = build();
  const task = { type: "app-install", status: "running", phase: "download", progress: 50,
    metadata: { totalBytes: 1048576, downloadedBytes: 524288 } };
  assert.match(app.taskProgressActions(task), /Downloading \(50%\) · 0.5 \/ 1.0 MiB/);
  task.metadata.runtimeTransfer = true;
  assert.match(app.taskProgressActions(task), /Downloading runtime \(50%\) · 0.5 \/ 1.0 MiB/);
  task.metadata = { totalBytes: 26006, downloadedBytes: 13003 };
  assert.match(app.taskProgressActions(task), /12.7 \/ 25.4 KiB/);
  task.metadata = { indeterminate: true, downloadedBytes: 524288 };
  assert.doesNotMatch(app.taskProgressActions(task), /50%|value="/);
  task.phase = "setup";
  assert.doesNotMatch(app.taskProgressActions(task), /MiB|value="/);
  task.status = "paused";
  assert.match(app.taskProgressActions(task), /Paused/);
  task.status = "pending";
  assert.match(app.taskProgressActions(task), /Queued/);
  assert.doesNotMatch(app.taskProgressActions(task, true), /value="/);
});

test("the Box preview distinguishes unknown transfer size, peak space and project access", () => {
  const { app } = build();
  const rows = app.boxPlanRows({
    box: { name: "tools", access: { network: true, terminal: true, project: { id: "demo", path: "/project" } } },
    capacity: { volumes: [{ required: 1048576 }, { required: 2097152 }], additional: 5242880 }
  });
  const values = Object.fromEntries(rows);
  assert.equal(values["App download"], "Unknown");
  assert.equal(values["Space required during installation"], "3 MiB");
  assert.equal(values["Available memory required"], "5 MiB");
  assert.equal(values["Read-only project for all apps"], "demo · /project");
  assert.equal(values.Permissions, "Network · Terminal");
});

test("failed updates and cancelled removal keep the installed application's capabilities", () => {
  const { app } = build();
  const chat = app.apps.find(item => item.id === "org.example.Chat");
  for (const status of ["cancelled", "failed"]) {
    app.patchCatalogTaskState({ status, appId: chat.id, providerId: chat.provider, type: "app-update" });
    const current = app.apps.find(item => item.id === chat.id);
    assert.equal(current.installed, true);
    assert.deepEqual(current.capabilities, chat.capabilities);
  }
});

test("completed tasks cannot override provider permissions or match another format", () => {
  const { app } = build();
  const record = { provider: "cli", id: "same", installed: false, capabilities: { install: false } };
  app.apps = [record, { ...record, provider: "flatpak" }];
  const done = { appId: record.id, providerId: "cli", status: "completed", type: "app-install" };
  app.patchCatalogTaskState(done);
  assert.equal(app.apps[0].installed, false);
  assert.equal(app.canInstall(app.apps[0]), false);
  assert.doesNotMatch(app.installAction(app.apps[0]), /<button/);
  assert.equal(app.apps[1].taskStatus, undefined);
  const running = { ...done, status: "running" };
  app.activeTasks = [done, running];
  assert.equal(app.taskForApp(record), running);
  assert.equal(app.taskForApp(app.apps[1]), undefined);
});

test("distribution approval shows dependencies, repository, old version and small transfers", () => {
  const { app } = build();
  const rows = app.boxPlanRows({
    box: { name: "work", access: { terminal: true } },
    capacity: { volumes: [{ required: 524288 }], additional: 1048576 }, downloadBytes: 2048,
    transaction: { changes: [{ name: "dep", previous: "1", version: "2", repository: "core", downloadBytes: 1024 }],
      removals: [{ name: "old", version: "3" }] }
  });
  const values = Object.fromEntries(rows);
  assert.equal(values["App download"], "2 KiB");
  assert.equal(values.dep, "1 → 2 · 1 KiB · core");
  assert.equal(values.old, "3 → Remove");
});

test("a provider completion from another surface refreshes inventory once without guessing installed state", async () => {
  const app = appCenterComponent();
  const start = Date.now();
  const running = { id: "external", appId: "demo", type: "app-uninstall", providerId: "cli", status: "running" };
  const done = { ...running, status: "completed", endTime: start + 1 };
  let reads = 0;
  Object.assign(app, {
    taskWatchStartedAt: start, activeTasks: [running], destroyed: false, apps: [{ id: "demo", provider: "cli", installed: true }],
    workspaceHost: { querySelector: () => null }, setStatus() {}, patchTaskPresentations() {}, renderQueue() {},
    rpc: async () => [done],
    async loadApps({ preserve }) {
      assert.equal(preserve, true);
      reads++;
      this.apps = [{ ...this.apps[0], installed: false }];
    }
  });
  app.observeTaskCompletion(running);
  app.observeTaskCompletion({ ...done, endTime: start - 1 });
  app.observeTaskCompletion(done, done);
  assert.ok(!app.taskReconcileTimer);
  app.observeTaskCompletion(done, running);
  const timer = app.taskReconcileTimer;
  assert.ok(timer);
  app.observeTaskCompletion(done, done);
  assert.equal(app.taskReconcileTimer, timer);
  assert.equal(app.apps[0].installed, true);
  clearTimeout(timer);
  await app.reconcileTaskRunner();
  assert.equal(reads, 1);
  assert.equal(app.apps[0].installed, false);
  app.observeTaskCompletion({ ...done, id: "fast-external" });
  assert.notEqual(app.taskReconcileTimer, timer);
  clearTimeout(app.taskReconcileTimer);
});

test("completed external operations cannot expose the previous buttons while the provider is refreshing", async () => {
  const { app, model, records } = build();
  const item = records.find(row => row.id === "org.example.Chat");
  const done = { id: "uninstalled", appId: item.id, type: "app-uninstall", providerId: item.provider, status: "completed" };
  app.activeTasks = [done];
  app.observeTaskCompletion(done, { ...done, status: "running" });
  assert.doesNotMatch(app.catalogActions(item), /<button/);
  await assert.rejects(model.launch(item), code("TARGET_NOT_READY"));
  let resolveRead;
  app.rpc = () => new Promise(resolve => { resolveRead = resolve; });
  app.renderApps = () => {};
  app.catalogRequest = 0;
  const read = OsAppCenterApp.prototype.loadApps.call(app, { preserve: true });
  const later = { ...done, id: "newer", appId: "another" };
  app.observeTaskCompletion(later, { ...later, status: "running" });
  resolveRead({ apps: [], providerErrors: [] });
  await read;
  assert.deepEqual([...app.awaitingInventory], [later.id]);
});

test("re-enabling Display after revocation requires explicit consent", async () => {
  const app = appCenterComponent();
  const configured = [];
  let choice = "cancel", shown = 0;
  app.state = { providers: [{ id: "ubuntu", transactionPlan: true }] };
  app.workspaceHost = { querySelector: () => null, appendChild() {} };
  app.el = () => ({ showModal() { shown++; this.returnValue = choice; this.onclose(); }, remove() {} });
  app.t = app.escape = text => text;
  app.scheduleTaskReconciliation = () => {};
  app.rpc = async (method, args) => {
    if (method === "AppCenterRpc.getAppDetails") return { installed: true, boxId: "abc", packageName: "calc", displayRequest: { boxId: "abc", name: "Ubuntu" } };
    configured.push([method, args]);
    return { taskId: "configure" };
  };
  await app.offerDisplay("ubuntu", "calc@abc");
  assert.equal(shown, 1);
  assert.deepEqual(configured, []);
  choice = "allow";
  await app.offerDisplay("ubuntu", "calc@abc");
  await app.offerDisplay("ubuntu", "calc@abc");
  assert.deepEqual(configured, [["MachinesComponentRpc.configureBox", { name: "abc", display: "on" }]]);
  app.destroy();
});

test("access changes refresh only affected catalogues and do not duplicate the local task refresh", () => {
  const app = appCenterComponent();
  const record = { provider: "arch", boxId: "abc", id: "calc@abc" };
  app.apps = { installed: [record] };
  app.workspaceHost = { querySelector: () => ({ dataset: record }) };
  let refreshes = 0, details = 0;
  app.scheduleCatalogRefresh = () => refreshes++;
  app.showAppDetails = async () => { details++; };
  app.contentChanged({ provider: "arch", boxId: "other" });
  app.contentChanged({ provider: "ubuntu", boxId: "abc" });
  app.contentChanged(record);
  app.displayRequests.add("abc");
  app.contentChanged(record);
  assert.deepEqual([refreshes, details], [1, 1]);
  app.destroy();
});

test("Library retains the full package and Box identity from review to update task", async t => {
  const box = "2b038c9a-d2ca-48cd-a597-7c20276c18f4";
  const id = "a".repeat(128) + "@" + box;
  const version = "2." + "1".repeat(60);
  const approved = "e".repeat(64);
  const fixture = build({ view: "manage", apps: [
    { provider: "ubuntu", name: "Long package", id, version, installed: true, updateAvailable: true }
  ] });
  t.after(() => fixture.app.destroy());
  const [row] = read(fixture, "appcenter.catalog", { section: "updates" }).rows;
  assert.equal(row.id, id);
  assert.equal(row.version, version);
  const change = await run(fixture, "appcenter.app.change", {
    operation: "update", provider: row.provider, id: row.id, box, approved, confirm: true
  });
  assert.ok(change.verification.passed);
  const [, params] = fixture.calls.find(([method]) => method === "AppCenterRpc.update");
  assert.deepEqual(params, { provider: "ubuntu", appId: id, box, approved });
  assert.equal(read(fixture, "appcenter.tasks").tasks[0].appId, id);
});

test("Discover refresh keeps the page and focused action by provider and id only within the same query", t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const main = { scrollTop: 4600 };
  const card = { dataset: { provider: "ubuntu", appId: "tree" } };
  const activeElement = { closest: () => card, className: "ac-action primary", dataset: { installed: "false" } };
  const list = { childElementCount: 72, closest: () => main, contains: node => node === activeElement,
    ownerDocument: { activeElement } };
  const grid = { querySelector: () => list };
  const rows = [{ provider: "arch", id: "tree" }, { provider: "ubuntu", id: "tree" }];
  const calls = [];
  const next = { children: rows.map(row => ({ querySelectorAll: () => [
    { ...activeElement, disabled: true, focus: () => assert.fail("disabled action") },
    { ...activeElement, dataset: { installed: "true" }, focus: () => assert.fail("removal action") },
    { ...activeElement, focus: options => calls.push([row.provider, options]) }
  ] })) };
  assert.deepEqual(app.catalogPosition(grid, rows), {});
  const position = app.catalogPosition(grid, rows);
  assert.equal(position.count, 72);
  main.scrollTop = 0;
  position.restore(next);
  assert.equal(main.scrollTop, 4600);
  assert.deepEqual(calls, [["ubuntu", { preventScroll: true }]]);
  app.catalogPosition(grid, rows.slice(0, 1)).restore(next);
  list.ownerDocument.activeElement = null;
  app.catalogPosition(grid, rows).restore(next);
  assert.equal(calls.length, 1);
  app.discoverQuery = "changed";
  assert.deepEqual(app.catalogPosition(grid, rows), {});
});

test("cached discovery offers Box setup separately and never submits an unreviewed package", async t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const calls = [];
  const plan = { box: { profile: "arch", name: "arch", create: true, isDefault: true, access: { display: true } },
    runtimeBytes: 123, capacity: { volumes: [], additional: 42 } };
  const fields = { select: { value: "" }, strong: { textContent: "Confirm Installation" },
    section: { replaceChildren() {}, append() {} }, '[value="install"]': {} };
  const dialog = { querySelector: key => fields[key], showModal() { this.open = true; }, remove() {} };
  const button = { dataset: { id: "tree", provider: "arch" }, classList: { contains: () => false } };
  app.state = { providers: [{ id: "arch", boxTarget: true, transactionPlan: true }] };
  app.el = tag => tag === "dialog" ? dialog : { append() {} };
  app.workspaceHost = { appendChild() {} };
  app.t = app.escape = key => key;
  app.scheduleTaskReconciliation = () => {};
  app.rpc = async (method, input) => {
    if (method === "AppCenterRpc.planInstall") {
      if (input.box) return { ...plan, box: { ...plan.box, create: false, id: input.box },
        executable: true, transaction: { changes: [], removals: [], digest: "a".repeat(64) } };
      return { executable: false, catalogSetup: plan };
    }
    calls.push([method, input]);
    return { taskId: "setup" };
  };
  app.runCommand = () => assert.fail("setup did not approve an install");
  for (const action of ["cancel", "install"]) {
    const result = app.humanChange(button);
    await tick();
    const confirm = fields['[value="install"]'];
    assert.equal(confirm.textContent, "Create a new Box");
    assert.equal(confirm.disabled, false);
    fields.select.value = "named";
    await fields.select.onchange();
    assert.equal(confirm.textContent, "Install");
    assert.equal(fields.strong.textContent, "Confirm Installation");
    fields.select.value = "";
    await fields.select.onchange();
    assert.equal(confirm.textContent, "Create a new Box");
    assert.equal(calls.length, 0);
    dialog.returnValue = action;
    dialog.onclose();
    assert.equal(await result, null);
    assert.equal(button.disabled, false);
  }
  await app.startCatalogSetup("arch");
  assert.deepEqual(calls, [["MachinesComponentRpc.createBox", { profile: "arch" }]]);
  assert.deepEqual(app.boxTasks.get("setup"), { setup: "arch" });
});

test("first-use package discovery shows the provider plan and creates the default only on click", async () => {
  const app = appCenterComponent();
  const calls = [];
  const node = (tag, className, text) => ({ tag, className, text, children: [], isConnected: true,
    append(...children) { this.children.push(...children); } });
  const grid = { replaceChildren(panel) { this.panel = panel; } };
  app.state = { providers: [{ id: "ubuntu", name: "Ubuntu", runtimeType: "ubuntu", boxTarget: true }] };
  app.discoverType = "ubuntu";
  app.el = node;
  app.t = key => key;
  app.renderViewLoading = () => {};
  app.scheduleTaskReconciliation = () => {};
  app.rpc = async (method, input) => { calls.push([method, input]); return { taskId: "create" }; };
  app.renderCatalogSetup(grid, { box: { name: "ubuntu", profile: "ubuntu", isDefault: true, create: true,
    access: { network: true, display: true, terminal: true } }, runtimeBytes: 29793821, capacity: { volumes: [], additional: 123 } });
  assert.match(JSON.stringify(grid.panel), /29 MiB/);
  assert.match(JSON.stringify(grid.panel), /Network · Display · Terminal/);
  assert.equal(calls.length, 0);
  const button = grid.panel.children.at(-1);
  await Promise.all([button.onclick(), button.onclick()]);
  assert.deepEqual(calls, [["MachinesComponentRpc.createBox", { profile: "ubuntu" }]]);
  assert.deepEqual(app.boxTasks.get("create"), { setup: "ubuntu" });
  app.destroy();
});

test("Manage Boxes follows repositories in the menu and targets Machines", async () => {
  const fixture = build({ rpcOverrides: { "DesktopAppRegistryRpc.launchApp": params => ({ launched: params.id }) } });
  const outcome = await run(fixture, "appcenter.boxes.open");
  assert.deepEqual(outcome.result, { opened: "org.appmage.Machines", tab: "boxes" });
  assert.deepEqual(fixture.calls.find(([method]) => method === "DesktopAppRegistryRpc.launchApp")[1], { id: "org.appmage.Machines", tab: "boxes" });
  assert.match(OsAppCenterApp.prototype.initialize.toString(), /"appcenter.repositories.open" },\s*{ labelKey: "Manage Boxes"/);
  assert.doesNotMatch(OsAppCenterApp.prototype.renderWorkspace.toString(), /ac-boxes/);
});

test("rapid filter changes show progress immediately and combine pending selections", async () => {
  const { app } = build();
  const grid = app.workspaceHost.querySelector(".ac-grid");
  const calls = [];
  app.runCommandNow = (id, input) => calls.push([id, input]);
  const done = app.runCommand("appcenter.filter.set", { format: "flatpak" });
  assert.equal(grid["aria-busy"], "true");
  assert.match(grid.innerHTML, /ac-loading-spinner/);
  app.runCommand("appcenter.filter.set", { format: "ubuntu" });
  app.runCommand("appcenter.filter.set", { category: "office" });
  await done;
  assert.deepEqual(calls, [["appcenter.filter.set", { format: "ubuntu", category: "office" }]]);
});

test("catalogue links switch to Discover and only review the exact provider result", async () => {
  const calls = [];
  const app = { state: { providers: [{ id: "windows", runtimeType: "windows-wine", boxTarget: true, available: true }] },
    runCommand: async (...args) => calls.push(args), setLinkedApp() {}, linkProblem: otherwise => otherwise };
  const open = tab => { app.catalogTab = tab; return OsAppCenterApp.prototype.openCatalogTab.call(app); };
  await open("catalog/windows/ubuntu/editor");
  assert.deepEqual(calls, []);
  await open("catalog/windows/windows-wine/editor");
  assert.equal(app.discoverType, "windows-wine");
  assert.equal(app.discoverQuery, "editor");
  assert.deepEqual(calls, [["appcenter.view.set", { view: "discover" }], ["appcenter.details.open", { provider: "windows", id: "editor" }]]);
});

test("a link to an app that needs no Box shows its page too, and installs nothing", async () => {
  const calls = [];
  const app = { state: { providers: [{ id: "flatpak", runtimeType: "flatpak", available: true }] }, runCommand: async (...args) => calls.push(args), setLinkedApp() {}, catalogTab: "catalog/flatpak/flatpak/org.libreoffice.LibreOffice" };
  await OsAppCenterApp.prototype.openCatalogTab.call(app);
  assert.deepEqual(calls, [["appcenter.view.set", { view: "discover" }], ["appcenter.details.open", { provider: "flatpak", id: "org.libreoffice.LibreOffice" }]]);
});

const LINK = "catalog/flatpak/flatpak/org.libreoffice.LibreOffice";
/** App Center with this list of sources and this catalogue; what it says above the list is `said()`. */
function linked({ available = true, apps = [], connectivity = { state: "available" }, problem = null } = {}) {
  const { app, dom } = build(), bars = [], opened = [];
  const node = (tag, className, text) => ({ tag, className, textContent: text || "", children: [], listeners: {}, append(...items) { this.children.push(...items); }, setAttribute() {},
    addEventListener(name, run) { this.listeners[name] = run; }, remove() { const at = bars.indexOf(this); if (at >= 0) bars.splice(at, 1); } });
  const query = app.workspaceHost.querySelector.bind(app.workspaceHost), grid = query(".ac-grid");
  grid.before = bar => bars.push(bar);
  app.workspaceHost.querySelector = selector => selector === ".ac-linked-app" ? bars[0] || null : query(selector);
  Object.assign(app, { el: node, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key] ?? ""), connectivityState: connectivity, catalogProblem: problem, networkAnswer: null,
    state: { providers: [{ id: "flatpak", runtimeType: "flatpak", available }] }, apps });
  app.runCommand = async (id, input) => { opened.push([id, input]); return { id }; };
  app.catalogTab = LINK;
  return { app, opened, bars, said: () => bars[0]?.children[0].textContent || null, press: label => bars[0].children.find(item => item.textContent === label).listeners.click() };
}

for (const [name, options, problem, words] of [
  ["its source isn't ready", { available: false }, "source-unavailable", /LibreOffice can't be installed right now: .*not ready on this computer/u],
  ["the computer is offline", { available: false, connectivity: { state: "unavailable" } }, "offline", /LibreOffice can't be installed right now\. You're offline/u],
  ["the network asks to sign in", { connectivity: { state: "blocked" } }, "network-sign-in", /LibreOffice can't be installed right now\. This network needs you to sign in/u],
  ["the catalogue doesn't know it", {}, "unknown", /App Center doesn't find LibreOffice/u]
]) {
  test(`a linked app that can't be shown because ${name}: it is named, with the reason, for the person and the Assistant`, async () => {
    const { app, opened, said, press } = linked(options);
    await app.openCatalogTab();
    assert.match(said(), words);
    assert.equal(app.model.snapshot().linkedApp.problem, problem);
    assert.match(app.model.snapshot().linkedApp.reason, words);
    assert.equal(opened.some(([id]) => id === "appcenter.details.open"), false);
    app.state.providers[0].available = true; app.connectivityState = { state: "available" };
    app.apps = [{ id: "org.libreoffice.LibreOffice", provider: "flatpak", name: "LibreOffice" }];
    await press("Try again");
    assert.deepEqual([said(), app.model.snapshot().linkedApp, opened.at(-1)], [null, null, ["appcenter.details.open", { provider: "flatpak", id: "org.libreoffice.LibreOffice" }]]);
  });
}

test("Close takes the notice about a linked app away", async () => {
  const { app, said, press } = linked({ available: false });
  await app.openCatalogTab();
  press("Close");
  assert.deepEqual([said(), app.linkedApp], [null, null]);
});

test("leaving a slow package filter releases navigation and ignores the late result", async () => {
  const { app, dom } = build();
  let finish, started, reads = 0;
  const firstRead = new Promise(resolve => { started = resolve; });
  app.state.providers.push({ id: "ubuntu", runtimeType: "ubuntu", explicitCatalog: true });
  dom.selects[".ac-format-select"].options.push({ value: "ubuntu" });
  app.loadApps = OsAppCenterApp.prototype.loadApps;
  app.renderApps = app.reconcileCatalogTasks = () => {};
  app.rpc = async (method, options) => {
    assert.equal(method, "AppCenterRpc.browse");
    reads++;
    if (options.type === "ubuntu") return new Promise(resolve => { finish = resolve; started(); });
    return { apps: [{ id: "current", provider: "flatpak" }] };
  };
  const slow = app.runCommand("appcenter.filter.set", { format: "ubuntu" });
  await firstRead;
  assert.equal(typeof finish, "function");
  assert.match(dom.grid.innerHTML, /Loading package list/);
  const stage = dom.selects[".ac-loading-panel span:last-child"] = {};
  app.contentChanged({ catalog: "ubuntu", phase: "download" });
  assert.match(stage.textContent, /Downloading package list/);
  app.contentChanged({ catalog: "ubuntu", phase: "index" });
  assert.match(stage.textContent, /Preparing package list/);
  await app.runCommand("appcenter.filter.set", { format: "flatpak" });
  assert.equal(reads, 2);
  assert.equal(app.apps[0].id, "current");
  assert.equal(app.busy, false);
  finish({ apps: [{ id: "late" }] });
  await slow;
  await tick(1);
  assert.equal(app.apps[0].id, "current");
  let scheduled = 0;
  app.scheduleCatalogRefresh = () => scheduled++;
  app.contentChanged({ catalog: "ubuntu" });
  assert.equal(scheduled, 0);
  app.discoverType = "ubuntu";
  app.contentChanged({ catalog: "ubuntu" });
  assert.equal(scheduled, 1);
});

test("catalog details keep the clicked provider for duplicate IDs in Discover and Manage", () => {
  const app = appCenterComponent();
  const records = ["ubuntu", "arch"].map(provider => ({ provider, id: "galculator" }));
  const calls = [];
  app.runCommand = (...args) => calls.push(args);
  let click;
  app.wireCatalogDetails({ addEventListener: (_, listener) => { click = listener; } });
  for (const apps of [records, { updates: [records[0]], installed: records }]) {
    app.apps = apps;
    click({ target: { closest: selector => selector === "[data-app-id]" ? { dataset: { provider: "arch", appId: "galculator" } } : null } });
  }
  assert.deepEqual(calls, [1, 2].map(() => ["appcenter.details.open", { provider: "arch", id: "galculator" }]));
});

test("a delegated launch must observe the returned window, even when the browser is already open", async () => {
  let checks = 0;
  const fixture = build({
    apps: [{ provider: "oci", id: "site", name: "Site", installed: true, contentType: "container", running: true, capabilities: { launch: true } }],
    rpcOverrides: {
      "AppCenterRpc.launch": async () => ({ windowAppId: "browser", windowInstanceId: "new" }),
      "DesktopWindowRpc.listWindows": async () => [
        { appId: "browser", windowInstanceId: "old" },
        { appId: "other", windowInstanceId: "new" },
        ...(++checks === 2 ? [{ appId: "browser", windowInstanceId: "new" }] : [])
      ]
    }
  });
  const launched = await run(fixture, "appcenter.app.launch", { provider: "oci", id: "site" });
  assert.equal(launched.verification.passed, true);
  assert.equal(checks, 2);
});

test("a listing's texts stay text in the details view: no attribute, picture or script of their own", async () => {
  const { activeMarkup, HOSTILE } = await import("../../system-ui-server/tests/helpers/untrusted-text.js");
  const { appCenterComponent } = await import("./helpers/app-center-component-fixture.js");
  const app = appCenterComponent(), nodes = [];
  const node = () => { const n = { innerHTML: "", isConnected: true, contains: () => false, remove() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }; nodes.push(n); return n; };
  const quote = `x" onerror="run()" y='`;
  Object.assign(app, { el: node, workspaceHost: { querySelector: () => null, appendChild() {} }, log: { error() {}, warn() {}, info() {} }, t: (s) => s, tKnown: (s) => s,
    rpc: async () => ({ provider: "flatpak", id: quote, name: quote, icon: `https://a.example/${quote}`, description: HOSTILE, screenshots: [`https://a.example/${quote}`] }) });
  // An element whose text is written as a page serialises it: quotes stay as they are.
  const before = globalThis.document;
  globalThis.document = { createElement: () => ({ set textContent(v) { this.innerHTML = String(v).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;"); } }), removeEventListener() {}, addEventListener() {} };
  try { await app.showAppDetails({ provider: "flatpak", id: "a" }).catch(() => {}); } finally { globalThis.document = before; }
  const html = nodes.at(-1).innerHTML;
  assert.match(html, /app-details-modal/u);
  assert.deepEqual(activeMarkup(html, { ours: ["img"] }), []); // the listing's icon and screenshots
  app.destroy();
});

test("the default Box of a format is created only while Discover offers it, with confirm, once", async () => {
  const fixture = build({ rpcOverrides: { "MachinesComponentRpc.createBox": async () => ({ taskId: "box-task" }) } });
  const make = input => run(fixture, "appcenter.box.create", { profile: "ubuntu", confirm: true, ...input });
  fixture.app.renderViewLoading = () => {};
  assert.equal(read(fixture, "appcenter.state").setup, null);
  await assert.rejects(make(), code("CONTROL_NOT_ACTIONABLE"), "not offered");
  fixture.app.catalogSetup = { box: { profile: "ubuntu", create: true, isDefault: true } };
  assert.deepEqual(read(fixture, "appcenter.state").setup, { profile: "ubuntu", active: false });
  await assert.rejects(make({ confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(make({ profile: "arch" }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await make()).result.taskId, "box-task");
  assert.equal(read(fixture, "appcenter.state").setup.active, true);
  await assert.rejects(make(), code("CONTROL_NOT_ACTIONABLE"), "already being created");
  assert.deepEqual(fixture.calls.filter(([method]) => method === "MachinesComponentRpc.createBox").map(call => call[1]), [{ profile: "ubuntu" }]);
});

test("the display of a Box is turned on for a listed package only, by the Box the service names now", async () => {
  const records = [
    { provider: "ubuntu", id: "gimp@1", name: "GIMP", installed: true, contentType: "app", displayRequest: { boxId: "stale", name: "Ubuntu" } },
    { provider: "ubuntu", id: "htop@1", name: "htop", installed: true, contentType: "app" }];
  const details = { "gimp@1": { id: "gimp@1", installed: true, boxId: "box-1", displayRequest: { boxId: "box-1", name: "Ubuntu" } }, "htop@1": { id: "htop@1", installed: true, boxId: "box-1" } };
  const fixture = build({ apps: records, rpcOverrides: { "AppCenterRpc.getAppDetails": async ({ appId }) => details[appId], "MachinesComponentRpc.configureBox": async () => ({ taskId: "display-task" }) } });
  const enable = input => run(fixture, "appcenter.box.display.enable", { provider: "ubuntu", id: "gimp@1", confirm: true, ...input });
  assert.deepEqual(read(fixture, "appcenter.catalog").rows.map(row => row.displayOff), [true, undefined]);
  await assert.rejects(enable({ confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(enable({ id: "htop@1" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(enable({ id: "ghost" }), code("TARGET_NOT_FOUND"));
  assert.ok(!fixture.calls.some(([method]) => method === "MachinesComponentRpc.configureBox"));
  assert.equal((await enable()).result.taskId, "display-task");
  assert.deepEqual(fixture.calls.filter(([method]) => method === "MachinesComponentRpc.configureBox").map(call => call[1]), [{ name: "box-1", display: "on" }]);
  await assert.rejects(enable(), code("CONTROL_NOT_ACTIONABLE"), "already being turned on");
});
