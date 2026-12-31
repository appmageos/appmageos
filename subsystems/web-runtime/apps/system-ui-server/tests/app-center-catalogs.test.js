import test from "node:test";
import { AndroidBox } from "../../machines/src/server/services/machines/boxes/AndroidBox.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import AppCenterService from "../src/server/services/AppCenterService.js";
import IconService from "../src/server/services/IconService.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";
import { canLaunchCatalogRecord, latestTerminalTasks } from "../../app-center/src/client/AppCenterState.js";

const androidMethod = name => fs.readFileSync(path.join(import.meta.dirname, "../../machines/src/server/services/machines/boxes/AndroidBox.js"), "utf8")
  .split("  async " + name + "(")[1].split("\n  }")[0];
const providerCode = name => fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/" + name + "Source.js"), "utf8");
const service = Object.create(AppCenterService.prototype);
service.inferCategories = AppCenterService.prototype.inferCategories;

test("Bottles index records are normalized without a hardcoded application list", () => {
  const [app] = service.providers.get("windows").parseBottlesIndex(`steam:
  Arch: win64
  Name: Steam
  Description: The official Steam launcher.
  Grade: Bronze
  Category: Games
  Icon: steam.svg
`);
  assert.equal(app.id, "steam");
  assert.equal(app.recipeCategory, "Games");
  assert.equal(app.compatibility, "Bronze");
  assert.deepEqual(app.categories, ["games"]);
});

test("Bottles install and launch fields are read from the repository recipe", () => {
  const recipe = service.providers.get("windows").parseBottlesRecipe(`Executable:
  path: Program Files (x86)/Steam/Steam.exe
  arguments: -tcp +open steam://open/minigameslist
Steps:
- action: install_exe
  url: https://example.invalid/SteamSetup.exe
  arguments: /S
`);
  assert.equal(recipe.url, "https://example.invalid/SteamSetup.exe");
  assert.equal(recipe.installAction, "install_exe");
  assert.equal(recipe.executablePath, "Program Files (x86)/Steam/Steam.exe");
  assert.deepEqual(service.providers.get("windows").splitArguments(recipe.executableArgs), ["-tcp", "+open", "steam://open/minigameslist"]);
});

test("Windows catalog record validation rejects unsafe executable paths", () => {
  assert.throws(() => service.providers.get("windows").validateWindowsCatalogRecord({
    id: "unsafe", url: "http://example.invalid/setup.exe", sha256: "0".repeat(64),
    installAction: "install_exe", executablePath: "../escape.exe"
  }), /HTTPS installer/);
});

test("Windows catalog record validation accepts allowlisted winetricks verbs and rejects arbitrary ones", () => {
  const base = { id: "keepass", url: "https://example.invalid/setup.exe", sha256: "0".repeat(64), installAction: "install_exe", executablePath: "KeePass.exe" };
  const record = service.providers.get("windows").validateWindowsCatalogRecord({ ...base, winetricksVerbs: ["dotnet48"] });
  assert.deepEqual(record.winetricksVerbs, ["dotnet48"]);
  assert.throws(() => service.providers.get("windows").validateWindowsCatalogRecord({ ...base, winetricksVerbs: ["some-random-verb"] }), /unsupported winetricks verb/);
  const withoutVerbs = service.providers.get("windows").validateWindowsCatalogRecord(base);
  assert.deepEqual(withoutVerbs.winetricksVerbs, []);
});

import { wineExecutable, winePrefix } from "../../machines/src/server/services/machines/boxes/WineBox.js";

test("Wine checks installer bytes, runs verbs and verifies the executable in the guest before publishing", async () => {
  const box = { profile: "wine", container: "owned-container", id: "wine" };
  const app = { id: "editor", sha256: "a".repeat(64), installAction: "install_exe",
    executablePath: "Program Files/Editor/editor.exe", winetricksVerbs: ["dotnet48", "vcrun2022"] };
  const calls = [];
  let fail, published;
  const { BoxManager } = await import("../../machines/src/server/services/machines/boxes/BoxManager.js");
  const manager = new BoxManager({ appServer: { getService: () => ({ readState: () => ({}), nativePreferences: () => ({ LANGUAGE: "es", HOME: "host" }) }) } }, { run: async args => {
    calls.push(args);
    if (fail && args.includes(fail) && !args.includes("rm")) throw new Error("failure");
    if (args.includes("du")) return { stdout: "432100000  prefix" };
    if (args.includes("winecfg")) return { stdout: "", stderr: "win10\n" };
    if (args.includes("--version")) return { stdout: "wine-11.23\n" };
    return { stdout: (fail === "checksum" ? "0".repeat(64) : app.sha256) + "  installer" };
  } });
  manager.find = () => ({ box: {} });
  manager.saveBox = (_, box) => ({ box });
  const provider = manager.wine;
  const install = () => provider.install(box, app, import.meta.filename, ["/S"], null, record => { published = record; });
  await install();
  const prefix = winePrefix(published.installationId);
  assert.equal(published.boxId, box.id);
  assert.equal(published.prefixBytes, 432100000);
  assert.equal(published.runner, "wine-11.23");
  assert.equal(published.windowsVersion, "win10");
  assert.ok(calls.slice(1).every(args => args[0] === "exec" && args.includes(box.container) && args.includes("WINEPREFIX=" + prefix)));
  assert.deepEqual(calls.filter(args => args.includes("winetricks")).map(args => args.slice(-3)),
    app.winetricksVerbs.map(verb => ["--unattended", "--force", verb]));
  assert.ok(calls.some(args => args.includes(prefix + "/drive_c/" + app.executablePath)));
  assert.ok(!calls.some(args => args.includes("LANGUAGE=es")));
  await provider.launch(box, { ...published, ...app }, ["two words"]);
  assert.ok(calls.at(-1).includes("LANGUAGE=es"));
  assert.ok(!calls.at(-1).includes("HOME=host"));
  assert.ok(calls.at(-1).includes("--detach"));
  assert.equal(calls.at(-1).at(-1), "two words");
  fail = "checksum";
  published = null;
  calls.length = 0;
  await assert.rejects(install, /integrity mismatch/);
  assert.equal(published, null);
  assert.ok(!calls.some(args => args.includes("wineboot") || args.includes("winetricks") || args.includes("wine")));
  for (fail of ["winetricks", "wine", "-f"]) {
    published = null;
    calls.length = 0;
    await assert.rejects(install);
    assert.equal(published, null);
    assert.ok(calls.some(args => args.includes("-k")));
    const deletion = calls.findIndex(args => args.includes("-rf"));
    assert.ok(deletion > 0 && calls[deletion - 1].includes("-w"));
  }
});

test("Wine rejects missing or escaping executable paths and unowned prefix ids", () => {
  for (const executablePath of ["", "../test.exe", "/tmp/editor.exe", "Z:/editor.exe"]) {
    assert.throws(() => wineExecutable({ executablePath }));
  }
  assert.throws(() => winePrefix("../../host"));
});

test("the session service admits Wine's supported i386 compatibility ABI", () => {
  const unit = fs.readFileSync(path.join(import.meta.dirname, "../../user-session-server/systemd/user-session-server@.service"), "utf8");
  assert.match(unit, /^SystemCallArchitectures=native x86$/m);
  assert.doesNotMatch(unit, /^SystemCallArchitectures=native$/m);
});

test("managed Android and Windows repositories follow the configured OSPortal", () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.portalBaseUrl = "https://preview.portal.example";
  const repositories = configured.defaultRepositories();
  assert.equal(repositories.find(item => item.provider === "android").url, "https://preview.portal.example/public/app-center/v1/proxy/fdroid");
  assert.equal(repositories.find(item => item.provider === "windows").url, "https://preview.portal.example/public/app-center/catalogs/windows.json");
  assert.equal(repositories.find(item => item.provider === "windows").catalogRevision, 4);
  assert.equal(repositories.find(item => item.provider === "appmage").catalogRevision, 1);
  assert.equal(repositories.find(item => item.provider === "cli").catalogRevision, 2);
  assert.equal(repositories.find(item => item.provider === "oci").catalogRevision, 3);
  assert.equal(repositories.find(item => item.provider === "cli").url, "https://preview.portal.example/public/app-center/catalogs/cli.json");
  assert.equal(repositories.find(item => item.provider === "android").managedBy, "osportal");
  assert.equal(repositories.find(item => item.provider === "flatpak").url, "https://preview.portal.example/public/app-center/catalogs/flatpak.json");
  assert.equal(repositories.find(item => item.provider === "flatpak").catalogRevision, 2);
});

test("image builds select a profile-correct OSPortal while retaining one release override", () => {
  const buildScript = fs.readFileSync(path.join(import.meta.dirname, "../../../../../scripts/build-os.sh"), "utf8");
  // Profile selection and URL validation are exercised in scripts/test/image-portal-url.test.py.
  assert.ok(buildScript.includes('source "$(dirname "${BASH_SOURCE[0]}")/lib/image-portal-url.sh"'));
  assert.ok(buildScript.includes('APPMAGE_IMAGE_PORTAL_URL="${2:-}"'));
  assert.ok(buildScript.includes('APPMAGE_IMAGE_PORTAL_URL="$(image_portal_url "$PROFILE" "$APPMAGE_IMAGE_PORTAL_URL")" || exit 2'));
  assert.doesNotMatch(buildScript, /\$\{APPMAGE_PORTAL_URL/);
});

test("every image profile carries reproducible UI qualification batches", () => {
  const buildScript = fs.readFileSync(path.join(import.meta.dirname, "../../../../../scripts/build-os.sh"), "utf8");
  const copy = 'copy_indexed_tree tests/ui/batches "$BUILD_TREE/usr/share/appmage/ui-controller/batches"';
  assert.match(buildScript, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const copyIndex = buildScript.indexOf(copy);
  const nearestProfileGate = buildScript.lastIndexOf('if [[ "$PROFILE" == "dev" ]]', copyIndex);
  const nearestGateEnd = buildScript.lastIndexOf("fi", copyIndex);
  assert.ok(nearestProfileGate < 0 || nearestGateEnd > nearestProfileGate, "UI batches must not remain inside the dev-only profile gate");
});

test("managed catalog disk caches are revisioned and Windows refreshes promptly", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/AppCenterService.js"), "utf8") + providerCode("Wine") + providerCode("Oci");
  assert.match(source, /loadManagedCatalog\(repository, "windows\.json", 5 \* 60 \* 1000\)/);
  assert.match(source, /\$\{repository\.provider\}-\$\{repository\.id\}-r\$\{revision\}\.json/);
  assert.match(source, /loadManagedCatalog\(repository, "oci\.json", 5 \* 60 \* 1000\)/);
});

test("catalogs have no local on-disk fallback -- OSPortal is the only source", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/AppCenterService.js"), "utf8");
  assert.doesNotMatch(source, /fallbackUrl/);
  assert.doesNotMatch(source, /file:\/\/\/usr\/share\/appmage\/catalogs/);
  assert.ok(!fs.existsSync(path.join(import.meta.dirname, "../../../../../mkosi.extra/usr/share/appmage/catalogs")), "catalog JSON files must not be shipped in the image -- OSPortal is the only source");
});

test("available subsystem payloads are first-class featured catalog entries", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [{
    id: "android", name: "Android", available: true, installed: false,
    runtimeReady: false, runtimeReason: "not-installed", artifacts: { raw: {} }
  }];
  const [entry] = await configured.providers.get("subsystem").browse("");
  assert.equal(entry.provider, "subsystem");
  assert.equal(entry.runtimeType, "subsystem");
  assert.equal(entry.featured, true);
  assert.equal(entry.artifactCount, 1);
  assert.equal(service.normalizeCatalogRecord(entry).capabilities.remove, false);
});

test("immutable system applications expose no install or removal capability", () => {
  const entry = service.normalizeCatalogRecord({
    id: "org.appmage.Files", provider: "appmage", version: "system",
    installed: true, available: true
  });
  assert.equal(entry.contentType, "app");
  assert.equal(entry.builtIn, true);
  assert.equal(entry.installScope, "system");
  assert.equal(entry.capabilities.install, false);
  assert.equal(entry.capabilities.remove, false);
  assert.equal(entry.capabilities.launch, true);
});

