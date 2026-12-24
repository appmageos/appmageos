import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import SubsystemService from "../src/server/services/SubsystemService.js";

class TestSubsystemService extends SubsystemService {
  constructor(config = {}) {
    super({ getContextManager: () => null }, config);
    this.local = [];
  }

  async run(args) {
    if (args[0] === "list") return this.local;
    if (args[0] === "status") return { id: args[1], installed: false, enabled: false };
    return { ok: true, args };
  }
}

test("SubsystemService discovers installable subsystem IDs from artifact manifest", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.equal(url, "http://portal.test/artifacts/subsystems/manifest.json");
    return {
      ok: true,
      async json() {
        return {
          schemaVersion: 1,
          subsystems: [null, { id: "android" }, { id: "windows" }, { id: ["windows"] }, {
            id: "linux-apps",
            name: "Linux Apps",
            payloadUrl: "http://portal.test/artifacts/subsystems/appmage-linux-apps.payload.json",
            artifacts: {
              raw: { file: "appmage-linux-apps.raw.zst" }
            }
          }]
        };
      }
    };
  };

  try {
    const service = new TestSubsystemService({ updateUrl: "http://portal.test/artifacts/subsystems" });
    service.local = [{ id: "android", installed: true, enabled: false, runtimeReason: "extension-disabled" }];

    assert.deepEqual((await service.discoverAvailableSubsystems()).map(item => item.id), ["linux-apps"]);
    const list = await service.list();
    assert.deepEqual(list.map(item => item.id), ["linux-apps"]);
    for (const id of ["android", "windows"]) {
      await assert.rejects(() => service.validate(id), /Machines/);
      await assert.rejects(() => service.status(id), /Machines/);
      await assert.rejects(() => service.validate([id]), /Unsupported subsystem/);
    }
    assert.equal(list.find(item => item.id === "linux-apps").available, true);
    await service.validate("linux-apps");
    await assert.rejects(() => service.validate("bad/id"), /Unsupported subsystem/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SubsystemService derives artifacts from the active OSPortal URL", async () => {
  const appServer = {
    getContextManager: () => null,
    async getService(name) {
      assert.equal(name, "OSSupernet");
      return { getPortalUrl: async () => "https://preview.portal.example/" };
    }
  };
  const service = new SubsystemService(appServer, {});
  assert.equal(await service.resolveUpdateUrl(), "https://preview.portal.example/artifacts/subsystems");
});

test("Android runtime persists windowed mode and a VM-only graphics fallback", () => {
  const androidRoot = path.join(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/appmage");
  const configure = fs.readFileSync(path.join(androidRoot, "configure_waydroid_cfg.py"), "utf8");
  const runtime = fs.readFileSync(path.join(androidRoot, "appmage-android-box"), "utf8");
  assert.match(configure, /persist\.waydroid\.multi_windows", "true"/);
  assert.doesNotMatch(configure, /set\("properties", "persist\.waydroid\.multi_window"/);
  assert.match(configure, /"ro\.hardware\.egl", "swiftshader"/);
  assert.match(configure, /"0x1af4"/);
  assert.match(runtime, /waydroid upgrade -o/);
});

test("privileged Android removal is package-scoped and refuses system paths", () => {
  const rootd = fs.readFileSync(path.join(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"), "utf8");
  const android = fs.readFileSync(path.join(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/appmage/appmage_dbus_server/android_box.py"), "utf8");
  assert.match(rootd, /def AndroidBox/);
  assert.doesNotMatch(rootd, /def AndroidPackageRemove/);
  assert.match(android, /item\.startswith\("\/data\/app\/"\)/);
  assert.match(android, /"uninstall", "--user", "0", package/);
});

test("subsystem elevation is session-agent mediated and rebuild-proof", () => {
  const root = path.join(import.meta.dirname, "../../../../..");
  const service = fs.readFileSync(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/services/SubsystemService.js"), "utf8");
  const rootd = fs.readFileSync(path.join(root, "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"), "utf8");
  const table = fs.readFileSync(path.join(root, "mkosi.extra/usr/lib/appmage/appmage_dbus_server/authorization.py"), "utf8");
  const build = fs.readFileSync(path.join(root, "scripts/build-os.sh"), "utf8");
  const install = fs.readFileSync(path.join(root, "scripts/install-user-session-server.sh"), "utf8");
  const sync = fs.readFileSync(path.join(root, "scripts/sync-all.sh"), "utf8");

  assert.match(service, /runViaSessionAgent/);
  assert.doesNotMatch(service, /sudo[\s\S]*appmage-rootctl/);
  assert.match(rootd, /@authorization\.enforce\nclass RootService/);
  assert.match(table, /require_session_agent/);
  assert.match(table, /appmage\.session-agent/);
  assert.match(build, /session-agent[\s\S]*cargo build --release/);
  assert.match(build, /target\/release\/appmage-session-agent/);
  assert.match(install, /appmage-session-agent\.service/);
  assert.match(sync, /session-agent[\s\S]*cargo build --release/);
  assert.match(sync, /appmage-session-agent\.service/);
});
