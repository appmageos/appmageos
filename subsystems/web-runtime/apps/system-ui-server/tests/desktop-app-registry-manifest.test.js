import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import DesktopAppRegistryService, { BUILTIN_APPS } from "../src/server/services/DesktopAppRegistryService.js";

test("authoritative built-in registry covers each first-party app layout and component", async () => {
  const clientDir = new URL("../src/client/", import.meta.url);
  const componentDir = new URL("../src/client/components/", import.meta.url);
  const appLayouts = (await fs.promises.readdir(clientDir))
    .filter(name => name.endsWith("-layout.js") && !["desktop-layout.js", "login-layout.js", "lock-layout.js"].includes(name))
    .sort();
  const registeredLayouts = BUILTIN_APPS.filter(app => app.route && !app.package)
    .map(app => `${app.route.slice(1)}-layout.js`).sort();
  assert.deepEqual(registeredLayouts, appLayouts,
    "a shipped app layout without BUILTIN_APPS identity is invisible to app contracts and release qualification");
  assert.equal(new Set(BUILTIN_APPS.map(app => app.id)).size, BUILTIN_APPS.length);
  for (const app of BUILTIN_APPS) {
    if (!["component", "transient"].includes(app.launchMode)) continue;
    assert.ok(app.component, `${app.id}: component launch requires a component name`);
    const source = app.componentSource ? new URL(`../../../../../${app.componentSource}`, import.meta.url) : new URL(`${app.component}.js`, componentDir);
    await assert.doesNotReject(fs.promises.access(source),
      `${app.id}: registry component source must exist`);
    if (app.layoutSource) await assert.doesNotReject(fs.promises.access(new URL(`../../../../../${app.layoutSource}`, import.meta.url)));
  }
});
test("Manifest-owned transient launch preserves the existing modal surface instead of creating a window", async () => {
  const app = BUILTIN_APPS.find(app => app.id === "org.appmage.Screenshot");
  assert.equal(app.launchMode, "transient"); assert.equal(app.route, null);
  const requests = [];
  const registry = Object.create(DesktopAppRegistryService.prototype);
  registry.getApps = async () => [app];
  registry.appServer = { getService: async name => {
    assert.equal(name, "DesktopWindowService");
    return { openTransientSurface: async request => requests.push(request) };
  } };
  assert.deepEqual(await registry.launchApp(app.id), { success: true, mode: "overlay" });
  assert.deepEqual(requests, [{ component: "screenshot", lane: "modal", source: { coordinateSpace: "screen" }, anchor: {}, placement: "center",
    behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true }, props: {} }]);
});

// systemd-sysext merge/refresh remounts /usr, but an already-running
// backend process keeps the mount namespace it started in — a plain
// fs.readdir("/usr/share/applications") never sees a subsystem's
// newly-appeared .desktop file no matter how many times refresh() re-runs.
// appmage-subsystemctl's refresh_extensions() writes a fresh listing of
// just the two /usr-rooted applicationDirs entries to a manifest file
// (plain writable state, unaffected by the stale mount) from the
// privileged path that has a live view right after the remount; refresh()
// must read from that manifest for those two directories instead of
// scanning them live. See project/docs/architecture/specs/
// desktop-app-registry-live-refresh.md for the full incident writeup.

function makeAppServer() {
  return {
    getService: async () => { throw new Error("no service in test harness"); },
    getEventManager: () => ({ emit: () => {} }),
    io: null
  };
}