test("marketplace content types have explicit capabilities", () => {
  const entry = service.normalizeCatalogRecord({
    id: "io.appmage.widget.clock", provider: "appmage", contentType: "widget",
    installed: false, available: true
  });
  assert.equal(entry.contentType, "widget");
  assert.equal(entry.installScope, "user");
  assert.equal(entry.capabilities.install, true);
  assert.equal(entry.capabilities.remove, false);
  assert.equal(entry.capabilities.launch, false);
});

test("installed provider inventory is normalized for launcher consumers", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [];
  configured.providers.get("android").installed = async () => [{
    id: "org.example.App", provider: "android", runtimeType: "android",
    installed: true, available: true
  }];
  configured.commandExists = async name => name === "waydroid";
  configured.getAppStats = async () => ({ installedAt: null, size: "Unknown size" });
  const [installed] = await configured.listInstalled("android");
  assert.equal(installed.contentType, "app");
  assert.equal(installed.capabilities.launch, true);
  assert.equal(installed.capabilities.remove, true);
});

test("Android catalog selects the newest release compatible with x86_64 and Android API", () => {
  const release = service.providers.get("android").selectCompatibleAndroidRelease([
    { versionCode: 30, apkName: "new-arm.apk", nativecode: ["arm64-v8a"], minSdkVersion: 24 },
    { versionCode: 29, apkName: "newer-sdk.apk", nativecode: ["x86_64"], minSdkVersion: 34 },
    { versionCode: 28, apkName: "compatible.apk", nativecode: ["x86_64"], minSdkVersion: 24 },
    { versionCode: 27, apkName: "older.apk", nativecode: [], minSdkVersion: 21 }
  ], 33);
  assert.equal(release.apkName, "compatible.apk");
});

test("Android discovery rejects phone-only and peripheral-control applications", () => {
  const generic = { categories: ["Productivity"] };
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp(generic, { name: "Markor", summary: "Markdown notes" }, {}), true);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp({ categories: ["Keyboard & IME"] }, { name: "Soft Keys" }, {}), false);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp({ categories: ["Remote Controller"] }, { name: "Bluke" }, {}), false);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp({ categories: ["Phone & SMS"] }, { name: "Messenger" }, {}), false);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp(generic, { name: "Bluetooth Gamepad" }, {}), false);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp(generic, { name: "Document tool" }, { features: ["android.hardware.camera.any"] }), false);
  assert.equal(service.providers.get("android").isDesktopSuitableAndroidApp(generic, { name: "Expense tracker" }, { features: ["android.hardware.telephony"] }), false);
});

test("Android artwork uses localized directories, bounded galleries and legacy icons", async () => {
  const { androidArtwork } = await import("../src/server/services/app-center/AndroidSource.js");
  const root = "https://example.invalid/repo";
  const meta = { packageName: "org.example", icon: "legacy.png" };
  const read = () => androidArtwork(root, meta, "en-US");
  assert.deepEqual(read(), { icon: root + "/icons/legacy.png", screenshots: [] });
  meta.icon = { de: "de.png", "en-US": "en.png" };
  assert.equal(read().icon, root + "/icons/en.png");
  meta.icon = { fr: "fr.png" };
  assert.equal(read().icon, root + "/icons/fr.png");
  meta.icon = null;
  assert.equal(read().icon, null);
  const local = { icon: "art=.png", phoneScreenshots: ["../../unsafe.png", "1 shot.jpg", "2.png"] };
  meta.localized = { "en-US": local };
  assert.deepEqual(read(), { icon: root + "/org.example/en-US/art%3D.png", screenshots: [
    root + "/org.example/en-US/phoneScreenshots/1%20shot.jpg", root + "/org.example/en-US/phoneScreenshots/2.png"
  ] });
  local.phoneScreenshots = Array.from({ length: 12 }, (_, i) => i + ".png");
  assert.equal(read().screenshots.length, 12);
});

test("installed Windows inventory uses the recorded icon without waking the Box", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ windowsApps: { editor: { id: "editor", icon: "editor-icon" } } });
  configured.getHiddenApps = async () => [];
  assert.equal((await configured.providers.get("windows").installed())[0].icon, "editor-icon");
});

test("launcher and dock route every provider icon through the shared local resolver", () => {
  const componentDir = path.join(import.meta.dirname, "../../desktop-shell/src/client/components");
  for (const file of ["overlays/OsAppLauncher.js", "panel/OsDesktopDock.js"]) {
    const source = fs.readFileSync(path.join(componentDir, file), "utf8");
    assert.match(source, /`\/assets\/icons\?name=\$\{encodeURIComponent\(icon\)\}`/);
    assert.doesNotMatch(source, /\? icon : `\/assets\/icons/);
  }
});

test("shared icon resolver deduplicates concurrent Android and Windows downloads", async (t) => {
  const root = fs.mkdtempSync(`/tmp/appmage-icon-cache-${process.pid}-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resolver = Object.create(IconService.prototype);
  resolver.iconCache = new Map();
  resolver.pendingIcons = new Map();
  resolver.missingIcons = new Map();
  resolver.webIconCacheDir = root;
  resolver.log = { info() {}, warn() {}, debug() {} };
  resolver.iconThemes = [];
  resolver.iconPaths = [];
  let requests = 0;
  resolver.fetchImage = async () => {
    requests += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    return { bytes: Buffer.from("GIF89a"), type: "image/gif" };
  };

  const android = "https://portal.example/icons/android.png";
  const windows = "https://portal.example/icons/windows.ico";
  const [androidA, androidB, windowsPath] = await Promise.all([
    resolver.resolveIcon(android), resolver.resolveIcon(android), resolver.resolveIcon(windows)
  ]);
  assert.equal(androidA, androidB);
  assert.equal(requests, 2);
  assert.ok(fs.existsSync(androidA));
  assert.ok(fs.existsSync(windowsPath));
});

test("built-in web applications publish stable application-specific icons", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ repositories: [] });
  configured.defaultRepositories = () => [{ provider: "appmage", id: "system", enabled: true, name: "System" }];
  configured.providers.get("appmage").loadAppMageCatalog = async () => ({ schemaVersion: 1, apps: [
    { id: "org.appmage.Terminal", name: "Terminal", version: "system" }
  ] });
  const [terminal] = await configured.providers.get("appmage").browse();
  assert.equal(terminal.icon, "appmage-terminal");
});

test("Android install is not successful until the package is registered", () => {
  assert.throws(() => AndroidBox.prototype.assertAndroidInstallResult({ success: false, stderr: "INSTALL_FAILED_NO_MATCHING_ABIS" }, "example.app", false), /NO_MATCHING_ABIS/);
  assert.throws(() => AndroidBox.prototype.assertAndroidInstallResult({ success: true }, "example.app", false), /did not register/);
  assert.doesNotThrow(() => AndroidBox.prototype.assertAndroidInstallResult({ success: true }, "example.app", true));
});

test("Android mutation verification uses the active unfreezing user-command path", async () => {
  const configured = Object.create(AndroidBox.prototype);
  let attempts = 0;
  const commands = [];
  const processService = {
    runUserCommand: async (command, options) => {
      commands.push({ command, options });
      attempts += 1;
      return { success: true, stdout: attempts === 1 ? "packageName: org.example.AppDemo" : "packageName: org.example.App\n" };
    }
  };
  const registered = await configured.pollForAndroidPackageState("org.example.App", true, 1, 0, processService);
  assert.equal(registered, true);
  assert.equal(attempts, 2);
  assert.ok(commands.every(({ command }) => command.join(" ") === "waydroid app list"));
  assert.ok(commands.every(({ options }) => options.timeout === 15_000));
});

test("bounded user commands clear completed timeout guards", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/OSProcessService.js"), "utf8");
  assert.match(source, /if \(timeoutId\) clearTimeout\(timeoutId\)/);
  assert.match(source, /timeoutId = setTimeout/);
});

test("install plans distinguish per-user applications from system subsystems", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.getState = async () => ({ providers: [
    { id: "flatpak", available: true }, { id: "subsystem", available: true }
  ] });
  assert.equal((await configured.planInstall("flatpak", "org.example.App", "flathub")).scope, "user");
  assert.equal((await configured.planInstall("subsystem", "example")).scope, "system");
  assert.equal(configured.operationRequiresElevation("flatpak"), false);
  assert.equal(configured.operationRequiresElevation("android"), false);
  assert.equal(configured.operationRequiresElevation("subsystem"), true);
});

test("Flatpak installs always resolve to the flathub ostree remote, never a client-supplied value", async () => {
  // The client echoes back the catalog record's `repository` field as
  // requestedRepository, but that field is now the curated catalog's
  // repository id (e.g. "appmage-flatpak"), not an ostree remote name --
  // trusting it here previously broke every flatpak install with
  // "'appmage-flatpak' is not a valid name" from the flatpak CLI.
  const source = service.providers.get("flatpak");
  assert.equal(source.installRemote("appmage-flatpak"), "flathub");
  assert.equal(source.installRemote("untrusted"), "flathub");
});

test("The details of a Flatpak app that isn't installed offer Install, as its card in the list does", async t => {
  const service = new AppCenterService({ log: { warn() {} } });
  const source = service.providers.get("flatpak"), before = globalThis.fetch;
  t.after(() => { globalThis.fetch = before; });
  for (const answer of [async () => ({ ok: true, json: async () => ({ name: "LibreOffice" }) }), async () => { throw new Error("no answer"); }]) {
    globalThis.fetch = answer;
    source.installed = async () => [];
    const offered = await service.getAppDetails("flatpak", "org.libreoffice.LibreOffice");
    assert.deepEqual([offered.installed, offered.available, offered.capabilities.install], [false, true, true]);
    source.installed = async () => [{ id: "org.libreoffice.LibreOffice", version: "1" }];
    const there = await service.getAppDetails("flatpak", "org.libreoffice.LibreOffice");
    assert.deepEqual([there.installed, there.capabilities.install, there.capabilities.remove], [true, false, true]);
  }
});

test("durable task phases follow running and terminal status", () => {
  const runner = new TaskRunnerService({ io: null }, { statePath: `/tmp/appmage-task-phase-${process.pid}.json` });
  runner.schedulePersist = () => {};
  runner.broadcastTaskProgress = () => {};
  const task = runner.createTask("app-install", "Installing");
  task.status = "running";
  runner.updateTask(task, {});
  assert.equal(task.phase, "running");
  task.status = "completed";
  runner.updateTask(task, {});
  assert.equal(task.phase, "completed");
});

test("browse filters normalized marketplace content types independently of runtimes", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [];
  configured.loadCurationPolicy = async () => ({ defaultDecision: { appmage: "allow" }, entries: [] });
  configured.providers.get("appmage").browse = async () => [
    { id: "app", provider: "appmage", contentType: "app", available: true },
    { id: "clock", provider: "appmage", contentType: "widget", available: true }
  ];
  const records = await configured.browse({ provider: "appmage", contentType: "widget" });
  assert.deepEqual((records.apps || records).map(record => record.id), ["clock"]);
});

test("App Center restores only the latest terminal task state per application", () => {
  const tasks = [
    { appId: "org.example.App", providerId: "flatpak", type: "app-install", status: "completed", endTime: 10 },
    { appId: "org.example.App", providerId: "flatpak", type: "app-uninstall", status: "completed", endTime: 20 }
  ];
  const [latest] = latestTerminalTasks(tasks);
  assert.equal(latest.type, "app-uninstall");
  assert.equal(latest.endTime, 20);
});

test("App Center reconciles submitted jobs with authoritative TaskRunner state", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /trackSubmittedTask[\s\S]*scheduleTaskReconciliation\(250\)/);
  assert.match(source, /async reconcileTaskRunner\(\)[\s\S]*TaskRunnerRpc\.listTasks/);
  assert.match(source, /reconcileTaskRunner\(\)[\s\S]*loadApps\(\{ preserve: true \}\)/);
  assert.match(source, /destroy\(\)[\s\S]*clearTimeout\(this\.taskReconcileTimer\)/);
  assert.match(source, /type\.includes\("uninstall"\)[\s\S]*Queued for removal/);
});

