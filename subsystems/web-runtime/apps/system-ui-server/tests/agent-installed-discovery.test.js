import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentInstalledDiscovery } from "../src/server/ai/tools/AgentInstalledDiscovery.js";
import { AgentToolRegistry, NO_APPROVAL_TOOLS, TOOL_PERMISSION_CATEGORY, TOOL_DEFINITIONS } from "../src/server/ai/tools/AgentToolRegistry.js";
import { claimCheck, recordOf } from "../src/server/ai/tools/ClaimCheck.js";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-installed-discovery-"));
  const contractsRoot = path.join(root, "contracts");
  const docsRoot = path.join(root, "docs");
  await Promise.all([mkdir(contractsRoot), mkdir(docsRoot)]);
  const app = { id: "org.appmage.Settings", identity: { name: "Settings" }, launch: { route: "/settings" }, commandCategories: [], coverage: { controls: "partial" } };
  const sources = {
    apps: { apps: [app] },
    cli: { commands: [{ path: "system facts", description: "Read observed OS facts" }] },
    rpc: { methods: [{ id: "SystemRpc.getWifiStatus", description: "Get Wi-Fi status" }] },
    ui: { batches: [] }
  };
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries: [], sources }));
  await writeFile(path.join(docsRoot, "manifest.json"), JSON.stringify({ schemaVersion: 1, topics: [{ id: "agent.desktop", path: "desktop.md", route: "Use app contracts", tokenBudget: 100 }] }));
  await writeFile(path.join(docsRoot, "desktop.md"), "# Desktop\nUse exact live targets.\n");
  return { root, contractsRoot, docsRoot };
}

// One installed file, catalogue.json; finding things is the catalogue's job (find/caps).
test("Assistant reads installed facts, catalogue sources and routed docs", async () => {
  const { contractsRoot, docsRoot } = await fixture();
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot, factsReader: async () => ({ root: { profile: "immutable-erofs" } }) });
  assert.equal((await discovery.run({ operation: "facts" })).root.profile, "immutable-erofs");
  assert.deepEqual((await discovery.readShard("rpc")).methods.map(item => item.id), ["SystemRpc.getWifiStatus"]);
  assert.equal((await discovery.readShard("apps")).apps[0].launch.route, "/settings");
  await assert.rejects(discovery.readShard("secrets"), /./u);
  await assert.rejects(discovery.run({ operation: "contract_search", query: "wifi" }), /./u, "the old contract search is gone");
  assert.deepEqual((await discovery.run({ operation: "docs_list" })).map(item => item.id), ["agent.desktop"]);
  assert.match((await discovery.run({ operation: "docs_get", reference: "agent.desktop" })).content, /exact live targets/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "../../etc/passwd" }), /Unknown agent documentation topic/u);
});

test("a catalogue without sources is refused instead of supplying partial data", async () => {
  const { contractsRoot, docsRoot } = await fixture();
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 1, entries: [] }));
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot });
  await assert.rejects(discovery.readShard("apps"), /Invalid agent catalogue/u);
});