async function withTempManifest(contents, fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "desktop-manifest-test-"));
  const manifestPath = path.join(dir, "manifest.json");
  await fs.promises.writeFile(manifestPath, JSON.stringify(contents));
  try {
    await fn(manifestPath);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

test("refresh() reads /usr/share/applications entries from the manifest, not a live scan", async () => {
  const manifest = {
    "/usr/share/applications": {
      "OwnedFixture.desktop": "[Desktop Entry]\nType=Application\nName=OwnedFixture\nExec=owned-fixture\nCategories=Utility;",
      "winecfg.desktop": "[Desktop Entry]\nType=Application\nName=Wine config\nExec=winecfg",
      "Waydroid.desktop": [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Waydroid",
        "Exec=waydroid",
        "Icon=waydroid",
        "Categories=Utility;"
      ].join("\n")
    }
  };

  await withTempManifest(manifest, async (manifestPath) => {
    const service = new DesktopAppRegistryService(makeAppServer(), { watch: false, manifestPath });
    await service.refreshPromise;
    const apps = await service.getApps();
    const waydroid = apps.find(app => app.name === "Waydroid" && app.launchMode === "native");
    assert.equal(waydroid, undefined);
    assert.equal(apps.some(a => a.id === "winecfg"), false);
    assert.equal(apps.find(a => a.name === "OwnedFixture")?.command, "owned-fixture");
  });
});

test("refresh() tolerates a missing manifest by falling back to a live scan for /usr dirs", async () => {
  const service = new DesktopAppRegistryService(makeAppServer(), {
    watch: false,
    manifestPath: "/nonexistent/desktop-files-manifest.json"
  });
  await assert.doesNotReject(service.refreshPromise);
  const apps = await service.getApps();
  assert.ok(Array.isArray(apps) && apps.length > 0, "registry still builds from builtin apps + live-scanned dirs");
});

test("refresh() ignores non-.desktop keys and malformed entries in the manifest without failing", async () => {
  const manifest = {
    "/usr/share/applications": {
      "notes.txt": "not a desktop file",
      "Broken.desktop": "not actually INI-shaped content but still text"
    }
  };

  await withTempManifest(manifest, async (manifestPath) => {
    const service = new DesktopAppRegistryService(makeAppServer(), { watch: false, manifestPath });
    await assert.doesNotReject(service.refreshPromise);
    const apps = await service.getApps();
    assert.ok(!apps.some(app => app.id === "notes.txt"), "non-.desktop manifest keys must never be parsed as apps");
  });
});

test("warm launcher reads are local and mutations republish only the affected source", async t => {
  const calls = [];
  const registry = Object.create(DesktopAppRegistryService.prototype);
  registry.log = { info() {}, warn() {}, debug() {} };
  const record = id => ({ id, provider: "one", contentType: "app" });
  const data = {
    one: [record("host"), { ...record("duplicate"), desktopCommandId: "org.host" },
      { ...record("private"), hidden: true }, record("export")],
    two: Array.from({ length: 1000 }, (_, i) => ({ ...record("app" + i), provider: "two" }))
  };
  const center = {
    getHiddenApps: async () => ({}),
    providers: { select: source => (source === "all" ? ["one", "two"] : [source]).map(id => ({ definition: { id } })) },
    listInstalled: async id => {
      calls.push(id);
      if (!data[id]) throw new Error("offline");
      return data[id];
    }
  };
  let events = 0;
  registry.appServer = {
    ...makeAppServer(),
    io: { emit: () => events++ },
    getService: async id => id === "AppCenterService" ? center :
      { isOffered: async () => false, getSettings: async () => ({}) }
  };
  registry.findSessionUser = () => "test";
  registry.hostApps = [{ id: "host", name: "Local", rawCommand: "flatpak run org.host" }];
  registry.scanInventory = async () => assert.fail("unexpected host scan");
  await registry.refresh({ provider: "all" });
  assert.equal(registry.apps.length, 1002);
  const { catalogHints } = await import("../src/server/services/app-center/CatalogHints.js");
  const indexes = catalogHints(registry.appServer);
  assert.ok(indexes.published.has("host") && indexes.published.has("export"));
  assert.equal(registry.apps.find(app => app.id === "host").name, "Local");
  const start = performance.now();
  for (let i = 0; i < 1000; i++) assert.equal((await registry.getApps()).length, 1002);
  t.diagnostic("1000 cached reads of 1002 entries in " + (performance.now() - start).toFixed(2) + " ms");
  assert.deepEqual(calls, ["one", "two"]);
  data.one = null;
  await assert.rejects(registry.refresh({ provider: "one" }), /offline/);
  assert.equal((await registry.getApps()).length, 1002);
  data.one = [];
  await registry.refresh({ provider: "one" });
  assert.equal((await registry.getApps()).some(app => app.id === "export"), false);
  assert.deepEqual(calls, ["one", "two", "one", "one"]);
  assert.equal(events, 2);
  assert.equal(indexes.published.has("export"), false);
});

test("only visible installed user Flatpaks enrich the launcher from session exports", async () => {
  const { default: AppCenterService } = await import("../src/server/services/AppCenterService.js");
  await withTempManifest({}, async manifest => {
    const env = { XDG_DATA_HOME: path.dirname(manifest), HOME: "/home/test" };
    const dir = path.join(env.XDG_DATA_HOME, "flatpak/exports/share/applications");
    await fs.promises.mkdir(dir, { recursive: true });
    const id = "org.example.Editor";
    const other = "org.example.Other";
    for (const name of [id, other]) {
      await fs.promises.writeFile(path.join(dir, name + ".desktop"), [
        "[Desktop Entry]", "Name=Editor", "Icon=local-editor", "MimeType=text/plain;",
        "Exec=/usr/bin/flatpak run " + name + " %f", "StartupWMClass=EditorWindow", "Keywords=edit;"
      ].join("\n"));
    }
    const center = Object.create(AppCenterService.prototype);
    const registry = Object.create(DesktopAppRegistryService.prototype);
    let hidden = false, installed = true, calls = 0;
    center.userEnv = env;
    center.getHiddenApps = async () => hidden ? { flatpak: [id] } : {};
    center.run = async (cmd, args) => {
      calls++;
      assert.equal(cmd, "flatpak");
      assert.deepEqual(args.slice(0, 3), ["list", "--user", "--app"]);
      return { stdout: installed ? id + "\tEditor\t1\ttest\t100" : "" };
    };
    registry.log = { info() {}, warn() {}, error() {} };
    registry.findSessionUser = () => "test";
    registry.hostApps = [];
    center.appServer = registry.appServer = {
      ...makeAppServer(),
      getService: async key => key === "AppCenterService" ? center : key === "DesktopAppRegistryService" ? registry :
        { isOffered: async () => false, getSettings: async () => ({}) }
    };
    const refresh = () => registry.refresh({ provider: "flatpak" });
    await refresh();
    assert.equal(registry.apps.length, 1);
    const [app] = registry.apps;
    assert.equal(app.provider, "flatpak");
    assert.equal(app.launchMode, "provider");
    assert.equal(app.icon, "local-editor");
    assert.deepEqual(app.mimeTypes, ["text/plain"]);
    assert.deepEqual(app.nativeAppIds, ["EditorWindow"]);
    assert.ok(app.aliases.includes("edit"));
    for (let i = 0; i < 100; i++) await registry.getApps();
    assert.equal(calls, 1);
    hidden = true;
    await refresh();
    assert.deepEqual(registry.apps, []);
    hidden = false;
    registry.hostApps = [{ id, name: "Host" }];
    await refresh();
    assert.deepEqual(registry.apps.map(item => item.name), ["Host"]);
    registry.hostApps = [];
    installed = false;
    await refresh();
    assert.deepEqual(registry.apps, []);
    assert.ok(!registry.resolveApplicationDirs().some(dir => dir.endsWith("/.local/share/flatpak/exports/share/applications")));
  });
});
