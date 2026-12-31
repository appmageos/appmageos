// The jobs of Settings' pages for look, input and apps (qualification/part-c.json): each one's method exists for the
// Assistant and takes the input written there, and the jobs that no other test runs are run here on the real services
// with a folder of their own, then read back.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { access, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import OSConfigurationService from "../../system-ui-server/src/server/services/OSConfigurationService.js";
import FileIndexService from "../../system-ui-server/src/server/services/FileIndexService.js";
import DesktopAppRegistryService from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { LoginScreenStore } from "../../system-ui-server/src/server/helpers/login-screen.js";
import SystemTime from "../../system-ui-server/src/server/helpers/os-config/SystemTime.js";
import Audio from "../../system-ui-server/src/server/helpers/os-config/Audio.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/ComponentMetadata.js";

const root = new URL("../../../../../", import.meta.url);
const server = new URL("../../system-ui-server/", import.meta.url);
const plan = JSON.parse(await readFile(new URL("./qualification/part-c.json", import.meta.url), "utf8"));
const OWN = "subsystems/web-runtime/apps/settings/tests/settings-part-c-jobs.test.js";
const mine = (method) => plan.jobs.filter((job) => job.test === OWN && job.execution.reference === method);
const rpcClass = async (name) => (await import(new URL(`src/server/rpc/${name}.js.transpiled.mjs`, server))).default;

async function settings(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "settings-jobs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const defaults = path.join(home, "defaults"), user = { username: "sam", home };
  await cp(new URL("src/server/defaults", server), defaults, { recursive: true });
  const service = new OSConfigurationService({ io: { emit() {}, to: () => ({ emit() {} }) }, getService: async () => ({}) }, { systemConfigDir: defaults });
  Object.assign(service, { identity: { requireCurrentUser: () => user, getCurrentUser: () => user }, getCurrentUserConfigDir: () => path.join(home, "config"), chownToUser() {}, watchSettingsFile() {},
    contextManager: { get: () => null }, getGreeterSettings: async () => null, findHelpersByBinding: () => [], withSystemTimeSettings: async (value) => value });
  return { home, user, service };
}

test("every job names a method the Assistant may call, with an input that method takes", async () => {
  for (const job of plan.jobs) {
    for (const [reference, input] of [[job.execution.reference, job.execution.input], [job.verification.reference]]) {
      const [name, method] = reference.split(".");
      const metadata = getRpcMethods(await rpcClass(name)).get(method);
      assert.ok(metadata, `${job.id}: ${reference}`);
      assert.notEqual(metadata.agent, false, `${job.id}: ${reference} is a person's only`);
      if (input !== undefined) assert.equal(metadata.schema.safeParse(input).error?.message, undefined, job.id);
    }
    await access(new URL(job.test, root));
  }
  for (const { path: file } of plan.reviewedSources) await access(new URL(file, root));
});

test("each setting is changed by its key, checked, and read back", { timeout: 60000 }, async (t) => {
  const { service } = await settings(t);
  const jobs = mine("OSConfigurationRpc.setSetting");
  assert.ok(jobs.length > 50);
  for (const { id, execution: { input: { group, key, value } } } of jobs) {
    const result = await service.setSetting(group, key, value); // whether the lock is in force isn't known without the power service: then it isn't called checked
    assert.ok(result.inForce !== null || /^power-(lock|lid)-/u.test(id), id);
    assert.deepEqual([result.ok, result.verified, (await service.getSettings(group))[key]], [true, result.inForce !== null, value], `${id}: ${JSON.stringify(result)}`);
  }
});

test("each page saved as a whole keeps what it did not change", { timeout: 60000 }, async (t) => {
  const { service } = await settings(t);
  const jobs = mine("OSConfigurationRpc.saveSettings");
  assert.ok(jobs.length > 10);
  for (const { id, execution: { input: { name, settings: change } } } of jobs) {
    const { settings: base, revision } = await service.getSettingsWithRevision(name);
    const wanted = { ...base, ...change };
    assert.equal((await service.saveSettings(name, wanted, undefined, { expectedRevision: revision, base })).ok, true, id);
    assert.deepEqual(await service.getSettings(name), wanted, id);
  }
});

