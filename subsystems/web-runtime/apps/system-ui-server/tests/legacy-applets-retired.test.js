// The legacy `custom/` panel applets are retired. A JavaScript file in the person's home
// folder is never loaded into the panel page or served by any route; existing files are reported
// once (never deleted) and `custom/` ids leave the saved panel layout.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSDesktopInitService from "../src/server/services/OSDesktopInitService.js";
import { NOTICE_TEXT, NOTICE_TITLE, STATE_GROUP, legacyAppletsDir, retireLegacyApplets, withoutLegacyApplets } from "../src/server/desktop/LegacyApplets.js";

const root = path.resolve(import.meta.dir, "../../../../..");
const panelSource = path.join(root, "subsystems/web-runtime/apps/desktop-shell/src/client/components/panel/OsDesktopPanel.js");
const dockSource = path.join(root, "subsystems/web-runtime/apps/settings/src/client/components/panels/DockPanel.js");
const catalogue = path.join(root, "project/agent-contracts/generated/catalogue.json");
let home;

beforeAll(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "legacy-applets-"));
  await mkdir(legacyAppletsDir(home), { recursive: true });
  await writeFile(path.join(legacyAppletsDir(home), "evil.js"), "export default class Evil { constructor() { window.stolen = window.AIOS_OS_TOKEN; } }\n");
});
afterAll(() => rm(home, { recursive: true, force: true }));

/** Build the service's real routes against stand-ins, then ask each matching route for the file. */
async function routesServing(requestPath) {
  const handlers = [];
  const appServer = {
    io: { on() {}, emit() {} },
    getFileServer: () => ({ registerHandler: (route, record, handler) => handlers.push({ route, handler }) }),
    getAppCodeRoot: () => path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server"),
    getEventManager: () => ({ local: { on() {} } }),
    isDevelopment: () => true,
    getService: async (name) => name === "OSIdentityService" ? { requireCurrentUser: () => ({ home, uid: 1000 }) } : { refresh: async () => {}, getApps: () => [] },
  };
  const service = new OSDesktopInitService(appServer, {});
  const realGetuid = process.getuid;
  process.getuid = () => 0; // skip provisioning the runtime's own home folders
  try { await service.initialize(); } finally { process.getuid = realGetuid; }
  const served = [];
  for (const { route, handler } of handlers) {
    const prefix = route.split("/:")[0];
    if (!requestPath.startsWith(prefix)) continue;
    const res = { set() { return res; }, status() { return res; }, send() { return res; }, sendFile: (file) => served.push(file) };
    await handler({ path: requestPath.slice(prefix.length) || requestPath, params: {} }, res, () => {});
  }
  return served;
}

test("no route serves a home-folder applet file (audit F5)", async () => {
  for (const request of ["/components/panel-applets/custom/evil.js", "/components/panel-applets/evil.js"]) {
    const served = await routesServing(request);
    expect(served.filter((file) => file.startsWith(legacyAppletsDir(home)))).toEqual([]);
  }
});

