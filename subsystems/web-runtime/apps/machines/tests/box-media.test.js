// Box sound and microphone: sound on by default, the microphone off
// until the person allows it, applied at once to a running Box, and a refused
// recording turns into one notification with an Allow button.
import { test, expect } from "bun:test";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";
import { LinuxBox, boxPolicy, soundEnv } from "../src/server/services/machines/boxes/LinuxBox.js";
import { AndroidBox, androidMedia, waydroidInstallCommand, waydroidSessionCommand } from "../src/server/services/machines/boxes/AndroidBox.js";
import { mkdtemp, mkdir as makeDir, readFile as readText, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const id = "0123abcd-0000-4000-8000-0123456789ab";

function fixture(box) {
  const notices = [];
  const record = { id, name: "office", box: { profile: "wine", folders: [], ...box } };
  const services = {
    OSNotificationService: { text: async () => (key, params = {}) => key.replace("{box}", params.box ?? ""),
      addNotification: async notice => notices.push(notice) },
    OSProcessService: { nativePreferences: () => ({}) }
  };
  const runtime = new LinuxBox({ run: async () => ({ stdout: "" }) });
  const applied = [];
  runtime.applyMedia = async target => { applied.push(target); return true; };
  const manager = new BoxManager({ appServer: { getService: async name => services[name] } }, runtime);
  manager.find = async () => record;
  manager.withMaintenance = (_name, _wait, run) => run();
  manager.saveBox = async (current, fields) => Object.assign(record, { box: { ...current.box, ...fields } });
  return { manager, record, notices, applied };
}

test("a Box plays sound by default and never records until allowed", () => {
  expect(boxPolicy({ id, profile: "wine" }).media).toEqual({ sound: true, microphone: false, camera: false });
  expect(boxPolicy({ id, profile: "wine", microphone: true }).media).toEqual({ sound: true, microphone: true, camera: false });
  expect(boxPolicy({ id, profile: "wine", sound: false, microphone: true, camera: true }).media).toEqual({ sound: false, microphone: false, camera: true });
  expect(soundEnv({ id, profile: "wine" })).toEqual(["--env", "PULSE_SERVER=unix:/tmp/appmage-session/pulse"]);
  expect(soundEnv({ id, profile: "wine", sound: false })).toEqual([]);
  expect(soundEnv({ id, profile: "ubuntu", display: false })).toEqual([], "no desktop, no audio server");
});

test("launching a Wine or Linux app points it at the Box's own audio server", async () => {
  const { manager } = fixture();
  expect(await manager.launchPreferences({ id, profile: "wine" })).toContain("PULSE_SERVER=unix:/tmp/appmage-session/pulse");
  expect(await manager.launchPreferences({ id, profile: "wine", sound: false })).not.toContain("PULSE_SERVER=unix:/tmp/appmage-session/pulse");
});

test("turning the microphone on applies to the running Box at once", async () => {
  const { manager, record, applied } = fixture();
  const result = await manager.action("configure", { name: id, microphone: "on" });
  expect(record.box.microphone).toBe(true);
  expect(result.microphone).toBe(true);
  expect(applied.at(-1).microphone).toBe(true);
  await manager.action("configure", { name: id, sound: "off" });
  expect(applied.at(-1).sound).toBe(false);
  await expect(manager.action("configure", { name: id, microphone: "maybe" })).rejects.toThrow("Sound settings");
});

test("the microphone needs sound and a Box with a desktop", async () => {
  const { manager } = fixture({ sound: false });
  await expect(manager.action("configure", { name: id, microphone: "on" })).rejects.toThrow("Turn on sound");
  const linux = fixture({ profile: "ubuntu", display: false });
  await expect(linux.manager.action("configure", { name: id, sound: "on" })).rejects.toThrow("display access");
});

test("a refused recording asks once a minute, with Allow for this Box only", async () => {
  const { manager, notices } = fixture();
  expect(await manager.mediaRequest(id, "microphone")).toEqual({ notified: true });
  expect(await manager.mediaRequest(id, "microphone")).toEqual({ notified: false });
  expect(notices).toHaveLength(1);
  expect(notices[0].title).toBe("office wants the microphone");
  expect(notices[0].actions).toEqual([{ id: "allow", label: "Allow", rpc: "MachinesComponentRpc.allowBoxDevice",
    params: { boxId: id, device: "microphone" } }]);
  await expect(manager.mediaRequest(id, "speaker")).rejects.toThrow("Unsupported");
  await expect(manager.mediaRequest("../x", "microphone")).rejects.toThrow("Unsupported");
  const queued = [];
  manager.queue = async (action, params) => { queued.push([action, params]); return { taskId: "t" }; };
  await manager.allowBoxDevice(id, "microphone");
  expect(queued).toEqual([["configure", { name: id, microphone: "on" }]]);
});

test("no notice when the microphone is already on", async () => {
  const { manager, notices } = fixture({ microphone: true });
  expect(await manager.mediaRequest(id, "microphone")).toEqual({ notified: false });
  expect(notices).toHaveLength(0);
});

test("the camera is off until allowed, asks like the microphone and needs no sound", async () => {
  const { manager, record, notices, applied } = fixture({ sound: false });
  expect(await manager.mediaRequest(id, "camera")).toEqual({ notified: true });
  expect(notices[0].title).toBe("office wants the camera");
  expect(notices[0].actions[0].params).toEqual({ boxId: id, device: "camera" });
  await manager.action("configure", { name: id, camera: "on" });
  expect(record.box.camera).toBe(true);
  expect(applied.at(-1).camera).toBe(true);
  expect(await manager.mediaRequest(id, "camera")).toEqual({ notified: false });
  const queued = [];
  manager.queue = async (action, params) => { queued.push([action, params]); return { taskId: "t" }; };
  await manager.allowBoxDevice(id, "camera");
  expect(queued).toEqual([["configure", { name: id, camera: "on" }]]);
});

// Android recorded through the person's own PulseAudio socket whatever the Box's
// Microphone setting said (test laptop, 2026-12-16). It now gets its own audio server.
test("an Android Box never records until allowed, through its own audio server", async () => {
  expect(androidMedia({ id })).toEqual({ sound: true, microphone: false, camera: false });
  expect(androidMedia({ id, microphone: true })).toEqual({ sound: true, microphone: true, camera: false });
  expect(androidMedia({ id, sound: false, microphone: true })).toEqual({ sound: false, microphone: false, camera: false });
  const command = waydroidSessionCommand("/run/user/1000/appmage-box-" + id, value => `'${value}'`, "/var/lib/appmage/users/1000/data");
  expect(command).toBe(`XDG_DATA_HOME='/var/lib/appmage/users/1000/data' PULSE_RUNTIME_PATH='/run/user/1000/appmage-box-${id}/pulse' waydroid session start`);
});

// 0.3.0 test laptop, 2026-12-19: the account's files lived in its home, so the user manager's XDG_DATA_HOME was
// ~/.local/share; Waydroid mounted that as /data and Root1 refused the session. The data folder is named.
test("Android's session starts on the account's Android data folder, never the user manager's default", () => {
  expect(() => waydroidSessionCommand("/run/x", value => value)).toThrow(/data folder/);
  expect(waydroidSessionCommand("/run/x", value => `'${value}'`, "/var/lib/appmage/users/1000/data"))
    .toMatch(/^XDG_DATA_HOME='\/var\/lib\/appmage\/users\/1000\/data' /);
});

// Waydroid bound the host camera into every Android Box whatever the Box said (test laptop, 2026-12-16).
test("an Android Box asks Root1 for the camera only when its Camera setting is on", async () => {
  expect(androidMedia({ id, camera: true }).camera).toBe(true);
  const { manager } = fixture({ profile: "android" });
  const runs = [];
  const services = {
    Root1ClientService: { run: async args => { runs.push(args); return {}; } },
    OSProcessService: { buildUserEnvironment: () => ({ WAYLAND_DISPLAY: "wayland-1" }) }
  };
  Object.defineProperty(manager.android, "server", { value: { getService: async name => services[name] } });
  await manager.android.request({ id, variant: "vanilla" }, "start");
  await manager.android.request({ id, variant: "gapps", camera: true }, "start");
  await manager.android.request({ id, variant: "gapps", camera: true }, "stop");
  expect(runs.map(args => args[1])).toEqual(["start-vanilla", "start-gapps-camera", "stop"]);
});

test("an Android Box's microphone setting applies to its running audio server at once", async () => {
  const { manager, record } = fixture({ profile: "android" });
  const runtime = await mkdtemp(path.join(tmpdir(), "android-audio-"));
  const calls = [];
  const android = manager.android;
  android.audioRuntime = runtime;
  android.active = { id };
  let server;
  android.systemctl = async (args, env) => {
    calls.push([args, env.XDG_RUNTIME_DIR]);
    if (args[1] === "start") {
      await makeDir(path.join(runtime, "appmage-box-" + id, "pulse"), { recursive: true });
      server = createServer().listen(path.join(runtime, "appmage-box-" + id, "pulse", "native"));
      await new Promise(resolve => server.once("listening", resolve));
    }
  };
  try {
    await manager.action("configure", { name: id, microphone: "on" });
    expect(record.box.microphone).toBe(true);
    expect(calls).toEqual([[["--user", "reload", "appmage-box-audio@" + id + ".service"], runtime]]);
    const policy = JSON.parse(await readText(path.join(runtime, "appmage-box-" + id, "policy.json"), "utf8"));
    expect(policy.media).toEqual({ sound: true, microphone: true, camera: false });
    expect(await android.audio({ id, microphone: false }, "start")).toBe(path.join(runtime, "appmage-box-" + id));
    expect(calls.at(-1)[0][1]).toBe("start");
    // A running Android keeps the camera it started with; the setting is saved for the next start.
    await manager.action("configure", { name: id, camera: "on" });
    expect(record.box.camera).toBe(true);
  } finally {
    server?.close();
    await rm(runtime, { recursive: true, force: true });
  }
});

// 0.3.0 test laptop, 2026-12-19: `waydroid app install` copied the APK into ~/.local/share/waydroid/data while Android's
// /data was the account's store, so Android installed nothing and the command still exited 0.
test("an Android app installs through the data folder the session mounted", async () => {
  expect(() => waydroidInstallCommand("/tmp/a.apk", value => value)).toThrow(/data folder/);
  const ran = [];
  const service = {
    shellQuote: value => `'${value}'`,
    buildUserEnvironment: () => ({ APPMAGE_USER_STORE: "/var/lib/appmage/users/1000", XDG_DATA_HOME: "/home/k/.local/share" }),
    runUserCommand: async command => { ran.push(command); return { success: true, stdout: "packageName: example.app\nversionCode: 7\n" }; }
  };
  const box = Object.create(AndroidBox.prototype);
  box.server = { getService: async () => service };
  box.pollForAndroidPackageState = async () => true;
  box.packageVersion = async () => 7;
  await box.install({ id: "android" }, "example.app", "/tmp/a.apk", 7);
  expect(ran[0]).toBe("XDG_DATA_HOME='/var/lib/appmage/users/1000/data' waydroid app install '/tmp/a.apk'");
});