test("a folder is put on the search list and taken off again", async (t) => {
  const { service, user } = await settings(t);
  await mkdir(path.join(user.home, "Archive"));
  const index = Object.assign(Object.create(FileIndexService.prototype), { appServer: { getService: async (name) => (name === "OSConfigurationService" ? service : { getCurrentUser: () => user, requireCurrentUser: () => user }) }, home: async () => user.home, configure: async () => {} });
  const [add] = mine("FileIndexRpc.addFolder"), [remove] = mine("FileIndexRpc.removeFolder");
  await index.addFolder(add.execution.input.list, add.execution.input.path);
  assert.deepEqual((await service.getSettings("file-index")).excludedFolders.includes(path.join(user.home, "Archive")), true);
  await index.removeFolder(remove.execution.input.list, remove.execution.input.path);
  assert.deepEqual((await service.getSettings("file-index")).excludedFolders.includes(path.join(user.home, "Archive")), false);
});

test("an app is hidden in the launcher and shown again", async (t) => {
  const { service, user } = await settings(t);
  const registry = Object.assign(Object.create(DesktopAppRegistryService.prototype), { appServer: { getService: async () => service }, findSessionUser: () => user, refresh: async () => {} });
  const [{ execution: { input } }] = mine("DesktopAppRegistryRpc.toggleAppVisibility");
  await registry.toggleAppVisibility(input.appId, input.visible);
  assert.deepEqual((await service.getSettings("launcher-apps", user)).hidden.includes(input.appId), true);
  await registry.toggleAppVisibility(input.appId, true);
  assert.deepEqual((await service.getSettings("launcher-apps", user)).hidden.includes(input.appId), false);
});

test("a program is added to the startup list and removed", async (t) => {
  const { home } = await settings(t);
  const SystemRpc = await rpcClass("SystemRpc");
  const system = Object.assign(Object.create(SystemRpc.prototype), { _getAutostartDir: async () => home });
  const [add] = mine("SystemRpc.addStartupApp"), [remove] = mine("SystemRpc.removeStartupApp");
  assert.equal((await system.addStartupApp(add.execution.input)).id, remove.execution.input.id);
  assert.deepEqual((await system.listStartupApps()).map(({ name, exec }) => [name, exec]), [["Notes", "/usr/bin/true"]]);
  await system.removeStartupApp(remove.execution.input);
  assert.deepEqual(await system.listStartupApps(), []);
});

test("automatic login asks for an administrator, then root is told exactly what was chosen", async () => {
  const SystemRpc = await rpcClass("SystemRpc"), told = [];
  let approved = false;
  const services = { OSElevationService: { verifyElevationToken: () => approved }, Root1ClientService: { run: async (args) => { told.push(args); return { ok: true }; } } };
  const system = Object.assign(Object.create(SystemRpc.prototype), { appServer: { getService: async (name) => services[name] } });
  const [on] = mine("SystemRpc.enableAutologin");
  await assert.rejects(system.enableAutologin(on.execution.input, {}), /Administrator/u);
  await assert.rejects(system.disableAutologin({}, {}), /Administrator/u);
  approved = true;
  await system.enableAutologin(on.execution.input, {});
  await system.disableAutologin({}, {});
  assert.deepEqual(told.map(([command, input]) => [command, JSON.parse(input)]), [["autologin-config", { enabled: true, username: "sam" }], ["autologin-config", { enabled: false }]]);
});

test("the time zone reaches the computer; network time is an administrator's and refused here", async (t) => {
  const { service } = await settings(t), told = [];
  const clock = { timezone: "UTC", ntp: true };
  service.appServer.getService = async () => ({ getTimeSettings: async () => ({ ...clock }), setTimezone: async (zone) => { told.push(zone); clock.timezone = zone; } });
  const time = new SystemTime(service);
  Object.assign(service, { helpers: {}, findHelpersByBinding: (name) => (name === "locale" ? [time] : []) });
  const zoneBefore = process.env.TZ;
  t.after(() => { if (zoneBefore === undefined) delete process.env.TZ; else process.env.TZ = zoneBefore; });
  const { settings: zone } = plan.jobs.find((job) => job.id === "date-time-zone").execution.input;
  await service.saveSettings("locale", { ...(await service.getSettings("locale")), ...zone });
  await assert.rejects(service.saveSettings("locale", { ...(await service.getSettings("locale")), ntp: false }), { code: "SETTINGS_NOT_APPLIED" });
  assert.deepEqual(told, ["Asia/Kolkata"]);
});