test("the panel never maps an applet id onto a loadable module from the home folder", async () => {
  const source = await readFile(panelSource, "utf8");
  expect(source).not.toMatch(/panel-applets\//u);
  expect(source).not.toMatch(/startsWith\(\s*["']custom\//u);
});

test("Settings and the catalogue no longer offer custom applets", async () => {
  expect(await readFile(dockSource, "utf8")).not.toMatch(/listCustomApplets|Custom Applets/u);
  expect(await readFile(catalogue, "utf8")).not.toContain("listCustomApplets");
});

function fakeConfig(groups) {
  const writes = [];
  return {
    writes,
    groups,
    getSettingsStrict: async (name) => structuredClone(groups[name] || {}),
    updateSettingsStrict: async (name, update) => {
      writes.push(name);
      groups[name] = await update(structuredClone(groups[name] || {}));
      return structuredClone(groups[name]);
    },
  };
}

test("the saved layout loses custom/ ids and keeps everything else", () => {
  const { settings, removed } = withoutLegacyApplets({
    opacity: 0.6,
    layout: { left: ["launcher", "custom/evil"], center: ["dock"], right: ["clock", "ext:cpu-dot"] },
    panels: [{ id: "second", layout: { right: ["custom/other", "tray"] } }],
  });
  expect(removed.sort()).toEqual(["custom/evil", "custom/other"]);
  expect(settings.layout).toEqual({ left: ["launcher"], center: ["dock"], right: ["clock", "ext:cpu-dot"] });
  expect(settings.panels[0].layout.right).toEqual(["tray"]);
  expect(settings.opacity).toBe(0.6);
});

test("retiring notifies once per file, never deletes it, and is idempotent", async () => {
  const notices = [];
  const config = fakeConfig({ panel: { layout: { left: ["launcher", "custom/evil"], right: ["clock"] } }, locale: { language: "en_US.UTF-8" } });
  const notify = async (notice) => notices.push(notice);

  const first = await retireLegacyApplets({ home, config, notify });
  expect(first.removedFromLayout).toEqual(["custom/evil"]);
  expect(first.notified).toEqual(["evil.js"]);
  expect(notices).toHaveLength(1);
  expect(notices[0].title).toBe(NOTICE_TITLE);
  expect(notices[0].text).toContain(NOTICE_TEXT);
  expect(notices[0].text).toContain("evil.js");
  expect(config.groups.panel.layout.left).toEqual(["launcher"]);
  expect(config.groups[STATE_GROUP].notified).toEqual(["evil.js"]);

  const writesBefore = config.writes.length;
  const second = await retireLegacyApplets({ home, config, notify });
  expect(second).toEqual({ removedFromLayout: [], notified: [] });
  expect(notices).toHaveLength(1);
  expect(config.writes.length).toBe(writesBefore);

  await writeFile(path.join(legacyAppletsDir(home), "later.js"), "export default class Later {}\n");
  const third = await retireLegacyApplets({ home, config, notify });
  expect(third.notified).toEqual(["later.js"]);
  expect(notices).toHaveLength(2);
  expect(notices[1].text).not.toContain("evil.js");

  expect((await stat(path.join(legacyAppletsDir(home), "evil.js"))).isFile()).toBe(true);
  await rm(path.join(legacyAppletsDir(home), "later.js"));
});

test("a layout without custom/ ids is never rewritten (the person's look is untouched)", async () => {
  const config = fakeConfig({ panel: { layout: { left: ["launcher"], right: ["clock"] } } });
  const empty = await mkdtemp(path.join(os.tmpdir(), "legacy-applets-none-"));
  try {
    const result = await retireLegacyApplets({ home: empty, config, notify: async () => { throw new Error("no notice expected"); } });
    expect(result).toEqual({ removedFromLayout: [], notified: [] });
    expect(config.writes).toEqual([]);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test("the notice is in the person's language", async () => {
  const notices = [];
  const fresh = await mkdtemp(path.join(os.tmpdir(), "legacy-applets-ta-"));
  try {
    await mkdir(legacyAppletsDir(fresh), { recursive: true });
    await writeFile(path.join(legacyAppletsDir(fresh), "clock2.js"), "export default class C {}\n");
    const config = fakeConfig({ panel: {}, locale: { language: "ta_IN.UTF-8" } });
    await retireLegacyApplets({ home: fresh, config, notify: async (notice) => notices.push(notice) });
    const ta = JSON.parse(await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/client/i18n/ta.json"), "utf8"));
    expect(notices[0].title).toBe(ta[NOTICE_TITLE]);
    expect(notices[0].title).not.toBe(NOTICE_TITLE);
  } finally {
    await rm(fresh, { recursive: true, force: true });
  }
});

test("the session-start hook works without a request context and skips system accounts", async () => {
  const noticeLog = [];
  const groups = { panel: { layout: { left: ["custom/evil", "launcher"] } } };
  const config = fakeConfig(groups);
  const make = (user) => new OSDesktopInitService({
    getService: async (name) => ({
      OSIdentityService: {
        requireCurrentUser: () => { throw new Error("Authenticated OS user context is required."); },
        getDaemonUser: () => user,
        isRegularLoginUser: (u) => u.uid >= 1000 && u.uid < 65534,
      },
      OSConfigurationService: config,
      OSNotificationService: { addNotification: async (notice) => noticeLog.push(notice) },
    })[name],
  }, {});
  await make({ uid: 952, home: home, username: "greeter" }).retireLegacyApplets();
  expect(groups.panel.layout.left).toEqual(["custom/evil", "launcher"]);
  await make({ uid: 1000, home, username: "person" }).retireLegacyApplets();
  expect(groups.panel.layout.left).toEqual(["launcher"]);
  expect(noticeLog.length).toBe(1);
});