test("Assistant live listing requests shared compact state and reports truncation", async () => {
  const targets = ["a", "b"].map(id => ({ surface: "experience_overlay", controllerInstanceId: id,
    generation: 2, sessionId: id, projectDigest: "digest", entrypoint: "main", currentTabId: null,
    readinessPhase: "ready", commandCount: 4, controlCount: 0 }));
  const discovery = new AgentInstalledDiscovery({ liveController: { surfaces: options => {
    assert.deepEqual(options, { detail: "compact" }); return targets;
  } } });
  const result = await discovery.run({ operation: "live_list", limit: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.targets, [targets[0]]);
});

test("Assistant discovery and semantic UI are separate read/approval tools over shared controller", async () => {
  assert.ok(TOOL_DEFINITIONS.find(item => item.function.name === "os_discover"));
  assert.ok(TOOL_DEFINITIONS.find(item => item.function.name === "os_semantic_ui"));
  assert.equal(NO_APPROVAL_TOOLS.has("os_discover"), true);
  assert.equal(NO_APPROVAL_TOOLS.has("os_semantic_ui"), false);
  assert.equal(TOOL_PERMISSION_CATEGORY.os_semantic_ui, "osCfg");
  const calls = [];
  const controller = { surfaces: () => [], describeTarget: query => ({ ...query, controllerInstanceId: "controller-1", generation: 2 }),
    describeCompactTarget: query => ({ ...query, controllerInstanceId: "controller-1", generation: 2, menus: { revision: 1, coverage: "partial", entryCount: 4 } }),
    executeSemantic: async (target, operation) => { calls.push({ target, operation }); return { ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true } } }] }; } };
  const registry = new AgentToolRegistry({ getService: async name => { assert.equal(name, "UiControllerService"); return controller; } }, {});
  registry.discovery = new AgentInstalledDiscovery({ factsReader: async () => ({}), liveController: controller });
  const target = (await registry.execute("os_discover", { operation: "live_resolve", target: { surface: "app:settings", appId: "org.appmage.Settings", windowInstanceId: "w1" } }, {})).data;
  assert.equal(target.generation, 2);
  const result = await registry.execute("os_semantic_ui", { target, kind: "control", id: "wifi.enabled", operation: "set", value: true }, {});
  assert.deepEqual({ ok: result.ok, verified: result.verified }, { ok: true, verified: true });
  assert.deepEqual(calls[0].target, { surface: "app:settings", appId: "org.appmage.Settings", windowInstanceId: "w1", controllerInstanceId: "controller-1", generation: 2 });
  assert.equal(calls[0].operation.value, true);
});

test("Assistant refuses semantic success without verifier and rejects non-exact targets", async () => {
  const controller = { executeSemantic: async () => ({ ok: true, results: [{ ok: true, value: { verification: { supported: false } } }] }) };
  const registry = new AgentToolRegistry({ getService: async () => controller }, {});
  const target = { surface: "app:settings", appId: "org.appmage.Settings", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1 };
  const opaqueMenu = await registry.execute("os_semantic_ui", { target, kind: "command", id: "app.menu.invoke", value: "menu-1:0" }, {});
  assert.equal(opaqueMenu.code, "APPROVAL_PREVIEW_UNAVAILABLE");
  const unverified = await registry.execute("os_semantic_ui", { target, kind: "control", id: "wifi.enabled", operation: "set", value: true }, {});
  assert.deepEqual({ ok: unverified.ok, dispatched: unverified.dispatched, code: unverified.code }, { ok: false, dispatched: true, code: "VERIFICATION_UNAVAILABLE" });
  const invalid = await registry.execute("os_semantic_ui", { target: { appId: target.appId }, kind: "control", id: "wifi.enabled" }, {});
  assert.equal(invalid.code, "INVALID_TARGET");
  controller.executeSemantic = async () => { throw Object.assign(new Error("Controller replaced"), { code: "STALE_TARGET" }); };
  const stale = await registry.execute("os_semantic_ui", { target, kind: "control", id: "wifi.enabled" }, {});
  assert.equal(stale.code, "STALE_TARGET");
});

test("a change that still goes on is no failure and not done", async () => {
  const contract = new ApplicationContract();
  contract.addFeature({ id: "queue", commands: [{ id: "queue.pause", description: "Pause", inputSchema: { type: "object", additionalProperties: false }, execute: () => ({ finished: false }), verify: () => ({ passed: true, pending: true }) }] });
  let run;
  contract.connectUi({ registerCommand: definition => { if (definition.id === "queue.pause") run = definition; return () => {}; } });
  const outcome = await run.run({}), verdict = run.verify({}, outcome);
  assert.deepEqual([outcome.verification.passed, outcome.verification.pending, verdict], [true, true, { passed: true, pending: true }]);
  const controller = { executeSemantic: async () => ({ ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true, pending: true } } }] }) };
  const registry = new AgentToolRegistry({ getService: async () => controller }, {});
  const target = { surface: "app:print-queue", appId: "org.appmage.PrintQueue", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1 };
  const answer = await registry.execute("os_semantic_ui", { target, kind: "command", id: "print-queue.printer.pause", value: { printer: "office" } }, {});
  assert.equal(answer.ok, true);
  assert.notEqual(answer.verified, true);
  const record = [recordOf("os_semantic_ui", "local-write", answer, "app:print-queue")];
  assert.ok(claimCheck("Done, the printer is paused.", record, { said: "Pause the printer" }), "not done yet");
  assert.equal(claimCheck("Please enter the administrator password in the window; the printer isn't paused until then.", record, { said: "Pause the printer" }), null);
  const elsewhere = [...record, recordOf("os_semantic_ui", "local-write", { ok: true, dispatched: true, verified: true }, "app:media", "playback.muted.set muted")];
  for (const [reply, all] of [
    ["I've paused the printer. Please enter the administrator password if the window asks.", record],
    ["Done, I've paused the printer. You can print again when you want.", record],
    ["I've paused the printer. It won't print until you resume it.", record],
    ["I've paused the printer. It is not printing until you resume it.", record],
    ["I've paused the printer. Two jobs are waiting for you.", record],
    ["I've paused the printer and muted the sound.", elsewhere],
  ]) assert.match(claimCheck(reply, all, { said: "Pause the printer" })?.reason || "", /not live yet/u, reply);
  for (const reply of ["The printer isn't paused until you enter the password.", "The printer won't be paused unless an administrator agrees.", "I've started it; it is waiting for your approval."])
    assert.equal(claimCheck(reply, record, { said: "Pause the printer" }), null, reply);
  assert.equal(claimCheck("I've muted the sound. The printer isn't paused yet: it is waiting for the password.", elsewhere, { said: "Pause the printer and mute the sound" }), null);
});