test("the lock screen's buttons are switched off through root, and only that is asked", async (t) => {
  const { service, home } = await settings(t), asked = [];
  service._loginScreen = new LoginScreenStore({ own: false, dir: home, workDir: home, root1: async () => ({ run: async (args) => { asked.push(args); return { ok: true }; } }) });
  const { settings: change } = plan.jobs.find((job) => job.id === "login-screen-lock-actions").execution.input;
  await service.saveGreeterSettings(change);
  assert.deepEqual(asked, [["login-screen-set", JSON.stringify({ settings: { lockScreenActions: false } })]]);
});

test("the microphone chosen and its level reach the sound system; the test tone is played on the side asked for", async (t) => {
  const { home, user } = await settings(t), run = [], tone = path.join(home, "tone");
  const status = await readFile(new URL("tests/fixtures/wpctl-status-bluetooth-headset.txt", server), "utf8");
  const audio = Object.assign(Object.create(Audio.prototype), { service: { identity: { requireCurrentUser: () => user }, log: { error() {} } }, _scheduleStateBroadcast() {},
    _run: async (_user, argv) => { const line = argv.join(" "); if (line === "wpctl status") return status; if (line.startsWith("wpctl get-volume")) return "Volume: 0.80"; run.push(line); return ""; },
    runCmd: (_user, argv) => { run.push(argv[0]); return ["sh", ["-c", 'cat > "$1"', "sh", tone]]; } });
  await audio.onSettingsChanged({ defaultSourceId: 44 }, { user });
  await audio.onSettingsChanged({ inputVolume: 30, inputMuted: true }, { user });
  assert.deepEqual(run.splice(0), ["wpctl set-default 44", "wpctl set-volume @DEFAULT_AUDIO_SOURCE@ 0.30", "wpctl set-mute @DEFAULT_AUDIO_SOURCE@ 1"]);
  assert.equal(await audio.testSpeaker("left", user), true);
  const sound = await readFile(tone), side = (offset) => { for (let at = offset; at < sound.length; at += 4) if (sound.readInt16LE(at)) return true; return false; };
  assert.deepEqual([run, side(0), side(2)], [["pw-play"], true, false]);
});

test("night light is switched on now and for the next sign-in", async (t) => {
  const { service, home } = await settings(t), ran = [];
  const SystemRpc = await rpcClass("SystemRpc"), services = { OSConfigurationService: service, OSProcessService: {} };
  service.helpers = {};
  service.getDisplays = async () => [];
  // Never the real systemctl of the computer that runs the tests.
  Object.assign(service.monitorPicture, { runtimeDir: home, run: async (file, args) => { ran.push([file, ...args].join(" ")); return { stdout: "", stderr: "" }; } });
  const system = Object.create(SystemRpc.prototype);
  Object.defineProperties(system, { appServer: { value: { getService: async (name) => services[name] ?? {} } }, log: { value: { info() {}, warn() {}, error() {} } } });
  await system.setSystemControl(plan.jobs.find((job) => job.id === "display-night-light").execution.input);
  assert.deepEqual(ran, ["systemctl --user enable wlsunset.service", "systemctl --user restart wlsunset.service"]);
  assert.equal((await service.getSettings("quicksettings")).nightLight, true);
});

test("a panel that never said whether it hides can be changed", async (t) => {
  const { service } = await settings(t);
  service._themePreset = async () => "classic";
  await service.saveSettings("panel", { presetMode: "custom", panels: [{ id: "p1", position: "top", height: 40, layout: { left: ["launcher"], center: [], right: ["clock"] } }] });
  const answer = await service.setPanel({ panelId: "p1", height: 56 });
  assert.deepEqual([answer.ok, answer.panel.height], [true, 56]);
});