test("task progress patches only affected card actions without rebuilding catalog navigation", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  const progressHandler = source.match(/this\.socket\.on\("task-progress"[\s\S]*?\n\s*}\);/)?.[0] || "";
  const listHandler = source.match(/this\.socket\.on\("task-list-updated"[\s\S]*?\n\s*}\);/)?.[0] || "";
  assert.match(progressHandler, /patchTaskPresentations\(task\)/);
  assert.match(listHandler, /patchTaskPresentations\(\)/);
  assert.doesNotMatch(progressHandler, /renderApps\(\)/);
  assert.doesNotMatch(listHandler, /renderApps\(\)/);
  assert.match(source, /\.ac-action:not\(\.ac-launch\)/);
});

test("launcher excludes non-app content and resolves provider icons locally", () => {
  const registry = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/DesktopAppRegistryService.js"), "utf8");
  const launcher = fs.readFileSync(path.join(import.meta.dirname, "../../desktop-shell/src/client/components/overlays/OsAppLauncher.js"), "utf8");
  assert.match(registry, /managed\.contentType !== "app"/);
  assert.match(registry, /managed\.capabilities\?\.launch === false/);
  assert.match(launcher, /`\/assets\/icons\?name=\$\{encodeURIComponent\(icon\)\}`/);
  assert.doesNotMatch(launcher, /\? icon : `\/assets\/icons/);
  assert.match(launcher, /data-img-fallback="icon"/);
  const fallback = fs.readFileSync(path.join(import.meta.dirname, "../src/client/core/RemoteImages.js"), "utf8");
  assert.match(fallback, /\/assets\/icons\?name=application-x-executable/);
});

test("Orion Material is the immutable default appearance preset", () => {
  const appearance = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../src/server/defaults/appearance.json"), "utf8"));
  assert.equal(appearance.themeId, "orion");
});

test("App Center exposes content navigation separately from provider filters", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /ac-content-select/);
  assert.match(source, /contentType: this\.discoverContentType/);
  assert.match(source, /this\.state\.contentTypes/);
  assert.match(source, /All types/);
  assert.match(source, /ac-format-select/);
  assert.match(source, /type: this\.discoverType/);
  assert.match(source, /All formats/);
  assert.doesNotMatch(source, /data-content-type/);
});

test("App Center Manage view reuses the format/category filters with provider-id options", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  // Manage narrows by provider id directly (what listInstalled/listUpdates
  // take), not runtime format/appType like Discover -- same dropdown
  // element, different populated option set and bound state per view.
  assert.match(source, /All sources/);
  // The change handlers send the selection through the shared filter command; the domain binds it to the Manage state.
  const domain = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/AppCenterModel.js"), "utf8");
  assert.match(source, /"appcenter\.filter\.set", \{ format: event\.target\.value \}/);
  assert.match(source, /"appcenter\.filter\.set", \{ category: event\.target\.value \}/);
  assert.match(domain, /if \(manage\) app\.manageProvider = input\.format; else app\.discoverType = input\.format/);
  assert.match(domain, /if \(manage\) app\.manageCategory = input\.category; else app\.discoverCategory = input\.category/);
});

test("format filtering distinguishes Android, Flatpak, Windows, CLI and desktop content", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [];
  configured.commandExists = async executable => executable === "podman";
  configured.loadCurationPolicy = async () => ({ defaultDecision: { appmage: "allow", cli: "allow" }, entries: [] });
  configured.providers.get("appmage").browse = async () => [
    { id: "web", provider: "appmage", runtimeType: "web", contentType: "app", available: true },
    { id: "theme", provider: "appmage", runtimeType: "shell", contentType: "theme", available: true }
  ];
  configured.providers.get("cli").browse = async () => [{ id: "codex", provider: "cli", runtimeType: "cli", contentType: "app", available: true }];
  assert.deepEqual(((await configured.browse({ type: "web" })).apps || (await configured.browse({ type: "web" }))).map(item => item.id), ["web"]);
  assert.deepEqual(((await configured.browse({ type: "shell" })).apps || (await configured.browse({ type: "shell" }))).map(item => item.id), ["theme"]);
  assert.deepEqual(((await configured.browse({ type: "cli" })).apps || (await configured.browse({ type: "cli" }))).map(item => item.id), ["codex"]);
});

test("fast catalog bootstrap never touches heavyweight application runtimes", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [];
  configured.commandExists = async () => false;
  configured.providers.get("subsystem").browse = async () => [];
  configured.providers.get("appmage").browse = async () => [{ id: "files", provider: "appmage", runtimeType: "web", available: true }];
  configured.providers.get("flatpak").browse = async () => assert.fail("fast bootstrap queried Flatpak");
  configured.providers.get("android").browse = async () => assert.fail("fast bootstrap queried Android");
  configured.providers.get("windows").browse = async () => assert.fail("fast bootstrap queried Windows");
  configured.loadCurationPolicy = async () => assert.fail("fast bootstrap queried OSPortal curation");
  assert.deepEqual(((await configured.browse({ fast: true })).apps || (await configured.browse({ fast: true }))).map(item => item.id), ["files"]);
});

test("App Center uses animated skeletons and replaces them through a background refresh", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /renderLoadingSkeleton\(\)/);
  assert.match(source, /ac-skeleton-sweep/);
  assert.match(source, /refresh\(\{ fast: true \}\)/);
  assert.match(source, /loadApps\(\{ preserve: true \}\)/);
  assert.match(source, /await painted\(\);\s*window\.AppMageLoader\?\.hide\(\)/);
  assert.doesNotMatch(source, /Loading applications\.\.\.|ac-loading-placeholder/);
});

test("Android version checks never wake a stopped or frozen session", async () => {
  const runtime = Object.create(AndroidBox.prototype);
  runtime.request = async (_box, operation) => {
    assert.equal(operation, "versions");
    return { versions: { example: 3 } };
  };
  for (const state of ["STOPPED", "FROZEN", "RUNNING"]) {
    runtime.status = async () => ({ stdout: "Session: RUNNING\nContainer: " + state });
    assert.deepEqual(await runtime.runningVersions({}), state === "RUNNING" ? { example: 3 } : undefined);
  }
});

test("stopped Android inventory restores durable catalog version metadata", async (t) => {
  const root = fs.mkdtempSync(`/tmp/appmage-android-metadata-${process.pid}-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const applications = path.join(root, "applications");
  fs.mkdirSync(applications, { recursive: true });
  fs.writeFileSync(path.join(applications, "waydroid.org.example.App.desktop"), "[Desktop Entry]\nName=Example\nIcon=example\n");
  const configured = Object.create(AppCenterService.prototype);
  configured.userEnv = { XDG_DATA_HOME: root };
  configured.readState = async () => ({ androidApps: { "org.example.App": {
    name: "Curated Example", version: "2.4", versionCode: 24, repository: "fdroid", icon: "curated-icon"
  } } });
  configured.getHiddenApps = async () => [];
  const [record] = await configured.providers.get("android").installed();
  assert.equal(record.icon, "example");
  configured.commandExists = async () => true;
  configured.getHiddenApps = async () => [];
  configured.run = async () => { throw new Error("Guest must stay asleep"); };
  fs.rmSync(applications, { recursive: true });
  assert.equal((await configured.providers.get("android").installed())[0].icon, "curated-icon");
  assert.equal(record.name, "Curated Example");
  assert.equal(record.version, "2.4");
  assert.equal(record.versionCode, 24);
  assert.equal(record.repository, "fdroid");
  assert.equal(record.icon, "example", "the installed desktop entry remains authoritative while stopped");
});

test("Waydroid desktop exports cannot bypass Box ownership before inventory refresh", async (t) => {
  const root = fs.mkdtempSync(`/tmp/appmage-waydroid-desktop-${process.pid}-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktopFile = path.join(root, "waydroid.org.example.App.desktop");
  fs.writeFileSync(desktopFile, "[Desktop Entry]\nName=Example\nExec=waydroid app launch org.example.App\nIcon=example\n");
  const registry = Object.create((await import("../src/server/services/DesktopAppRegistryService.js")).default.prototype);
  const app = await registry.parseDesktopFile(desktopFile);
  assert.equal(app, null);
});

test("unknown Android installed versions are not falsely advertised as updates", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.safeSubsystems = async () => [];
  configured.commandExists = async name => name === "waydroid";
  configured.providers.get("android").installed = async () => [{ id: "org.example.App", version: "", versionCode: 0 }];
  configured.providers.get("android").browse = async () => [{ id: "org.example.App", version: "9", versionCode: 900 }];
  configured.providers.get("windows").installed = async () => [];
  configured.providers.get("windows").browse = async () => [];
  assert.deepEqual((await configured.listUpdates("android")).apps, []);
});

test("Android mutation persists metadata and validates package removal", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/AndroidSource.js"), "utf8");
  assert.match(source, /state\.androidApps\[appId\][\s\S]*\.\.\.next[\s\S]*writeState\(state, this.collection, appId\)/);
  assert.match(source, /withInstalledAndroid\(id,[\s\S]*provider.remove\(box, id\)/);
  assert.doesNotMatch(source, /waydroid shell|android-package-remove|pkill -9|waydroid app (launch|install)/);
  assert.doesNotMatch(source, /this\.saveState\(/);
});

test("Android readiness requires boot, graphics and real applications without exposing package names", async () => {
  const runtime = Object.create(AndroidBox.prototype);
  const box = { id: "test-box" };
  const values = { "sys.boot_completed": "1", "init.svc.surfaceflinger": "running", list: "packageName: org.demo.App\n" };
  const probe = () => runtime.probeSession(box, {}, async (_, args) => ({ stdout: values[args.at(-1)] }));
  assert.equal(await probe(), true);
  assert.equal(runtime.settings(box).session.graphics, true);
  assert.equal(JSON.stringify(runtime.settings(box)).includes("org.demo"), false);
  assert.deepEqual(runtime.settings({ id: "other" }).session, { active: false });
  values["init.svc.surfaceflinger"] = "restarting";
  assert.equal(await probe(), false);
  values["init.svc.surfaceflinger"] = "running";
  values.list = "Failed to access IPlatform service";
  assert.equal(await probe(), false);
  assert.equal(runtime.settings(box).session.apps, false);
  values["sys.boot_completed"] = "0";
  assert.equal(await probe(), false);
  assert.equal(runtime.settings(box).session.graphics, null);
  assert.equal(runtime.settings(box).session.apps, null);
});

test("Android retries a transient failure, verifies ownership first and never resets an existing session", async () => {
  const runtime = Object.create(AndroidBox.prototype);
  const box = { id: "existing" };
  const calls = [];
  const control = async action => { calls.push(action); };
  runtime.status = async () => ({ stdout: "Session: RUNNING\nContainer: RUNNING" });
  let probes = 0;
  runtime.probeSession = async () => { calls.push("probe"); return ++probes === 2; };
  await runtime.waitForSession(box, {}, control, 5000);
  assert.deepEqual(calls, ["verify", "probe", "verify", "probe"]);
  await assert.rejects(runtime.waitForSession(box, {}, control, 0), /did not become ready/);
  await assert.rejects(runtime.waitForSession(box, {}, async () => { throw Error("wrong owner"); }, 0), /wrong owner/);
  runtime.status = async () => ({ stdout: "Session: RUNNING\nContainer: FROZEN" });
  await assert.rejects(runtime.waitForSession(box, {}, control, 0), /did not become ready/);
  assert.equal(probes, 3);
  assert.ok(calls.every(action => action === "verify" || action === "probe"));
});

test("an empty Android app list cannot confirm package removal", async () => {
  let attempts = 0;
  const runtime = Object.create(AndroidBox.prototype);
  assert.equal(await runtime.pollForAndroidPackageState("org.demo.App", false, 1, 0, {
    runUserCommand: async () => ({ success: true, stdout: ++attempts === 1 ? "" : "packageName: org.demo.Other" })
  }), true);
  assert.equal(attempts, 2);
});

// The appmage/CLI content catalogs are no longer shipped locally -- OSPortal
// (its public HTTP service) is the only
// source of truth, so their content is validated there, not here. This repo
// still validates the record-shape contracts those catalogs must satisfy:
test("CLI catalog record validation enforces package/integrity/command fields", () => {
  assert.doesNotThrow(() => service.providers.get("cli").validateCliRecord({
    id: "codex", name: "OpenAI Codex", package: "@openai/codex", version: "0.147.0",
    command: "codex", integrity: "sha512-abc=="
  }));
  assert.throws(() => service.providers.get("cli").validateCliRecord({ id: "bad", name: "Bad Tool" }));
});

test("curated CLI tools launch only through the Box provider", async () => {
  const configured = Object.create(AppCenterService.prototype);
  const record = { boxId: "box", generation: "gen" };
  configured.readState = async () => ({ boxTools: { tool: record } });
  let tab;
  const services = {
    "org.appmage.Machines::MachinesService": { boxManager: { find: async id => id === record.boxId } },
    PtySessionService: { openBoxTab: async (id, tool) => { tab = { box: { id, tool } }; } }
  };
  configured.appServer = { getService: async name => services[name] };
  await configured.launch("cli", "tool");
  assert.deepEqual(tab, { box: { id: record.boxId, tool: "tool" } });
  await assert.rejects(configured.providers.get("cli").cliArguments("tool", true, undefined, "different"), /installation changed/);
});

test("a missing Box can never launch a host executable from old state or PATH", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ cliTools: { sh: { executable: "/bin/sh" } } });
  assert.equal(await configured.providers.get("cli").resolveCliInstallation("sh"), null);
  await assert.rejects(configured.launch("cli", "sh"), /not installed in a Box/);
});

test("content extensions persist per-user install state; the catalog switches only to bundled themes, others come from the App Store", async () => {
  const configured = Object.create(AppCenterService.prototype);
  let state = {};
  const installedThemes = [];
  const events = [];
  const taskRunner = {
    createTask: (type, message) => ({ id: "task-1", type, message }),
    updateTask: () => {}, broadcastTasks: () => {}
  };
  configured.readState = async () => structuredClone(state);
  configured.writeState = async value => { state = structuredClone(value); };
  configured.appServer = {
    io: { emit: (...args) => events.push(args) },
    getService: async name => name === "ThemeService" ? {
      isBundled: async id => id === "synthwave",
      installTheme: async theme => { installedThemes.push(theme.id); }
    } : taskRunner
  };
  const result = await configured.providers.get("appmage").installContentExtension({ id: "theme.synthwave", runtimeId: "synthwave", contentType: "theme", name: "Synthwave" });
  assert.equal(result.taskId, "task-1");
  assert.deepEqual(state.contentExtensions, ["applet.recordingindicator", "applet.taskrunner", "applet.windowcontrols", "theme.synthwave"]);
  assert.deepEqual(installedThemes, [], "a bundled theme is preinstalled; nothing is copied");
  assert.ok(events.some(([name]) => name === "app-center-content-changed"));
  // Themes spec §6: a theme that moved to the App Store is not installed from the unsigned catalog.
  await assert.rejects(configured.providers.get("appmage").installContentExtension({ id: "theme.aero", runtimeId: "aero", contentType: "theme", name: "Crystal" }), /App Store/u);
  assert.deepEqual(installedThemes, []);
});

test("OSPortal curation is allowlist-first for Android and block always wins", () => {
  const records = [
    { id: "allowed", name: "Allowed", provider: "android" },
    { id: "junk", name: "Junk", provider: "android" },
    { id: "blocked", name: "Blocked", provider: "flatpak" }
  ];
  const policy = { defaultDecision: { android: "block", flatpak: "allow" }, entries: [
    { provider: "android", appId: "allowed", decision: "allow", featured: true, rank: 1 },
    { provider: "flatpak", appId: "blocked", decision: "block" }
  ] };
  assert.deepEqual(service.applyCuration(records, policy).map(item => item.id), ["allowed"]);
});

test("Technical Preview Flatpak discovery is repository-wide with curated featured records", () => {
  const allowed = service.applyCuration([
    { id: "app.curocalc.calculator", provider: "flatpak", available: true },
    { id: "org.example.Untested", provider: "flatpak", available: true }
  ], {
    defaultDecision: { flatpak: "allow" },
    entries: [{ provider: "flatpak", appId: "app.curocalc.calculator", decision: "allow", featured: true, rank: 140 }]
  });
  assert.deepEqual(allowed.map(item => item.id), ["app.curocalc.calculator", "org.example.Untested"]);
  assert.equal(allowed[0].featured, true);
});

test("direct installs cannot bypass OSPortal catalog policy", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.loadCurationPolicy = async () => ({ defaultDecision: { windows: "block" }, entries: [] });
  await assert.rejects(() => configured.assertCatalogAllowed("windows", "unreviewed"), /not approved/);
});

test("curated OCI records reject mutable or host-privileged workloads", () => {
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({ id: "bad", image: "nginx:latest" }), /fully qualified/);
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({ id: "bad", image: "docker.io/library/nginx:latest" }), /latest tag/);
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({ id: "bad", image: "docker.io/library/nginx:1.29", privileged: true }), /host privileges/);
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({ id: "bad", image: "docker.io/library/nginx:1.29", hostPaths: ["/home"] }), /host privileges/);
});

test("curated OCI Quadlets are rootless, least-privilege, loopback-only systemd workloads", () => {
  service.userEnv = { HOME: "/tmp/config" };
  const record = service.providers.get("oci").validateOciCatalogRecord({
    id: "web", image: "docker.io/library/nginx:1.29-alpine", readOnly: true,
    ports: [{ containerPort: 80 }], volumes: [{ name: "html", target: "/srv/html" }],
    environment: { MODE: "preview" }, command: ["nginx", "-g", "daemon off;"]
  });
  const unit = service.providers.get("oci").renderOciQuadlet(record);
  assert.match(unit, /^\[Unit\]/);
  assert.match(unit, /\[Container\]/);
  assert.match(unit, /ContainerName=appmage-web/);
  assert.match(unit, /PodmanArgs=--security-opt=no-new-privileges/);
  assert.match(unit, /PodmanArgs=--cap-drop=all/);
  assert.match(unit, /PublishPort=127\.0\.0\.1::80\/tcp/);
  assert.match(unit, /Volume=appmage-web-html:\/srv\/html:Z/);
  assert.match(unit, /Environment=MODE="preview"/);
  assert.match(unit, /ReadOnly=true/);
  assert.match(unit, /\[Service\][\s\S]*Restart=on-failure/);
  assert.doesNotMatch(unit, /--privileged|Network=host|WantedBy=/);
  assert.equal(service.providers.get("oci").ociUnitName("web"), "appmage-web.service");
  assert.equal(service.providers.get("oci").ociQuadletPath("web"), "/tmp/config/.config/containers/systemd/appmage-web.container");
});

test("Quadlet values escape systemd specifiers and quotes", () => {
  assert.equal(service.providers.get("oci").quadletQuote('100% "ready"'), '"100%% \\"ready\\""');
});

test("Quadlet installation is atomic and validated through the user systemd manager", async (t) => {
  const root = fs.mkdtempSync(`/tmp/appmage-quadlet-${process.pid}-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configured = Object.create(AppCenterService.prototype);
  configured.userEnv = { HOME: root };
  const calls = [];
  configured.run = async (command, args) => {
    calls.push([command, args]);
    return { stdout: args.includes("--property=LoadState") ? "loaded\n" : "", stderr: "" };
  };
  const record = configured.providers.get("oci").validateOciCatalogRecord({ id: "toolbox", name: "Toolbox", image: "docker.io/library/alpine:3.23", command: ["sleep", "infinity"] });
  const target = await configured.providers.get("oci").writeOciQuadlet(record);
  assert.equal(target, path.join(root, ".config/containers/systemd/appmage-toolbox.container"));
  assert.match(fs.readFileSync(target, "utf8"), /Exec="sleep" "infinity"/);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(calls[0], ["systemctl", ["--user", "daemon-reload"]]);
  assert.deepEqual(calls[1], ["systemctl", ["--user", "show", "appmage-toolbox.service", "--property=LoadState", "--value"]]);
});

test("Quadlets use the user manager's canonical HOME configuration path", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/OciSource.js"), "utf8");
  assert.match(source, /path\.join\(this\.userEnv\.HOME, "\.config\/containers\/systemd"/);
  assert.doesNotMatch(source, /path\.join\(this\.userEnv\.XDG_CONFIG_HOME, "containers\/systemd"/);
});

test("OCI operations share the user manager's canonical rootless Podman store", () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.userEnv = {
    HOME: "/home/appmage",
    XDG_CONFIG_HOME: "/var/lib/appmage/users/1000/config",
    XDG_DATA_HOME: "/var/lib/appmage/users/1000/data",
    XDG_RUNTIME_DIR: "/run/user/1000"
  };
  const env = configured.providers.get("oci").ociEnvironment();
  assert.equal(env.XDG_CONFIG_HOME, "/home/appmage/.config");
  assert.equal(env.XDG_DATA_HOME, "/home/appmage/.local/share");
  assert.equal(env.XDG_RUNTIME_DIR, "/run/user/1000");
});

test("OCI installation retries reuse persistent managed volumes", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/OciSource.js"), "utf8");
  assert.match(source, /\["volume", "create", "--ignore", this\.ociVolumeName/);
});

test("OCI inventory derives status, runtime state, and controls from one runtime snapshot", async (t) => {
  const root = fs.mkdtempSync(`/tmp/appmage-oci-state-${process.pid}-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configured = Object.create(AppCenterService.prototype);
  configured.userEnv = { HOME: root };
  configured.readState = async () => ({ ociContainers: {
    running: { id: "running", name: "Running", webUiPort: 80, ports: [{ containerPort: 80, protocol: "tcp" }], capabilities: { start: true, stop: false } },
    stopped: { id: "stopped", name: "Stopped" },
    failed: { id: "failed", name: "Failed" },
    missing: { id: "missing", name: "Missing" }
  } });
  fs.mkdirSync(path.join(root, ".config/containers/systemd"), { recursive: true });
  for (const id of ["running", "stopped", "failed"])
    fs.writeFileSync(configured.providers.get("oci").ociQuadletPath(id), "[Container]\n");
  const states = {
    running: { running: true, status: "running", endpoints: { 80: "127.0.0.1:8111" }, containerId: "one" },
    stopped: { running: false, status: "exited", containerId: "two" },
    failed: { running: false, status: "failed", containerId: "three" },
    missing: null
  };
  configured.providers.get("oci").inspectOciContainer = async id => states[id];

  const records = await configured.providers.get("oci").installed();
  assert.equal(records.length, 3);
  const running = records.find(item => item.id === "running");
  assert.equal(running.status, "running");
  assert.equal(running.runtimeState, "running");
  assert.equal(running.capabilities.start, false);
  assert.equal(running.capabilities.stop, true);
  assert.equal(running.capabilities.logs, true);
  assert.equal(canLaunchCatalogRecord(running), true);
  assert.equal(canLaunchCatalogRecord({ ...running, running: false }), false);
  const stopped = records.find(item => item.id === "stopped");
  assert.equal(stopped.runtimeState, "exited");
  assert.equal(stopped.capabilities.start, true);
  assert.equal(stopped.capabilities.stop, false);
  assert.equal(stopped.capabilities.logs, true);
  assert.equal(records.find(item => item.id === "failed").runtimeState, "failed");
  assert.equal(records.some(item => item.id === "missing"), false);
});

test("container controls and logs go through the user systemd manager and journal", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ ociContainers: { toolbox: { id: "toolbox" } } });
  configured.providers.get("oci").inspectOciContainer = async () => ({ running: true, status: "running" });
  configured.userEnv = { HOME: "/tmp/appmage-oci-control" };
  configured.providers.get("oci").ociRuntimeRecord = (_record, runtime) => ({ id: "toolbox", provider: "oci", runtimeState: runtime.status, running: runtime.running });
  const events = [];
  configured.appServer = { io: { emit: (...args) => events.push(args) } };
  const calls = [];
  configured.run = async (command, args) => { calls.push([command, args]); return { stdout: "hello\n", stderr: "" }; };
  await configured.providers.get("oci").controlOci("toolbox", "start");
  const result = await configured.providers.get("oci").getOciLogs("toolbox", 3000);
  assert.deepEqual(calls[0], ["systemctl", ["--user", "start", "appmage-toolbox.service"]]);
  assert.equal(calls[1][0], "journalctl");
  assert.ok(calls[1][1].includes("appmage-toolbox.service"));
  assert.ok(calls[1][1].includes("2000"));
  assert.equal(result.logs, "hello\n");
  assert.deepEqual(events[0], ["app-center-runtime-state-changed", { id: "toolbox", provider: "oci", runtimeState: "running", running: true }]);
});

test("container start waits for an observable running state", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ ociContainers: { toolbox: { id: "toolbox" } } });
  const states = [null, { running: true, status: "running" }];
  configured.providers.get("oci").inspectOciContainer = async () => states.shift();
  configured.providers.get("oci").ociRuntimeRecord = (_record, runtime) => ({ running: runtime.running, status: runtime.status });
  configured.run = async () => ({ stdout: "", stderr: "" });
  const result = await configured.providers.get("oci").controlOci("toolbox", "start");
  assert.equal(result.state.running, true);
  assert.equal(result.state.status, "running");
});

test("OCI catalog record validation accepts declared capabilities from the allowlist only", () => {
  assert.doesNotThrow(() => service.providers.get("oci").validateOciCatalogRecord({
    id: "nginx", image: "docker.io/library/nginx:1.29-alpine",
    capabilities: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "NET_BIND_SERVICE"]
  }));
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({
    id: "unsafe", image: "docker.io/library/alpine:3.23", capabilities: ["SYS_ADMIN"]
  }), /unsupported capability/);
});

test("OCI catalog record validation accepts a webUiPort matching a declared port and rejects a mismatched one", () => {
  const record = service.providers.get("oci").validateOciCatalogRecord({
    id: "gitea", image: "docker.io/gitea/gitea:1.22-rootless",
    ports: [{ containerPort: 3000 }, { containerPort: 22 }], webUiPort: 3000
  });
  assert.equal(record.webUiPort, 3000);
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({
    id: "gitea", image: "docker.io/gitea/gitea:1.22-rootless",
    ports: [{ containerPort: 3000 }], webUiPort: 8080
  }), /webUiPort must match/);
  const withoutWebUi = service.providers.get("oci").validateOciCatalogRecord({ id: "redis", image: "docker.io/library/redis:7.4-alpine", ports: [{ containerPort: 6379 }] });
  assert.equal(withoutWebUi.webUiPort, null);
});

test("updateOci re-validates the raw catalog entry, not browseOci's UI-normalized record (whose capabilities field is an object, not an array)", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ ociContainers: { redis: { name: "Redis" } } });
  configured.enabledRepository = async () => ({ id: "appmage-containers", name: "AppMage Curated Containers" });
  configured.loadManagedCatalog = async () => ({
    schemaVersion: 1,
    containers: [{ id: "redis", image: "docker.io/library/redis:7.4-alpine", ports: [{ containerPort: 6379 }] }]
  });
  // A record shaped like browseOci's merged output -- capabilities overwritten
  // into the UI action-permission object -- must never reach
  // validateOciCatalogRecord from this path (it was reached before this fix).
  configured.providers.get("oci").browse = async () => { throw new Error("updateOci must not call browseOci for its record"); };
  const taskRunner = { createTask: () => ({}), updateTask: () => {}, broadcastTasks: () => {} };
  configured.appServer = { getService: async name => name === "TaskRunnerService" ? taskRunner : null };
  configured.enqueueOperation = () => {}; // don't actually run the update body
  await assert.doesNotReject(() => configured.providers.get("oci").updateOci("redis"));
});

test("OCI catalog record validation accepts a cliCommand and rejects a malformed one", () => {
  const record = service.providers.get("oci").validateOciCatalogRecord({
    id: "postgres", image: "docker.io/library/postgres:17-alpine", cliCommand: ["psql", "-U", "postgres"]
  });
  assert.deepEqual(record.cliCommand, ["psql", "-U", "postgres"]);
  assert.throws(() => service.providers.get("oci").validateOciCatalogRecord({
    id: "postgres", image: "docker.io/library/postgres:17-alpine", cliCommand: ["psql", 42]
  }), /invalid cliCommand/);
  const withoutCli = service.providers.get("oci").validateOciCatalogRecord({ id: "nginx", image: "docker.io/library/nginx:1.29-alpine" });
  assert.deepEqual(withoutCli.cliCommand, []);
});

test("an unavailable provider does not allow CLI installation or execution on the host", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.appServer = { getService: async () => null };
  configured.readState = async () => ({ boxTools: { tool: { boxId: "box", generation: "gen" } } });
  await assert.rejects(configured.launch("cli", "tool"), /Box provider unavailable/);
});

test("openOciCli requires the container to be installed, have a cliCommand, and be running", async () => {
  const configured = Object.create(AppCenterService.prototype);
  configured.readState = async () => ({ ociContainers: {} });
  await assert.rejects(() => configured.providers.get("oci").openOciCli("redis"), /not installed/);

  configured.readState = async () => ({ ociContainers: { redis: { name: "Redis", cliCommand: [] } } });
  await assert.rejects(() => configured.providers.get("oci").openOciCli("redis"), /does not have an interactive CLI/);

  configured.readState = async () => ({ ociContainers: { redis: { name: "Redis", cliCommand: ["redis-cli"] } } });
  configured.providers.get("oci").inspectOciContainer = async () => ({ running: false });
  await assert.rejects(() => configured.providers.get("oci").openOciCli("redis"), /must be running/);
});

test("OCI catalog record validation leaves missing sizes unknown and formats a human size", () => {
  const withSize = service.providers.get("oci").validateOciCatalogRecord({ id: "redis", image: "docker.io/library/redis:7.4-alpine", sizeBytes: 41943040 });
  assert.equal(withSize.sizeBytes, 41943040);
  assert.equal(withSize.size, "40 MB");
  const withoutSize = service.providers.get("oci").validateOciCatalogRecord({ id: "nginx", image: "docker.io/library/nginx:1.29-alpine" });
  assert.equal(withoutSize.sizeBytes, null);
  assert.equal(withoutSize.size, null);
});

test("Windows catalog record validation leaves missing sizes unknown and formats a human size", () => {
  const record = {
    id: "notepad-plus-plus", url: "https://example.com/npp.exe",
    sha256: "a".repeat(64), executablePath: "Program Files/Notepad++/notepad++.exe", installAction: "install_exe"
  };
  const withSize = service.providers.get("windows").validateWindowsCatalogRecord({ ...record, sizeBytes: 52428800 });
  assert.equal(withSize.size, "50 MB");
  const withoutSize = service.providers.get("windows").validateWindowsCatalogRecord(record);
  assert.equal(withoutSize.sizeBytes, null);
});

test("Flatpak catalog record validation rejects malformed application ids and leaves missing sizes unknown", () => {
  const record = service.providers.get("flatpak").validateFlatpakCatalogRecord({ id: "org.mozilla.firefox", name: "Firefox", sizeBytes: 328394240 });
  assert.equal(record.provider, "flatpak");
  assert.equal(record.repository, "appmage-flatpak");
  assert.equal(record.size, "313 MB");
  assert.throws(() => service.providers.get("flatpak").validateFlatpakCatalogRecord({ id: "not-reverse-dns" }), /Invalid curated Flatpak/);
  assert.throws(() => service.providers.get("flatpak").validateFlatpakCatalogRecord({ id: "" }), /Invalid curated Flatpak/);
  const withoutSize = service.providers.get("flatpak").validateFlatpakCatalogRecord({ id: "org.gimp.GIMP" });
  assert.equal(withoutSize.sizeBytes, null);
});

test("browseFlatpak resolves the curated OSPortal catalog, not raw flatpak remote-ls", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/FlatpakSource.js"), "utf8");
  const method = source.slice(source.indexOf("async browse"), source.indexOf("async browse") + 900);
  assert.doesNotMatch(method, /this\.flatpak\(\["remote-ls"/);
  assert.match(method, /loadManagedCatalog/);
  assert.match(method, /enabledRepository\("flatpak", "appmage-flatpak"\)/);
});

test("application details never inject unrelated placeholder screenshots", () => {
  const serviceSource = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/AppCenterService.js"), "utf8");
  const clientSource = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.doesNotMatch(`${serviceSource}\n${clientSource}`, /images\.unsplash\.com/);
  assert.match(serviceSource, /screenshots: \[\]/);
  assert.match(clientSource, /Array\.isArray\(details\.screenshots\)/);
});

test("Manage renders update actions without destructive removal controls", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /app\.updateAvailable.*ac-update/s);
  // Update buttons run the same install/remove/update command as every other change, with the operation chosen from the button.
  assert.match(source, /contains\("ac-update"\) \? "update"/);
  assert.match(source, /"appcenter\.app\.change"/);
});

test("flatpak install never passes --noninteractive, which silently suppresses all progress output", () => {
  // Confirmed empirically: `flatpak install --user --noninteractive -y ...`
  // prints only bare "Installing X" lines with no percentage or object-count
  // numbers at all, so the install task's stdout percentage/count parsing
  // (below) never has anything to match and progress jumps straight from 0%
  // to done/failed. Dropping --noninteractive (while still passing -y and
  // closing stdin so flatpak never blocks on a TTY prompt) restores real
  // incremental "NN%" and "current/total" output.
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/FlatpakSource.js"), "utf8");
  const installBlock = source.slice(source.indexOf('const args = [operation, "--user"'), source.indexOf("child.stdout.on"));
  assert.doesNotMatch(installBlock, /--noninteractive/);
  assert.match(installBlock, /\[operation, "--user", "-y"\]/);
  assert.match(installBlock, /stdio: \["ignore", "pipe", "pipe"\]/);
});

test("container logs and details modals use the styled, correctly-parented ac-modal-backdrop, not the unstyled ac-details-modal that rendered invisibly", () => {
  // "ac-details-modal" matched zero rules in the stylesheet (only
  // "ac-modal-backdrop" has position/z-index/centering CSS) and was appended
  // to document.body instead of this.workspaceHost, so the modal rendered
  // outside the App Center's own stacking context with no positioning at
  // all -- clicking "Logs" appeared to silently do nothing.
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.doesNotMatch(source, /document\.body\.querySelector\(".ac-details-modal"\)/);
  assert.doesNotMatch(source, /modal\.className = "ac-details-modal"/);
  const methodStart = source.indexOf("async showContainerLogs");
  const method = source.slice(methodStart, source.indexOf("\n  }\n", methodStart));
  assert.match(method, /modal\.className = "ac-modal-backdrop"/);
  assert.match(method, /this\.workspaceHost\.appendChild\(modal\)/);
  assert.match(source, /updateDetailModal\(task, appId\) \{\s*const modal = this\.workspaceHost\.querySelector\("\.ac-modal-backdrop"\)/);
});

test("container Open uses the common launch command and CLI remains a separate control", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /app[.]running && app[.]cliCommand[?][.]length/);
  assert.doesNotMatch(source, /ac-container-open|openExternalUrl|window[.]open[(]/);
  for (const button of ["button", "launchBtn"]) {
    assert.ok(source.includes(`this.runCommand("appcenter.app.launch", { provider: ${button}.dataset.provider, id: ${button}.dataset.id })`));
  }
});

test("container logs poll for fresh output instead of showing a static one-shot snapshot", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  const methodStart = source.indexOf("async showContainerLogs");
  const method = source.slice(methodStart, source.indexOf("\n  }\n", methodStart));
  assert.match(method, /setInterval\(async \(\) => \{/);
  assert.match(method, /AppCenterRpc\.getContainerLogs/);
  assert.match(method, /clearInterval\(tailTimer\)/);
  // Stopping (close button or backdrop click) must clear the interval, not
  // just remove the DOM node, or the poll keeps running after the modal closes.
  assert.match(method, /stopTailing = \(\) => \{ clearInterval\(tailTimer\); modal\.remove\(\); \}/);
});

test("the installation queue shows the resolved app name, not the raw catalog id", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /taskDisplayName\(task\)/);
  assert.doesNotMatch(source, /task\.message \|\| task\.appId \|\| task\.type/);
  const method = source.slice(source.indexOf("taskDisplayName(task)"), source.indexOf("taskDisplayName(task)") + 500);
  assert.match(method, /match\?\.name \|\| task\.message \|\| rawId \|\| task\.type/);
});

test("only installed application records fall back to a launch action", () => {
  assert.equal(canLaunchCatalogRecord({ installed: true, contentType: "app" }), true);
  assert.equal(canLaunchCatalogRecord({ installed: true, contentType: "widget" }), false);
  assert.equal(canLaunchCatalogRecord({ installed: true, contentType: "container" }), false);
  assert.equal(canLaunchCatalogRecord({ installed: true, contentType: "container", capabilities: { launch: true } }), false);
  assert.equal(canLaunchCatalogRecord({ installed: true, contentType: "app", capabilities: { launch: false } }), false);
});

test("featured content uses a controlled single-slide carousel and responsive tools", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  assert.match(source, /ac-featured-viewport/);
  assert.match(source, /ac-carousel-prev/);
  assert.match(source, /ac-carousel-next/);
  assert.match(source, /\.ac-featured-slide\{flex:0 0 100%/);
  // The filters are one slim row of chips under the title bar (search moved into it).
  assert.match(source, /\.ac-filterbar\{position:sticky/);
  assert.match(source, /\.ac-list-actions\{max-inline-size:440px\}/);
  assert.match(source, /\.ac-card-actions\{display:grid;grid-template-columns:repeat\(2/);
});

test("view changes replace stale catalog content before awaiting RPC data", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../../app-center/src/client/components/OsAppCenterApp.js"), "utf8");
  const changeView = source.slice(source.indexOf("async changeView(view)"), source.indexOf("async loadApps("));
  assert.match(changeView, /this\.renderViewLoading\(/);
  assert.ok(changeView.indexOf("this.renderViewLoading(") < changeView.indexOf("await this.loadApps"));
  assert.match(source, /ac-loading-spinner/);
});

test("native application lifecycle uses runtime identities and the active Wayland generation", () => {
  const appCenter = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/app-center/WineSource.js"), "utf8");
  const registry = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/DesktopAppRegistryService.js"), "utf8");
  const windows = fs.readFileSync(path.join(import.meta.dirname, "../src/server/services/DesktopWindowService.js"), "utf8");
  const dock = fs.readFileSync(path.join(import.meta.dirname, "../../desktop-shell/src/client/components/panel/OsDesktopDock.js"), "utf8");

  assert.doesNotMatch(appCenter, /getprop", "waydroid\.wayland_display/);
  assert.match(androidMethod("launch"), /runUserCommand\([\s\S]*"waydroid", "app", "launch", appId[\s\S]*if \(!result\.success\) throw/);
  assert.match(appCenter, /icon: installed\.get\(app\.id\)\?\.icon \|\| app\.icon/);
  assert.deepEqual(service.providers.get("windows").windowIds({ executablePath: "Apps/Editor.exe" }), ["Editor.exe"]);
  assert.match(registry, /managed\.nativeAppIds/);
  assert.match(windows, /app\.nativeAppIds\.some\([\s\S]*?=== rawAppId/);
  assert.match(dock, /iconIdentity[\s\S]*oldIcon\.outerHTML = newIcon/);
});

test("native apps receive usable targeted server decorations", () => {
  const config = fs.readFileSync(path.join(import.meta.dirname, "../../../../../mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
  assert.match(config, /^title_height = (?!0$)\d+$/m);
  assert.match(config, /reverse-DNS package format/);
  assert.match(config, /rule_002 = .*\\\\\.exe\$/);
});

test("a script-dependent tool is blocked before a task or first-use Box can be created", async () => {
  const tool = { id: "cli", package: "@railway/cli", command: "railway" };
  const configured = Object.create(AppCenterService.prototype);
  configured.enabledRepository = async () => ({ id: "tools" });
  configured.loadManagedCatalog = async () => ({ schemaVersion: 1, tools: [tool] });
  configured.readState = async () => ({});
  const [entry] = await configured.providers.get("cli").browse();
  assert.equal(entry.available, false);
  assert.equal(entry.runtimeState, "unsupported");
  const source = configured.providers.get("cli");
  await assert.rejects(source.resolveCliRecord(tool.id), /unsupported install script/);
  source.task = () => assert.fail("Unsupported recipe reached Task Runner");
  await assert.rejects(source.run("install", tool.id), /unsupported install script/);
  configured.readState = async () => ({ boxTools: { [tool.id]: tool } });
  await assert.rejects(source.run("update", tool.id), /unsupported install script/);
  source.browse = () => assert.fail("Removing an installed tool must work offline");
  source.task = operation => operation;
  assert.equal(await source.run("uninstall", tool.id), "uninstall");
});

test("parallel app tasks preserve unrelated installations and fail closed on corrupt state", async t => {
  const root = fs.mkdtempSync("/tmp/boxes-state-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = Object.create(AppCenterService.prototype);
  service.statePath = path.join(root, "state.json");
  await Promise.all(["a","b","c"].map(id => service.writeState({ boxTools: { [id]: { id } } }, "boxTools", id)));
  await service.writeState({}, "boxTools", "b");
  assert.deepEqual(Object.keys((await service.readState()).boxTools).sort(), ["a","c"]);
  fs.writeFileSync(service.statePath, "{");
  await assert.rejects(service.writeState({}, "boxTools", "a"), SyntaxError);
  assert.equal(fs.readFileSync(service.statePath, "utf8"), "{");
});

test("Android balanced lifecycle keeps open windows and always-on Boxes awake", async () => {
  const configured = Object.create(AndroidBox.prototype);
  const requests = [];
  const box = { id: "box", box: { lifecycle: "balanced" } };
  const windows = [{ nativeAppId: "waydroid.org.example.App" }];
  configured.log = { info() {} };
  configured.server = { getService: () => ({ listWindows: () => windows, readState: () => ({}) }) };
  configured.manager = {
    exclusive: (_, fn) => fn(), find: () => box, publish: (_, health) => requests.push(health),
    android: { active: box }
  };
  configured.request = (_, action) => requests.push(action);
  configured.status = async () => ({ stdout: requests.includes("freeze") ? "Container: FROZEN" : "Container: RUNNING" });
  configured.androidLastActivityAt = 1;
  await configured.autoFreezeIdleAndroid();
  windows.length = 0;
  await configured.autoFreezeIdleAndroid();
  configured.androidLastActivityAt = 1;
  box.box.lifecycle = "always";
  await configured.autoFreezeIdleAndroid();
  assert.deepEqual(requests, []);
  box.box.lifecycle = "balanced";
  await configured.autoFreezeIdleAndroid();
  assert.deepEqual(requests, ["freeze", "paused"]);
  configured.androidLastActivityAt = 1;
  await configured.autoFreezeIdleAndroid();
  assert.deepEqual(requests, ["freeze", "paused", "verify", "paused"]);
  assert.match(androidMethod("ensureSession"), /"persist\.waydroid\.suspend", "false"/);
});

test("only a registered source contributes formats and curation cannot change its permissions or identity", () => {
  const formats = service.providers.select().flatMap(source => source.formats);
  assert.equal(new Set(formats.map(item => item.id)).size, formats.length);
  assert.ok(formats.every(item => item.name && item.id && item.icon));
  assert.ok(formats.some(item => item.id === "windows-wine"));
  assert.ok(!formats.some(item => item.id === "windows-vm"));
  const record = { provider: "cli", id: "blocked", capabilities: { install: false } };
  const [result] = service.applyCuration([record], { entries: [{ provider: "cli", appId: "blocked",
    overrides: { name: "Curated", provider: "flatpak", id: "other", capabilities: { install: true } } }] });
  assert.equal(result.name, "Curated");
  assert.equal(result.id, record.id);
  assert.equal(result.provider, record.provider);
  assert.equal(result.capabilities.install, false);
});

test("a missing pinned base offers setup for an explicit package search without creating a Box", async () => {
  const center = Object.create(AppCenterService.prototype);
  center.commandExists = async () => true;
  center.loadCurationPolicy = async () => ({});
  const calls = [];
  const plan = { box: { name: "ubuntu", profile: "ubuntu", isDefault: true, create: true, access: { display: true } }, runtimeBytes: 29793821 };
  center.boxes = async () => ({
    installedPackages: () => [], list: async () => [],
    searchPackages: async () => { throw Object.assign(new Error("missing"), { code: "BOX_BASE_MISSING" }); },
    catalogSetup: async profile => { calls.push(profile); return plan; }
  });
  for (const result of [await center.browse({ type: "ubuntu" }), await center.search("hello", "ubuntu")]) {
    assert.deepEqual(result, { apps: [], total: 0, providerErrors: [], catalogSetup: plan });
  }
  assert.deepEqual(calls, ["ubuntu", "ubuntu"]);
  center.boxes = async () => ({
    installedPackages: () => [], list: async () => [],
    searchPackages: async () => { throw new Error("signature verification failed"); }
  });
  await assert.rejects(center.search("hello", "ubuntu"), /signature verification failed/);
});

test("a cached package with a missing image can only preview setup of the absent default", async () => {
  const center = Object.create(AppCenterService.prototype);
  const calls = [];
  let failure = "BOX_BASE_MISSING";
  center.commandExists = async () => true;
  center.boxes = async () => ({
    find: async name => name === "named" ? { id: name, box: { profile: "arch" } } : undefined,
    changePackage: async (key, request) => {
      assert.equal(request.approved, undefined);
      throw Object.assign(new Error("unavailable"), { code: failure });
    },
    catalogSetup: async profile => { calls.push(profile); return { box: { profile }, runtimeBytes: 123 }; }
  });
  const result = await center.planInstall("arch", "tree");
  assert.equal(result.executable, false);
  assert.equal(result.catalogSetup.runtimeBytes, 123);
  assert.equal(result.transaction, undefined);
  assert.deepEqual(result.actions, []);
  await assert.rejects(center.planInstall("arch", "tree", undefined, "named"), { code: failure });
  center.commandExists = async () => false;
  await assert.rejects(center.planInstall("arch", "tree"), { code: failure });
  center.commandExists = async () => true;
  failure = "BOX_DISK_FULL";
  await assert.rejects(center.planInstall("arch", "tree"), { code: failure });
  assert.deepEqual(calls, ["arch"]);
});

test("session-local catalogue hints are passive, policy filtered and open App Center for review", async () => {
  const { CatalogSearchProvider } = await import("../src/server/search/providers/CatalogSearchProvider.js");
  const { PackageCatalog } = await import("../../machines/src/server/services/machines/boxes/BoxPackages.js");
  const { catalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const center = Object.create(AppCenterService.prototype);
  let reads = 0;
  center.appServer = { getService(name) {
    reads++;
    assert.equal(name, "DesktopAppRegistryService");
    return { launchApp: (app, options) => ({ app, options }) };
  } };
  const search = new CatalogSearchProvider(center.appServer);
  assert.deepEqual(search.search("calc"), []);
  const expires = Date.now() + 60000;
  const rows = ["calc", "calc-a", "calc-b", "calc-c", "calc-d", "calc-e", "calc-f", "calc-g", "calc", "linux-image", "foo-dkms", "bad/path"];
  const tsv = rows.map(name => name + "\t1.0\tmath\tCalculator").join("\n");
  const catalog = new PackageCatalog();
  center.publishHints(center.providers.get("ubuntu").definition, {
    rows: catalog.hintNames(tsv), installed: ["calc-b"], revision: 1, expires
  }, { entries: [{ provider: "ubuntu", appId: "calc-a", decision: "block" }] });
  assert.deepEqual(search.search("cal", { limit: 5 }).map(hit => hit.title), ["calc", "calc-c", "calc-d", "calc-e", "calc-f"]);
  assert.equal(search.search("linux").length + search.search("foo").length + search.search("bad").length, 0);
  assert.deepEqual(search.search("calc", { mention: true }), []);
  assert.equal(search.search("install calc", { mention: true })[0].ref.kind, "package");
  for (const provider of ["android", "cli", "windows", "arch"]) {
    center.publishHints(center.providers.get(provider).definition, {
      rows: [{ id: "org.example", name: "Example Editor" }, { id: "already", name: "Example installed", installed: true }], expires
    }, {});
  }
  assert.equal(search.search("Example").length, 4);
  assert.equal(search.search("install Example Editor", { mention: true }).length, 4);
  assert.deepEqual(new CatalogSearchProvider({}).search("Example"), []);
  assert.equal(reads, 0);
  assert.deepEqual(await search.execute(search.search("calc")[0]), {
    app: "org.appmage.AppCenter", options: { tab: "catalog/ubuntu/ubuntu/calc" }
  });
  const hit = search.search("calc")[0];
  const indexes = catalogHints(center.appServer);
  indexes.published = new Set(["calc", "org.example"]);
  assert.equal(search.search("calc")[0].title, "calc-c");
  assert.equal(search.search("install Example Editor", { mention: true }).length, 0);
  await assert.rejects(search.execute(hit), /no longer available/);
  indexes.published = new Set();
  await assert.rejects(search.execute({ ...hit, rawId: "ubuntu/other" }), /no longer available/);
  await assert.rejects(search.execute({ rawId: "ubuntu/absent", payload: { id: "absent", provider: "ubuntu" } }), /no longer available/);
  assert.equal(indexes.get("android").contains("org.example"), true);
  center.invalidateHints("android");
  assert.equal(search.search("Example").length, 3);
  catalogHints(center.appServer).get("ubuntu").expires = 0;
  await assert.rejects(search.execute(hit), /no longer available/);
  assert.equal(reads, 1);
  assert.deepEqual(search.search("calc"), []);
});

test("idle catalogue expiry frees rows without a lookup and protects a replacement", async () => {
  const { catalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const center = Object.create(AppCenterService.prototype);
  center.appServer = {};
  const session = catalogHints(center.appServer);
  const publish = (id, revision, ttl) => center.publishHints(center.providers.get(id).definition,
    { rows: ["hello"], revision, expires: Date.now() + ttl }, {});
  publish("arch", 1, 30);
  publish("ubuntu", 1, 30);
  publish("ubuntu", 2, 60000);
  publish("android", 1, -1);
  assert.equal(session.has("android"), false);
  const replacement = session.get("ubuntu");
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(session.size, 1);
  assert.equal(session.get("ubuntu"), replacement);
  assert.equal(replacement.contains("hello"), true);
  session.clear();
  assert.equal(session.size, 0);
});

test("catalogue suggestions publish complete sorted runs without holding the UI turn", async () => {
  const { CatalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const index = new CatalogHints({}, { expires: Date.now() + 60000 });
  index.allowed = () => true;
  const rows = Array.from({ length: 90000 }, (_, n) => "package-" + String(90000 - n).padStart(5, "0"));
  const ready = index.build(rows, () => true);
  assert.deepEqual(index.lookup("package", 1), []);
  await ready;
  assert.equal(index.lookup("package", 20)[0].id, "package-00001");
  assert.equal(index.lookup("package-89999", 1)[0].id, "package-89999");
});

test("OCI Open uses the current loopback web port and the desktop URL handler", async () => {
  const configured = Object.create(AppCenterService.prototype);
  const opened = [];
  configured.appServer = { getService: async name => {
    assert.equal(name, "DesktopAppRegistryService");
    return { openUrl: url => { opened.push(url); return { id: "browser", windowInstanceId: "new" }; } };
  } };
  const source = configured.providers.get("oci");
  const record = { id: "site", webUiPort: 80, ports: [{ containerPort: 80, protocol: "tcp" }], endpoints: { 80: "127.0.0.1:1234" } };
  const state = { running: true, endpoints: { 80: "127.0.0.1:4321" } };
  source.controlOci = async () => ({ record, state });
  assert.equal(canLaunchCatalogRecord({ contentType: "container", installed: true, running: true, capabilities: { launch: true } }), true);
  const launch = await configured.launch("oci", "site");
  assert.equal(launch.windowAppId, "browser");
  assert.equal(launch.windowInstanceId, "new");
  for (const address of ["127.0.0.1:65536", "0.0.0.0:8080", "127.0.0.1:80@example.org", undefined]) {
    state.endpoints[80] = address;
    await assert.rejects(configured.launch("oci", "site"), /local web endpoint/);
  }
  record.webUiPort = null;
  await configured.launch("oci", "site");
  assert.deepEqual(opened, ["http://127.0.0.1:4321/"]);
});

test("CLI first-use engine requirements apply before download and again under the Box lock", async () => {
  const record = { id: "prisma", package: "prisma", command: "prisma", version: "7.9.1", integrity: "sha512-abc==" };
  const configured = Object.create(AppCenterService.prototype);
  const target = { id: "box", box: { network: false } };
  const boxes = {
    find: async () => target,
    installTool: async (tool, url, id, publish, options) => {
      assert.equal(id, target.id);
      options.checkAccess({ network: false });
      assert.fail("permission changed before installation");
    }
  };
  configured.readState = async () => ({});
  configured.boxes = async () => boxes;
  const source = configured.providers.get("cli");
  source.resolveCliRecord = async () => record;
  source.archive = async () => assert.fail("offline target reached registry");
  await assert.rejects(source.plan(record.id, { destination: target.id }), /schema engine/);
  await assert.rejects(source.runCliInstall(record, target.id), /schema engine/);
  target.box.network = true;
  source.archive = async () => ({ url: "fixture" });
  await assert.rejects(source.runCliInstall(record, target.id), /schema engine/);
  assert.doesNotThrow(() => source.checkDestination({ package: "prettier" }, false));
});

test("CLI archive planning counts only exact Linux aliases and checks the selected platform", async t => {
  const source = Object.create(AppCenterService.prototype).providers.get("cli");
  const record = { package: "@fixture/tool", version: "1.0.0" };
  const root = { dist: { tarball: "wrapper", unpackedSize: 200 }, optionalDependencies: {
    "@fixture/tool-linux-x64": "npm:@fixture/tool@1.0.0-linux-x64",
    "@fixture/tool-win32-arm64": "npm:@fixture/tool@1.0.0-win32-arm64"
  } };
  const platform = { dist: { tarball: "linux", unpackedSize: 1500, integrity: "native" }, os: ["linux"], cpu: ["x64"] };
  source.packageMetadata = async value => {
    if (value === record) return root;
    assert.deepEqual(value, { package: record.package, version: "1.0.0-linux-x64" });
    return platform;
  };
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = async key => new Response(null, { headers: { "content-length": key === "linux" ? "900" : "100" } });
  const archive = () => source.archive(record, { toolArchive: value => value });
  const plan = await archive();
  assert.equal(plan.platform.alias, true);
  assert.equal(plan.platform.integrity, "native");
  assert.equal(plan.downloadBytes, 1000);
  assert.equal(plan.stagingBytes, 4400);
  platform.cpu = ["arm64"];
  await assert.rejects(archive(), /Incompatible CLI platform/);
  root.optionalDependencies["@fixture/tool-linux-x64"] = "npm:@different/tool@1.0.0-linux-x64";
  const unknown = await archive();
  assert.equal(unknown.platform, null);
  assert.equal(unknown.downloadBytes, null);
});

test("Box inventory changes reach open views once per destination after successful publication", async t => {
  const root = fs.mkdtempSync("/tmp/boxes-notify-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = [];
  const center = Object.create(AppCenterService.prototype);
  center.statePath = path.join(root, "state.json");
  center.appServer = { io: { emit: (event, data) => events.push([event, data.id]) } };
  for (const collection of ["boxTools", "androidApps", "windowsApps"]) {
    const state = { [collection]: { editor: { id: "editor", boxId: collection } } };
    await center.writeState(state, collection, "editor");
    await center.writeState(state, collection, "editor");
    await center.writeState({}, collection, "editor");
    assert.deepEqual(events.splice(0), Array(3).fill(["boxes-changed", collection]));
  }
  const offline = { boxTools: { tool: { boxId: "dev" } } };
  center.appServer = undefined;
  await center.writeState(offline, "boxTools", "tool");
  assert.deepEqual((await center.readState()).boxTools, offline.boxTools);
  center.appServer = { io: { emit() { throw new Error("closed"); } } };
  Object.defineProperty(center, "log", { value: { warn() {} } });
  await center.writeState({}, "boxTools", "tool");
  assert.deepEqual((await center.readState()).boxTools, {});
  await center.writeState({ ociContainers: { job: { id: "job" } } }, "ociContainers", "job");
  fs.writeFileSync(center.statePath, "{");
  await assert.rejects(center.writeState({ boxTools: { tool: { boxId: "dev" } } }, "boxTools", "tool"));
  assert.deepEqual(events, []);
});

import { AppProvider } from "../src/server/services/app-center/AppProvider.js";

test("registered providers expose the common passive and action interfaces", () => {
  const center = Object.create(AppCenterService.prototype);
  for (const [id, source] of center.providers.entries) {
    assert.ok(source instanceof AppProvider, id);
    assert.equal(source.definition.id, id);
    assert.ok(source.formats.some(format => format.id === source.definition.runtimeType), id);
    for (const method of ["available", "browse", "installed", "details", "updates", "plan"]) {
      assert.equal(typeof source[method], "function", id + "." + method);
    }
    if (!source.definition.registryOwned) assert.equal(typeof source.run, "function", id);
    if (source.definition.launcher !== false) assert.equal(typeof source.launch, "function", id);
  }
});

test("desktop and system-managed content advertise only supported operations", async () => {
  const center = Object.create(AppCenterService.prototype);
  const opened = [];
  const registry = {
    getApps: async () => ["native", "web"].map(launchMode => ({ id: launchMode, name: launchMode, launchMode })),
    launchApp: async id => opened.push(id)
  };
  center.appServer = { getService: async name => name === "DesktopAppRegistryService" ? registry : { bundledIds: async () => new Set() } };
  center.readState = async () => ({ contentExtensions: ["theme.test"] });
  center.portalBaseUrl = "https://example.invalid";
  center.fetchCatalogJson = async () => ({ schemaVersion: 1, apps: [{ id: "theme.test", contentType: "theme", name: "Test" }] });
  const apps = await center.listInstalled("desktop", { visibility: {} });
  assert.equal(apps.length, 2);
  for (const app of apps) {
    assert.equal(app.capabilities.update, false);
    assert.equal(app.capabilities.remove, false);
    assert.equal(app.capabilities.launch, true);
    await center.launch("desktop", app.id);
  }
  assert.deepEqual(opened, ["native", "web"]);
  const [theme] = await center.listInstalled("appmage", { visibility: {} });
  assert.equal(theme.capabilities.update, false);
  assert.equal(theme.capabilities.apply, true);
  assert.equal(theme.capabilities.remove, true);
});

test("Flatpak updates and removals serialize per user while other providers run", async () => {
  const started = [];
  const tasks = [];
  const runner = {
    createTask() {
      const task = { id: String(tasks.length) };
      tasks.push(task);
      return task;
    },
    updateTask() {}, broadcastTasks() {}
  };
  const session = () => Object.assign(Object.create(AppCenterService.prototype), {
    operationQueue: [], runningOperations: 0, maxConcurrentOperations: 2,
    appServer: { getService: async () => runner }, inventoryChanged: async () => {}
  });
  const center = session();
  const source = center.providers.get("flatpak");
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  await source.task("update", null, async () => { started.push("update"); await gate; });
  await source.task("uninstall", "org.example.Editor", async () => { started.push("remove"); });
  await center.providers.get("oci").task("install", "other", async () => { started.push("oci"); });
  await session().providers.get("flatpak").task("install", "org.example.Editor", async () => { started.push("second user"); });
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.deepEqual(started, ["update", "oci", "second user"]);
    assert.equal(tasks[1].status, "pending");
  } finally { resume(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.at(-1), "remove");
  assert.ok(tasks.every(task => task.status === "completed"));
  assert.equal(center.runningOperationGroups.size, 0);
});

test("Flatpak admission checks the same private installation as exports before spawning", async () => {
  for (const [override, expected] of [["/volume with spaces/apps", "/volume with spaces/apps"], [undefined, "/data/flatpak"]]) {
    const center = Object.create(AppCenterService.prototype);
    center.userEnv = { HOME: "/home/test", XDG_DATA_HOME: "/data", FLATPAK_USER_DIR: override };
    const source = center.providers.get("flatpak");
    source.task = (_operation, _id, execute) => execute();
    source.browse = async id => [{ id, sizeBytes: 250 }];
    center.checkDiskSpace = async (name, bytes, target) => {
      assert.equal(target, expected);
      assert.equal(bytes, 250 + 1024 ** 3);
      assert.equal(source.desktopDirectory, path.join(target, "exports/share/applications"));
      throw new Error("capacity refused");
    };
    await assert.rejects(source.run("install", "org.example.App"), /capacity refused/);
  }
});

test("capacity checks use existing storage without creating a deployment on denial", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "flatpak space "));
  try {
    const target = path.join(root, "missing", "flatpak");
    await assert.rejects(service.checkDiskSpace("Editor", Number.MAX_SAFE_INTEGER, target), /Not enough disk space/);
    assert.deepEqual(await fs.promises.readdir(root), []);
    await service.checkDiskSpace("Editor", 1, target);
    assert.deepEqual(await fs.promises.readdir(root), []);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test("Flatpak fallback launches only user installations and rejects option-shaped IDs", async () => {
  const center = Object.create(AppCenterService.prototype);
  const commands = [];
  const processService = { launchUserCommand: async command => {
    commands.push(command);
    return { success: true };
  } };
  center.appServer = { getService: async name => name === "DesktopAppRegistryService" ? { getApps: async () => [] } : processService };
  await center.launch("flatpak", "org.example.Editor");
  await assert.rejects(center.launch("flatpak", "--system"), /Invalid Flatpak/);
  await assert.rejects(center.launch("flatpak", "org.example.Editor", { filePath: "relative" }), /absolute/);
  await center.launch("flatpak", "org.example.Editor", { filePath: "/tmp/My file" });
  assert.deepEqual(commands, [["flatpak", "run", "--user", "org.example.Editor"],
    ["flatpak", "run", "--user", "--file-forwarding", "org.example.Editor", "@@", "/tmp/My file", "@@"]]);
});

test("a new provider completes discovery through removal with the shared queue and inventory", async () => {
  const center = Object.create(AppCenterService.prototype);
  const tasks = [], published = [];
  const runner = {
    createTask(type, message) {
      const task = { id: String(tasks.length), type, message };
      tasks.push(task);
      return task;
    },
    updateTask() {}, broadcastTasks() {}
  };
  class Fixture extends AppProvider {
    static definition = { id: "fixture", runtimeType: "fixture", name: "Fixture" };
    version = 0;
    async browse() {
      return [{ provider: "fixture", runtimeType: "fixture", id: "editor", name: "Editor",
        available: true, installed: Boolean(this.version), version: String(this.version) }];
    }
    async installed() { return this.version ? this.browse() : []; }
    async updates() { return this.version === 1 ? this.installed() : []; }
    async launch(id) {
      if (!this.version) throw new Error("Not installed");
      return { id, version: this.version };
    }
    run(operation, id) {
      return this.task(operation, id, async () => { this.version = operation === "uninstall" ? 0 : this.version + 1; });
    }
  }
  center.providers.entries.set("fixture", new Fixture(center));
  center.loadCurationPolicy = async () => ({ entries: [] });
  center.operationQueue = [];
  center.runningOperations = 0;
  center.maxConcurrentOperations = 1;
  center.appServer = { getService: async name => {
    if (name === "TaskRunnerService") return runner;
    assert.equal(name, "DesktopAppRegistryService");
    return { refresh: async ({ provider }) => published.push(await center.listInstalled(provider, { visibility: {} })) };
  } };
  const args = ["fixture", "editor"];
  assert.equal((await center.browse({ provider: "fixture" })).apps[0].capabilities.install, true);
  assert.equal((await center.planInstall(...args)).scope, "user");
  await assert.rejects(center.launch(...args), /Not installed/);
  for (const operation of ["install", "update", "uninstall"]) {
    const receipt = await center[operation](...args);
    await new Promise(resolve => setImmediate(resolve));
    const task = tasks.at(-1);
    assert.equal(receipt.taskId, task.id);
    assert.equal(task.status, "completed", task.error);
    assert.equal(task.progress, 100);
    assert.equal(center.activeInstalls.size, 0);
    assert.equal((await center.listUpdates("fixture")).apps.length, operation === "install" ? 1 : 0);
    if (operation !== "uninstall") assert.equal((await center.launch(...args)).version, tasks.length);
  }
  assert.deepEqual(published.map(records => records.map(record => record.version)), [["1"], ["2"], []]);
  await assert.rejects(center.launch(...args), /Not installed/);
});

test("icon discovery follows only the session's Flatpak store and data home", () => {
  const env = { HOME: "/home/test", XDG_DATA_HOME: "/var/lib/appmage/users/1234/data" };
  assert.deepEqual(IconService.sessionIconPaths(env), [
    env.XDG_DATA_HOME + "/icons", "/home/test/.local/share/icons", env.XDG_DATA_HOME + "/flatpak/exports/share/icons"
  ]);
  assert.deepEqual(IconService.sessionIconPaths({ HOME: env.HOME, FLATPAK_USER_DIR: "/custom" }),
    ["/home/test/.local/share/icons", "/custom/exports/share/icons"]);
  assert.deepEqual(IconService.sessionIconPaths({ HOME: env.HOME }),
    ["/home/test/.local/share/icons", "/home/test/.local/share/flatpak/exports/share/icons"]);
});

test("CLI updates require a newer version of the same tool in the original Box", async () => {
  const center = Object.create(AppCenterService.prototype);
  const source = center.providers.get("cli");
  const current = { id: "tool", package: "@example/tool", command: "tool", version: "1.9.0",
    integrity: "sha512-abc==", generation: "first", boxId: "original" };
  const box = { id: current.boxId, box: { network: true } };
  center.readState = async () => ({ boxTools: { tool: current } });
  center.boxes = async () => ({ find: async id => id === box.id ? box : null });
  let candidate;
  source.browse = async () => [candidate];
  source.archive = async () => assert.fail("rejected update reached download");
  source.task = async () => assert.fail("rejected update entered the queue");
  for (const change of [{ version: "1.8.9" }, { version: "1.9.0" }, { version: "1.9.0-rc.3" },
    { version: "2.0.0", package: "different" }, { version: "2.0.0", command: "different" }]) {
    candidate = { ...current, ...change, available: true };
    assert.deepEqual(await source.updates(), []);
    await assert.rejects(source.run("update", "tool"), /newer version/);
  }
  candidate = { ...current, version: "1.10.0", available: true };
  const [update] = await source.updates();
  assert.equal(update.installedVersion, "1.9.0");
  assert.equal(update.version, "1.10.0");
  current.version = "1.10.0-rc.2";
  candidate.version = "1.10.0-rc.10";
  assert.equal((await source.updates()).length, 1);
  await assert.rejects(source.runCliInstall(candidate, box.id, null, "replaced"), /changed while queued/);
  current.version = "1.10.0";
  await assert.rejects(source.runCliInstall(candidate, box.id, null, current.generation), /newer version/);
  candidate.version = "1.11.0";
  let installed;
  center.boxes = async () => ({
    find: async id => id === box.id ? box : null,
    installTool: async (tool, url, id, publish, options) => {
      assert.equal(id, box.id);
      assert.equal(options.previous.generation, "first");
      await publish({ boxId: id, generation: "second" });
    }
  });
  center.writeState = async state => { installed = state.boxTools.tool; };
  source.task = (operation, id, execute) => execute({ metadata: {} }, { updateTask() {} });
  source.archive = async () => ({ url: "fixture" });
  await source.run("update", "tool");
  assert.equal(installed.version, "1.11.0");
  assert.equal(installed.generation, "second");
  assert.equal(installed.boxId, box.id);
});

test("a browse racing a repository disable cannot republish old launcher or Assistant results", async t => {
  const { CatalogSearchProvider } = await import("../src/server/search/providers/CatalogSearchProvider.js");
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "catalog-disable-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const center = Object.create(AppCenterService.prototype);
  center.statePath = path.join(dir, "state.json");
  center.portalBaseUrl = "https://example.invalid";
  center.appServer = { getService: () => assert.fail("stale suggestion launched") };
  center.loadCurationPolicy = async () => ({ entries: [] });
  const search = new CatalogSearchProvider(center.appServer);
  const android = center.providers.get("android");
  android.available = async () => true;
  android.installed = async () => [];
  android.loadAndroidCatalog = async () => [{ id: "com.example.Calc", name: "FixtureCalc", provider: "android", available: true }];
  const browse = () => center.browse({ provider: "android" });
  await browse();
  const [before] = search.search("fixturecalc");
  assert.ok(before);
  const read = center.readState.bind(center);
  const writing = Promise.withResolvers();
  const allowWrite = Promise.withResolvers();
  center.readState = async () => {
    const snapshot = await read();
    center.readState = read;
    writing.resolve();
    await allowWrite.promise;
    return snapshot;
  };
  const disabling = center.setRepositoryEnabled("android", "fdroid", false);
  await writing.promise;
  try {
    await browse();
  } finally {
    allowWrite.resolve();
    await disabling;
  }
  assert.deepEqual(search.search("fixturecalc"), []);
  assert.deepEqual(search.search("install FixtureCalc", { mention: true }), []);
  await assert.rejects(search.execute(before), /no longer available/);
  assert.deepEqual((await browse()).apps, []);
  await center.setRepositoryEnabled("android", "fdroid", true);
  await browse();
  assert.equal(search.search("fixturecalc")[0].ref.provider, "android");
});

test("automatic hints match whole names without iterating the application catalogue", async () => {
  const { CatalogSearchProvider } = await import("../src/server/search/providers/CatalogSearchProvider.js");
  const { catalogHints, CatalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const host = {};
  const session = catalogHints(host);
  const index = new CatalogHints({ id: "android", name: "Android", runtimeType: "android" },
    { expires: Date.now() + 60000 }, session);
  index.allowed = () => true;
  const rows = [
    { name: "Éditeur · Notes", id: "notes" }, { name: "Éditeur Photos", id: "photo" },
    { name: "Éditeur · Notes", id: "notes" }, { name: "Éditeur Notes", id: "other" },
    { name: "Éditeur", id: "installed", installed: true }
  ];
  await index.build(rows, () => true);
  session.set("android", index);
  index.apps.values = () => assert.fail("full catalogue scan");
  const provider = new CatalogSearchProvider(host);
  const matches = (q, limit = 20) => provider.search(q, { limit, mention: true }).map(r => r.ref.id);
  assert.deepEqual(matches("install ÉDITEUR notes and Éditeur Photos"), ["notes", "photo", "other"]);
  assert.deepEqual(matches("install éditeur"), []);
  assert.deepEqual(matches("install éditeur notes", 1), ["notes"]);
  session.published.add("notes");
  assert.deepEqual(matches("install éditeur notes"), ["other"]);
});