test("Assistant menu approval binds a server-derived live action and fails stale revisions", async () => {
  const target = { surface: "app:terminal", appId: "org.appmage.Terminal", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 2 };
  const live = { ...target, menus: { revision: 4, entries: [{ token: "menu-4:0.1", name: "New Tab", path: ["File", "New Tab"], visible: true, enabled: true }] } };
  let dispatched = 0;
  const controller = { describeTarget: () => live, executeSemantic: async () => {
    dispatched += 1;
    return { ok: true, results: [{ ok: true, value: { verification: { supported: false } } }] };
  } };
  const registry = new AgentToolRegistry({ getService: async () => controller }, {});
  const proposed = { target, kind: "command", id: "app.menu.invoke", value: "menu-4:0.1" };
  assert.equal((await registry.execute("os_semantic_ui", { ...proposed, menuApproval: { name: "Forged" } }, {})).code, "INVALID_CALL", "a preview is made by the server, never given");
  assert.equal((await registry.execute("os_semantic_ui", proposed, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  const prepared = await registry.prepareMenuApproval(proposed);
  assert.equal(prepared.menuApproval.name, "New Tab");
  assert.match(registry.describeAction("os_semantic_ui", prepared), /File > New Tab.*menu revision 4/u);
  const result = await registry.execute("os_semantic_ui", prepared, {});
  assert.deepEqual({ code: result.code, dispatched: result.dispatched }, { code: "VERIFICATION_UNAVAILABLE", dispatched: true });
  assert.equal(dispatched, 1);
  assert.equal((await registry.execute("os_semantic_ui", prepared, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  const stale = await registry.prepareMenuApproval(proposed);
  live.menus = { revision: 5, entries: [{ ...live.menus.entries[0], token: "menu-5:0.1" }] };
  assert.equal((await registry.execute("os_semantic_ui", stale, {})).code, "STALE_MENU_ITEM");
  assert.equal(dispatched, 1);
});

test("Assistant Writer Save As previews the full destination and cannot reuse approval", async () => {
  const target = { surface: "app:office", appId: "org.appmage.Office", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 2 };
  const destination = "/home/user/Documents/new-draft.docx";
  const live = { ...target, commands: [{ id: "office.writer.save-docx-as", visible: true, enabled: true }] };
  let dispatched = 0;
  const controller = { describeTarget: () => live, executeSemantic: async () => {
    dispatched += 1;
    return { ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true } } }] };
  } };
  const registry = new AgentToolRegistry({ getService: async () => controller }, {});
  const proposed = { target, kind: "command", id: "office.writer.save-docx-as", value: destination };
  assert.equal((await registry.execute("os_semantic_ui", proposed, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  const prepared = await registry.prepareOfficeSaveAsApproval(proposed);
  assert.match(registry.describeAction("os_semantic_ui", prepared), /new-draft\.docx.*may replace an existing file/u);
  assert.equal((await registry.execute("os_semantic_ui", prepared, {})).verified, true);
  assert.equal(dispatched, 1);
  assert.equal((await registry.execute("os_semantic_ui", prepared, {})).code, "APPROVAL_PREVIEW_UNAVAILABLE");
  await assert.rejects(registry.prepareOfficeSaveAsApproval({ ...proposed, value: "relative.docx" }), { code: "APPROVAL_PREVIEW_UNAVAILABLE" });
  const stale = await registry.prepareOfficeSaveAsApproval(proposed);
  live.commands = [{ ...live.commands[0], enabled: false }];
  assert.equal((await registry.execute("os_semantic_ui", stale, {})).code, "TARGET_NOT_READY");
  assert.equal(dispatched, 1);
  await assert.rejects(registry.prepareOfficeSaveAsApproval(proposed), { code: "APPROVAL_PREVIEW_UNAVAILABLE" });
});

test("Assistant Writer Save As remains once-only through the actual approval turn", async () => {
  const target = { surface: "app:office", appId: "org.appmage.Office", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 2 };
  const destination = "/home/user/Documents/new-draft.docx";
  const controller = { describeTarget: () => ({ ...target, commands: [{ id: "office.writer.save-docx-as", enabled: true, visible: true }] }),
    executeSemantic: async () => ({ ok: true, results: [{ ok: true, value: { verification: { supported: true, passed: true } } }] }) };
  let turns = 0;
  const loop = new AgentToolLoop({ getService: async () => controller }, { chat: async () => ({ message: ++turns === 1
    ? { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "os_semantic_ui",
      arguments: JSON.stringify({ target, kind: "command", id: "office.writer.save-docx-as", value: destination }) } }] }
    : { role: "assistant", content: "Saved and verified." } }) }, { warn() {}, info() {}, error() {} });
  loop.toolRegistry.discovery.docsTopic = async () => ({ content: "# AppMageOS\nUse observed capabilities." });
  loop.policyByThread.set("office-save-as-approval-test", { osCfg: "auto" });
  const pending = await loop.startTurn({ threadId: "office-save-as-approval-test", config: { provider: "test", model: "small" },
    history: [], homeDir: os.tmpdir() }, "Save a Writer document");
  assert.equal(pending.type, "pendingApproval");
  assert.match(pending.approval.description, /new-draft\.docx.*may replace an existing file/u);
  const outcome = await loop.resumeApproval(pending.approval.id, true, undefined, { persist: true, pattern: "*" });
  assert.equal(outcome.type, "message");
  assert.equal(loop.approvalStore.matches("os_semantic_ui", pending.approval.args), null);
});

test("Assistant tool loop surfaces the bound menu preview before execution", async () => {
  const target = { surface: "app:terminal", appId: "org.appmage.Terminal", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 2 };
  const live = { ...target, menus: { revision: 4, entries: [{ token: "menu-4:0.1", name: "New Tab", path: ["File", "New Tab"], visible: true, enabled: true }] } };
  let dispatched = 0;
  const controller = { describeTarget: () => live, executeSemantic: async () => {
    dispatched += 1;
    return { ok: true, results: [{ ok: true, value: { verification: { supported: false } } }] };
  } };
  let turns = 0;
  const loop = new AgentToolLoop({ getService: async () => controller }, { chat: async () => ({ message: ++turns === 1
    ? { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "os_semantic_ui",
      arguments: JSON.stringify({ target, kind: "command", id: "app.menu.invoke", value: "menu-4:0.1" }) } }] }
    : { role: "assistant", content: "The menu action was dispatched but is not semantically verified." } }) }, { warn() {}, info() {}, error() {} });
  loop.toolRegistry.discovery.docsTopic = async () => ({ content: "# AppMageOS\nUse observed capabilities." });
  loop.policyByThread.set("menu-approval-test", { osCfg: "auto" });
  const pending = await loop.startTurn({ threadId: "menu-approval-test", config: { provider: "test", model: "small" }, history: [], homeDir: os.tmpdir() }, "Create a tab");
  assert.equal(pending.type, "pendingApproval");
  assert.match(pending.approval.description, /File > New Tab.*menu revision 4/u);
  assert.equal(dispatched, 0);
  const outcome = await loop.resumeApproval(pending.approval.id, true, undefined, { persist: true, pattern: "*" });
  assert.equal(outcome.type, "message");
  assert.equal(dispatched, 1);
  assert.equal(loop.approvalStore.matches("os_semantic_ui", pending.approval.args), null);
});

