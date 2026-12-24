import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAppSyncPlan } from "../lib/app-sync-plan.mjs";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { agentSource, sourcesDocument, CATALOGUE_PATH } from "../lib/agent-catalogue-sources.mjs";
const exec = promisify(execFile);
// `just sync` runs its checks first: 15 s on a free machine, 62 s measured on a hot laptop.
test("SDK subpaths derive only referenced Node/browser exports; unknown exports fail closed", async () => {
  const root = await mkdtemp("/tmp/appmage-sdk-module-plan-");
  const pkg = "subsystems/web-runtime/apps/fixture", sdk = "subsystems/web-runtime/packages/app-sdk";
  const core = "subsystems/web-runtime/apps/system-ui-server";
  const app = { id: "org.example.Fixture", package: { name: "fixture" },
    component: { name: "Fixture", source: `${pkg}/src/client/components/Fixture.js` },
    layout: { source: `${pkg}/src/client/fixture-layout.js` }, launch: { mode: "component" } };
  const files = {
    [app.component.source]: 'import { data } from "@appmage/app-sdk/appearance"; export class Fixture {}',
    [`${pkg}/app.json`]: JSON.stringify({ backend: { mode: "none" } }),
    [app.layout.source]: "export default {};",
    [`${sdk}/package.json`]: JSON.stringify({ exports: {
      "./appearance": { default: "./appearance.js", browser: "./src/client/appearance.js" },
      "./unused": { default: "./unused.js", browser: "./src/client/unused.js" }
    } }),
    [`${sdk}/appearance.js`]: "export const data = {};",
    [`${sdk}/src/client/appearance.js`]: "export const data = {};",
    [CATALOGUE_PATH]: sourcesDocument({ apps: { apps: [app] } })
  };
  try {
    for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
    await mkdir(path.join(root, core), { recursive: true });
    await symlink(path.resolve(core, "node_modules"), path.join(root, core, "node_modules"));
    await exec("git", ["init", "-q", root]);
    await exec("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "fixture"]);
    const plan = await createAppSyncPlan(root, app.id);
    const selected = [...plan.files, ...plan.sharedDependencies].map(row => row.source).filter(source => source.startsWith(sdk));
    assert.deepEqual(selected.sort(), [`${sdk}/appearance.js`, `${sdk}/package.json`, `${sdk}/src/client/appearance.js`].sort());
    await writeFile(path.join(root, app.component.source), 'import "@appmage/app-sdk/unknown"; export class Fixture {}');
    await assert.rejects(createAppSyncPlan(root, app.id), /SDK_EXPORT_NOT_FOUND/);
    await writeFile(path.join(root, sdk, "package.json"), JSON.stringify({ exports: { "./unknown": "../escape.js" } }));
    await assert.rejects(createAppSyncPlan(root, app.id), /SDK_EXPORT_INVALID/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Files package owns its model/children/docs/tests without adopting shared picker, Tasks or filesystem backend", async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.Files", { sharedComponentApi: true });
  const sources = plan.files.map(row => row.source);
  for (const name of ["FilesModel.js", "FilesSearchModel.js", "FilesSchemas.js", "FileBreadcrumbs.js", "FileBrowser.js", "FileSidebar.js", "FilePreviewPanel.js", "FilePropertiesPanel.js", "FileStatusBar.js"])
    assert.ok(sources.some(source => source.startsWith("subsystems/web-runtime/apps/files/") && source.endsWith(`/${name}`)), name);
  assert.ok(sources.some(source => source.endsWith("/files/docs/index.md")));
  assert.ok(sources.some(source => source.endsWith("/files/tests/managed-scope.test.js")));
  assert.equal(plan.coverage.backend, "no-private-backend");
  assert.equal(sources.some(source => /FileManager(?:Service|Rpc)|TaskRunner(?:Service|Rpc)|FilesFeature|FilesCommandRegistry/u.test(source)), false);
  assert.ok(sources.some(source => source.endsWith("/terminal/TerminalPanel.js")), "retains shared embedded shell dependency");
  assert.ok(plan.obsolete.some(row => row.source.endsWith("/components/OsFileManagerApp.js")));
  assert.equal(plan.obsolete.some(row => /FileSelectorDialog|TaskRunnerOverlay|FileManagerService/u.test(row.source)), false);
});
test("Shell package sync derives entrypoints, contributions and exact assets without a launcher registry row", { timeout: 120000 }, async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.DesktopShell", { sharedComponentApi: true });
  const sources = plan.files.map(file => file.source);
  assert.equal(plan.package, "desktop-shell");
  assert.equal(plan.requiresSessionRefresh, true);
  assert.equal(plan.requiresTransientHostRefresh, true);
  const guide = plan.files.find(file => file.source === "project/docs/ai-agent/manifest.json");
  assert.equal(guide.kind, "shared"); assert.equal(guide.destination, "/usr/share/doc/appmage/ai-agent/manifest.json");
  for (const suffix of ["/desktop-layout.js", "/login-layout.js", "/lock-layout.js", "/applets/ClockApplet.js", "/overlays/TaskRunnerOverlay.js", "/widgets/DesktopNotesWidget.js", "/assets/avatar/models/AppMage_Halo.vrm", "/docs/index.md"])
    assert.ok(sources.some(source => source.startsWith("subsystems/web-runtime/apps/desktop-shell/") && source.endsWith(suffix)), suffix);
  assert.ok(plan.files.filter(file => file.source.includes("/desktop-shell/")).every(file => file.kind === "application"));
  assert.ok(plan.files.filter(file => file.source.includes("/app-sdk/")).every(file => file.kind === "shared"));
  assert.equal(plan.obsolete.some(file => file.source.includes("/core/ComponentBase.js") || file.source.includes("/server/services/DesktopWindowService.js")), false);
  assert.ok(plan.obsolete.some(file => file.source.endsWith("/assets/avatar/models/AppMage_Halo.vrm")));
  const calculator = await createAppSyncPlan(process.cwd(), "org.appmage.Calculator", { sharedComponentApi: true });
  assert.ok(calculator.files.filter(file => file.source.includes("/desktop-shell/")).every(file => file.kind === "shared"));
  assert.equal(calculator.obsolete.some(file => file.source.endsWith("/OsDesktopRoot.js") || file.source.endsWith("/TaskRunnerOverlay.js")), false);
  const catalog = await agentSource("apps");
  assert.equal(catalog.apps.some(app => app.id === "org.appmage.DesktopShell"), false);
  await assert.rejects(exec("bash", ["scripts/sync-all.sh", "--instance", "nonexistent-test-instance", "--app", "org.appmage.DesktopShell"],
    { timeout: 100000, maxBuffer: 1024 * 1024 }), error => {
    assert.match(error.stderr, /APP_TRANSIENT_HOST_REFRESH_NOT_ADMITTED/);
    assert.equal(error.stdout.includes("Staging"), false);
    return true;
  });
});
test("Screenshot transient package sync owns real source without a fabricated layout", { timeout: 120000 }, async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.Screenshot", { sharedComponentApi: true });
  const sources = plan.files.map(file => file.source);
  assert.equal(plan.package, "screenshot");
  for (const name of ["ScreenshotTool.js", "ScreenshotModel.js", "ScreenshotSchemas.js", "RecordingSession.js", "RecordingIndicatorApplet.js", "OsSystemOverlay.js", "OsDesktopRoot.js", "OsDesktopPanel.js", "OsDesktopCanvas.js", "DesktopNotesWidget.js", "ComponentBase.js"])
    assert.ok(sources.some(source => source.endsWith(`/${name}`)));
  assert.equal(sources.some(source => /Screenshot(?:Feature|CommandRegistry)|screenshot-layout|[?#]/u.test(source)), false);
  assert.ok(plan.obsolete.some(row => row.source.endsWith("/OsScreenshotOverlay.js")));
  for (const name of ["RecordingModel.js", "RecordingFeature.js", "RecordingIndicatorApplet.js"])
    assert.ok(plan.obsolete.some(row => row.source.endsWith(`/${name}`)), `${name} must use exact reviewed cleanup`);
  assert.equal(plan.obsolete.some(row => row.source.endsWith("/OsDesktopPanel.js")), false, "Shared host is never owned cleanup");
  const ordinary = await createAppSyncPlan(process.cwd(), "org.appmage.Screenshot");
  assert.equal(ordinary.requiresTransientHostRefresh, true);
  assert.equal(ordinary.requiresSessionRefresh, true);
  assert.equal(ordinary.refresh, "shared-transient-host-refresh-required");
  await assert.rejects(exec("bash", ["scripts/sync-all.sh", "--instance", "nonexistent-test-instance", "--app", "org.appmage.Screenshot"],
    { timeout: 100000, maxBuffer: 1024 * 1024 }), error => {
    assert.match(error.stderr, /APP_TRANSIENT_HOST_REFRESH_NOT_ADMITTED/);
    assert.equal(error.stdout.includes("Staging"), false);
    return true;
  });
});
test("Shared managed keys follow loader syntax only; overrides, spreads and dynamic/traversal keys are not guessed", async () => {
  const root = await mkdtemp("/tmp/appmage-managed-module-plan-");
  const pkg = "subsystems/web-runtime/apps/fixture";
  const core = "subsystems/web-runtime/apps/system-ui-server";
  const app = { id: "org.example.Fixture", package: { name: "fixture" },
    component: { name: "Fixture", source: `${pkg}/src/client/components/Fixture.js` },
    layout: { source: `${pkg}/src/client/fixture-layout.js` }, launch: { mode: "component" } };
  const files = {
    [app.component.source]: "export class Fixture {}",
    [`${pkg}/app.json`]: JSON.stringify({ backend: { mode: "none" } }),
    [`${pkg}/src/client/fixture-layout.js`]: "export default {};",
    [`${core}/src/client/components/shared/Child.js`]: "export default class Child {}",
    [CATALOGUE_PATH]: sourcesDocument({ apps: { apps: [app] } })
  };
  try {
    for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
    await exec("git", ["init", "-q", root]);
    await exec("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "fixture"]);
    await symlink(path.resolve(core, "node_modules"), path.join(root, core, "node_modules"));
    for (const [expression, detected] of [
      ['this.createManagedComponent("shared/Child", host, {})', true],
      ['this.createManagedComponent("shared/Child", host, {embedded: true})', true],
      ['this.createManagedComponent("shared/Child", host, {module: remoteModule})', false],
      ['this.createManagedComponent("shared/Child", host, {...options})', false],
      ['this.createManagedComponent(key, host, {})', false],
      ['this.createManagedComponent("../shared/Child", host, {})', false],
      ['other.createManagedComponent("shared/Child", host, {})', false]
    ]) {
      await writeFile(path.join(root, app.component.source), `export class Fixture { render() { ${expression}; } }`);
      const plan = await createAppSyncPlan(root, app.id);
      assert.equal(plan.sharedDependencies.some(row => row.source === `${core}/src/client/components/shared/Child.js`), detected, expression);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("Calculator deployment derives a deterministic source closure without other apps", {timeout:120000}, async () => { // two whole plans: over Bun's 5 s on a busy laptop
  const first = await createAppSyncPlan(process.cwd(), "org.appmage.Calculator", { sharedComponentApi: true });
  assert.deepEqual(first, await createAppSyncPlan(process.cwd(), first.appId, { sharedComponentApi: true }));
  const sources = first.files.map(file => file.source);
  for (const name of ["OsCalculatorApp.js", "ComponentCapabilities.js", "ComponentManager.js", "UiControllerService.js", "UiControllerRpc.js"]) assert.ok(sources.some(source => source.endsWith(`/${name}`)));
  assert.equal(sources.some(source => /Os(?:Terminal|Settings|Machines|DesktopRoot)App|CalculatorFeature|CommandRegistry/u.test(source)), false);
  assert.ok(first.installedDependencies.includes("zod"));
  assert.equal(first.requiredShared.length, 0);
  assert.equal(first.coverage.ownership, "package-derived");
  assert.ok(sources.some(source => source.endsWith("/calculator/app.json")));
  assert.ok(sources.some(source => source.endsWith("/calculator/docs/index.md")));
  assert.ok(sources.some(source => source.endsWith("/calculator/tests/calculator-agent-control.test.js")));
  assert.ok(sources.some(source => source.endsWith("/packages/app-sdk/src/client/index.js")));
  assert.ok(first.obsolete.some(file => file.source.endsWith("/components/OsCalculatorApp.js")));
  assert.ok(first.obsolete.some(file => file.source.endsWith("/CalculatorCommandRegistry.js")));
  assert.equal(first.obsolete.some(file => /Contacts|OsTerminal|OsDesktopRoot/u.test(file.source)), false);
  for (const file of first.files) assert.match(file.sha256, /^[a-f0-9]{64}$/u);
});
test("App-only source plan requires explicit shared admission and never adds backend roots", async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.Calculator");
  assert.ok(plan.files.some(file => file.source.endsWith("/OsCalculatorApp.js")));
  assert.equal(plan.files.some(file => file.source.includes("/src/server/")), false);
  // Shared code it uses is a dependency, never shipped with the app...
  for (const suffix of ["/ComponentBase.js", "/ComponentCapabilities.js"])
    assert.ok(plan.installedDependencies.some(source => source.endsWith(suffix)), suffix);
  // ...and exactly the shared files changed or not yet in Git need an explicit shared admission.
  // (This used to expect ComponentBase.js there: true only while someone had it edited.)
  const git = async (...args) => (await promisify(execFile)("git", args, { maxBuffer: 16 * 1024 * 1024 })).stdout.split("\0").filter(Boolean);
  const dirty = new Set([...await git("diff", "--name-only", "-z", "HEAD"), ...await git("ls-files", "--others", "--exclude-standard", "-z")]);
  const declared = new Set(await git("ls-files", "-z"));
  const expected = plan.sharedDependencies.map(item => item.source).filter(source => dirty.has(source) || !declared.has(source)).sort();
  assert.deepEqual([...plan.requiredShared].sort(), expected);
});
test("Contacts ships its own tests without deploying the shared backend they exercise", async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.Contacts", { sharedComponentApi: true });
  assert.ok(plan.files.some(file => file.source.endsWith("/contacts/tests/contacts-sync-failure-integration.test.js")));
  assert.equal(plan.files.some(file => file.source.endsWith("/UnifiedContactsService.js")), false);
  assert.equal(plan.files.some(file => file.source.endsWith("/ContactsRpc.js")), false);
  assert.equal(plan.files.some(file => file.source.includes("/apps/calculator/")), false);
  assert.equal(plan.coverage.backend, "no-private-backend",
    "calling shared RPCs is not evidence that this package owns their backend");
  assert.ok(plan.obsolete.some(file => file.source.endsWith("/components/OsContactsApp.js")),
    "a root below Git's rename similarity threshold must still be cleaned by exact stable component identity");
});
test("Chat derives private components/store/style and admits the changed shared theme only explicitly", async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.Chat", { sharedComponentApi: true });
  const sources = plan.files.map(row => row.source);
  for (const suffix of ["/chat/src/client/ChatStateStore.js", "/chat/assets/chat.css", "/chat/src/client/components/ChatComposer.js", "/chat/docs/index.md"])
    assert.ok(sources.some(source => source.endsWith(suffix)), suffix);
  assert.ok(sources.some(source => source.endsWith("/system-ui-server/src/client/assets/themes.css")));
  assert.equal(sources.some(source => source.endsWith("/UnifiedChatService.js")), false);
  assert.equal(sources.some(source => source.endsWith("/ChatRpc.js")), false);
  const isolated = await createAppSyncPlan(process.cwd(), "org.appmage.Chat");
  assert.equal(isolated.files.some(row => row.source.endsWith("/system-ui-server/src/client/assets/themes.css")), false);
});
test("Unknown apps and mixed sync options fail before any instance operation", async () => {
  await assert.rejects(createAppSyncPlan(process.cwd(), "not.an.app"), /APP_NOT_FOUND/u);
  await assert.rejects(exec("bash", ["scripts/sync-all.sh", "--instance", "default", "--app", "org.appmage.Calculator", "-a", "--dry-run"]), error => /INVALID_SYNC_OPTION/u.test(error.stderr));
});

test("Text Editor owns private vendor/docs/model closure without adopting shared filesystem or call/PTY backends", async () => {
  const plan = await createAppSyncPlan(process.cwd(), "org.appmage.TextEditor", { sharedComponentApi: true });
  const files = plan.files.map(row => row.source);
  for (const suffix of ["/text-editor/src/client/vendor/codemirror.js", "/text-editor/src/client/vendor/turndown.js", "/text-editor/src/client/vendor/NOTICE.md", "/text-editor/src/client/TextEditorModel.js", "/text-editor/docs/index.md"])
    assert.ok(files.some(file => file.endsWith(suffix)), suffix);
  assert.ok(files.some(file => file.endsWith("/TerminalSessionAccess.js")));
  assert.equal(files.some(file => /\/apps\/terminal\/|FileManagerService.js|PtySessionService.js|VoipService.js/u.test(file)), false);
  assert.equal(plan.coverage.backend, "no-private-backend");
  assert.ok(plan.obsolete.some(row => row.source.endsWith("/vendor/codemirror.js")));
  assert.ok(plan.obsolete.some(row => row.source.endsWith("/TextEditorCommandRegistry.js")));
});

test("exact manifest cleanup survives a clean committed fixture without rename evidence", async () => {
  const root = await mkdtemp("/tmp/appmage-clean-migration-test-");
  const base = "subsystems/web-runtime/apps/fixture";
  const core = "subsystems/web-runtime/apps/system-ui-server";
  const replaced = `${core}/src/client/components/fixture/core/OldRegistry.js`;
  const files = {
    [`${base}/src/client/components/Fixture.js`]: "export class Fixture {}\n",
    [`${base}/src/client/fixture-layout.js`]: "export default {};\n",
    [`${base}/docs/index.md`]: "# Fixture\n",
    [`${core}/package.json`]: '{"type":"module"}',
    [`${base}/app.json`]: JSON.stringify({ schemaVersion: 1, id: "org.appmage.Fixture", kind: "app", name: "Fixture",
      docs: "docs/index.md", permissions: [], backend: { mode: "none" }, replaces: [replaced],
      launch: { mode: "component", route: "/fixture", layout: "src/client/fixture-layout.js", component: { module: "src/client/components/Fixture.js", export: "Fixture" } } }),
    [CATALOGUE_PATH]: sourcesDocument({ apps: { apps: [{ id: "org.appmage.Fixture", package: { name: "fixture" },
      component: { source: `${base}/src/client/components/Fixture.js`, name: "Fixture" }, layout: { source: `${base}/src/client/fixture-layout.js` }, commands: [], states: [] }] } })
  };
  try {
    for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
    await exec("git", ["init", "-q"], { cwd: root });
    await exec("git", ["add", "."], { cwd: root });
    // Synthetic throwaway repository only; never commits the developer worktree.
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"], { cwd: root });
    await symlink(path.resolve(core, "node_modules"), path.join(root, core, "node_modules"));
    assert.equal((await exec("git", ["diff", "HEAD", "--name-only"], { cwd: root })).stdout, "");
    const first = await createAppSyncPlan(root, "org.appmage.Fixture");
    assert.deepEqual(first.obsolete.map(row => row.source), [replaced]);
    assert.deepEqual(first, await createAppSyncPlan(root, "org.appmage.Fixture"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("just sync app dry-run uses the same plan without acquiring an instance", {timeout:120000}, async () => {
  // Includes the whole source-contract drift check; do not use Bun's 5 s
  // default to kill valid cold preparation and leak its rejected subprocess.
  const { stdout } = await exec("bash", ["scripts/sync-all.sh", "--instance", "nonexistent-test-instance", "--app", "org.appmage.Calculator", "--shared-component-api", "--dry-run"], { timeout:100000, maxBuffer: 1024 * 1024 });
  assert.match(await readFile("Justfile", "utf8"), /^sync \*args:\n\s+@\.\/scripts\/sync-all\.sh "\$@"$/mu, "`just sync` runs that script and nothing else");
  const plan = JSON.parse(stdout);
  assert.equal(plan.appId, "org.appmage.Calculator");
  assert.equal(plan.sharedComponentApi, true);
});