// The turn carries only the profile prompt; guides are read with os docs show.
test("every Assistant turn receives only its profile prompt, never a pasted guide", async () => {
  let seen;
  let reads = 0;
  const loop = new AgentToolLoop({}, { chat: async (_provider, _model, messages) => { seen = messages; return { message: { role: "assistant", content: "Ready" } }; } }, { warn() {}, info() {}, error() {} });
  loop.toolRegistry.discovery.docsTopic = async () => { reads += 1; return { content: "# AppMageOS\nUse observed capabilities.\n" }; };
  const outcome = await loop.startTurn({ threadId: "platform-test", config: { provider: "test", model: "small", systemPrompt: "Be helpful" }, history: [], homeDir: os.tmpdir() }, "Open Settings");
  assert.equal(outcome.type, "message");
  assert.equal(seen[0].content, "Be helpful");
  assert.equal(reads, 0);
});

test("Assistant permission loop applies the existing osCfg approval policy to semantic mutations", () => {
  const loop = new AgentToolLoop({}, {}, { warn() {}, info() {}, error() {} });
  const scope = { threadId: "approval-test", homeDir: os.tmpdir(), extraRoots: new Set() };
  const args = { target: { surface: "app:settings", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1 }, kind: "control", id: "wifi.enabled", operation: "set", value: true };
  loop.policyByThread.set(scope.threadId, { osCfg: "approval" });
  assert.equal(loop._needsApproval("os_semantic_ui", args, scope), true);
  assert.equal(loop._needsApproval("os_discover", { operation: "facts" }, scope), false);
  loop.policyByThread.set(scope.threadId, { osCfg: "auto" });
  assert.equal(loop._needsApproval("os_semantic_ui", args, scope), false);
  assert.equal(loop._needsApproval("os_semantic_ui", { ...args, kind: "command", id: "app.menu.invoke" }, scope), true);
  const saveAs = { ...args, kind: "command", id: "office.writer.save-docx-as", value: "/home/user/new.docx" };
  loop.approvalStore.matches = () => "allow";
  assert.equal(loop._needsApproval("os_semantic_ui", saveAs, scope), true);
});

// A common topic links an app's own guide; the same command opens it.
test("docs show opens an app's installed guide by <app id>/<name>, and nothing outside its docs folder", async () => {
  const { root, contractsRoot, docsRoot } = await fixture();
  const appsRoot = path.join(root, "apps");
  await mkdir(path.join(appsRoot, "studio", "docs"), { recursive: true });
  await writeFile(path.join(appsRoot, "studio", "docs", "workflows.md"), "# Workflows\nWrite the story first.\n");
  const studio = { id: "org.appmage.Studio", package: { name: "studio", source: "subsystems/web-runtime/apps/studio/app.json" } };
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries: [], sources: { apps: { apps: [studio] }, cli: { commands: [] }, rpc: { methods: [] }, ui: { batches: [] } } }));
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot, appsRoot });
  const guide = await discovery.run({ operation: "docs_get", reference: "org.appmage.Studio/workflows" });
  assert.equal(guide.id, "org.appmage.Studio/workflows");
  assert.match(guide.content, /Write the story first/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "org.appmage.Studio/missing" }), /No guide missing/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "org.appmage.Nope/usage" }), /Unknown app guide/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "org.appmage.Studio/../../etc/passwd" }), /Unknown agent documentation topic/u);
});

// 2026-12-11 default VM: the Studio recipe was read as a whole 790-line guide, a part at a time.
test("docs show opens one section of an app guide by #anchor, and names the sections when it is wrong", async () => {
  const { root, contractsRoot, docsRoot } = await fixture();
  const appsRoot = path.join(root, "apps");
  await mkdir(path.join(appsRoot, "studio", "docs"), { recursive: true });
  await writeFile(path.join(appsRoot, "studio", "docs", "usage.md"),
    "# Usage\nIntro.\n\n## A short launch video\nStep one.\n\n```bash\n# not a heading\n```\n\n### Then play it\nPlay.\n\n## Brand kit, captions\nOther.\n");
  const studio = { id: "org.appmage.Studio", package: { name: "studio", source: "subsystems/web-runtime/apps/studio/app.json" } };
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries: [], sources: { apps: { apps: [studio] }, cli: { commands: [] }, rpc: { methods: [] }, ui: { batches: [] } } }));
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot, appsRoot });
  const section = await discovery.run({ operation: "docs_get", reference: "org.appmage.Studio/usage#a-short-launch-video" });
  assert.equal(section.id, "org.appmage.Studio/usage#a-short-launch-video");
  assert.match(section.content, /Step one[\s\S]*not a heading[\s\S]*Then play it/u);
  assert.doesNotMatch(section.content, /Intro|Other/u);
  // The generated user-guide name of the same section is the same section.
  assert.match((await discovery.run({ operation: "docs_get", reference: "guide:user/apps/studio/usage#brand-kit-captions" })).content, /^## Brand kit, captions\nOther\.$/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "org.appmage.Studio/usage#nope" }), /No section #nope[\s\S]*a-short-launch-video, then-play-it, brand-kit-captions/u);
});

test("docs show puts a user guide back together from its catalogue sections", async () => {
  const { contractsRoot, docsRoot } = await fixture();
  const entries = [
    { id: "guide:user/projects/index", kind: "guide", title: "Projects", description: "Keep work together." },
    { id: "guide:user/projects/index#tasks", kind: "guide", title: "Projects: Tasks", description: "Three lanes." },
    { id: "guide:user/projects-old/index", kind: "guide", title: "Other", description: "Not this one." },
  ];
  await writeFile(path.join(contractsRoot, "catalogue.json"), JSON.stringify({ schemaVersion: 2, entries, sources: { apps: { apps: [] }, cli: { commands: [] }, rpc: { methods: [] }, ui: { batches: [] } } }));
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot });
  const guide = await discovery.run({ operation: "docs_get", reference: "guide:user/projects/index" });
  assert.match(guide.content, /Keep work together[\s\S]*Three lanes/u);
  assert.doesNotMatch(guide.content, /Not this one/u);
  assert.match((await discovery.run({ operation: "docs_get", reference: "guide:user/projects/index#tasks" })).content, /Three lanes/u);
  await assert.rejects(discovery.run({ operation: "docs_get", reference: "guide:user/nothing" }), /Unknown guide/u);
});

test("the docs manifest is read once and again only when the file changes", async () => {
  const { docsRoot, contractsRoot } = await fixture();
  const discovery = new AgentInstalledDiscovery({ contractsRoot, docsRoot });
  const first = await discovery.docsManifest();
  assert.equal(await discovery.docsManifest(), first, "same object: not read again");
  const { utimes } = await import("node:fs/promises");
  await writeFile(path.join(docsRoot, "manifest.json"), JSON.stringify({ schemaVersion: 1, topics: [{ id: "agent.new", path: "desktop.md", route: "New", tokenBudget: 100 }] }));
  const later = new Date(Date.now() + 5000);
  await utimes(path.join(docsRoot, "manifest.json"), later, later);
  assert.deepEqual((await discovery.docsManifest()).topics.map((t) => t.id), ["agent.new"]);
});

test("doc references: the repository names an agent tries open what they mean (docs run)", async () => {
  const { normalizeDocRef } = await import("../src/server/ai/catalogue/AgentDocRefs.js");
  const { readFile } = await import("node:fs/promises");
  const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const apps = catalogue.sources.apps.apps;
  // Each of these was sent by the Assistant in a test run and failed with "Unknown topic".
  assert.equal(normalizeDocRef("user/apps/studio/compositions", apps), "org.appmage.Studio/compositions");
  assert.equal(normalizeDocRef("user/apps/studio", apps), "org.appmage.Studio/index");
  assert.equal(normalizeDocRef("user/experiences/index", apps), "guide:user/experiences/index");
  assert.equal(normalizeDocRef("guide:org.appmage.Agent/usage", apps), "org.appmage.Agent/usage");
  assert.equal(normalizeDocRef("project/docs/user/projects/index.md", apps), "guide:user/projects/index");
  // Names that are already right are left alone.
  for (const ref of ["agent.studio", "org.appmage.Studio/workflows", "guide:user/projects/index"]) assert.equal(normalizeDocRef(ref, apps), ref);
});
