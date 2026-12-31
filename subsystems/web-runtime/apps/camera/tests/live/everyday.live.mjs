// Camera, every job as a person does it, with the kernel's two test cameras (a moving test picture) and a muted
// microphone: the computer's own camera is out of reach meanwhile, so nobody is photographed. The files land in the two
// Camera folders; exactly those of the run are removed, also from the Trash. The clipboard is used.
// Only a real camera can prove its permission, its privacy switch, another program using it, and unplugging.
// Run: just test-apps-live --instance <n> --app org.appmage.Camera
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Camera", name: "Camera" });
const dirs = await app.rpc("FileManagerRpc.getUserDirectories"), { uid, gid } = await stat(dirs.home), trash = path.join(dirs.home, ".local/share/Trash");
const folders = [path.join(dirs.pictures, "Camera"), path.join(dirs.videos, "Camera"), path.join(trash, "files"), path.join(trash, "info")];
const onDisk = (file) => (file.startsWith("~/") ? path.join(dirs.home, file.slice(2)) : file);
const files = async (folder) => (await readdir(folder).catch(() => [])).map((name) => path.join(folder, name));
const sound = async (...args) => (await exec("setpriv", ["--reuid", String(uid), "--regid", String(gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "wpctl", ...args])).stdout;
/** The computer's own cameras are taken from their driver, not the driver from the kernel: the sound service may hold it. */
const DRIVER = "/sys/bus/usb/drivers/uvcvideo", own = (await readdir(DRIVER).catch(() => [])).filter((name) => /^[\d.-]+:\d+\.0$/u.test(name));
const videos = async () => (await readdir("/dev")).filter((name) => /^video\d+$/u.test(name));
const without = (name) => app.until(() => exec("modprobe", ["-r", name]).then(() => true, () => false), `${name} is in use`);

const read = async (id) => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const state = () => read("camera.state");
const click = (selector, more = {}) => ({ action: "click", selector, ...more });
const becomes = (check, what, ms = 25_000) => app.until(async () => { const now = await state(); return (await check(now)) && now; }, what, ms);
const settings = (key, value) => becomes((now) => now.settings[key] === value, `${key} is not ${value}`);
const device = (label) => app.person([click('[data-tb-item="camera.device"] > button'), click(`.oas-tb-row[data-command="${label}"]`)]);
const cameras = async () => (await state()).devices.filter((item) => /vivid/iu.test(item.label)).map((item) => item.id);
/** Two cameras of one model have the same id: then it only has to start again. */
const another = async (last) => {
  if (new Set(await cameras()).size > 1) return void await becomes((now) => now.ready && now.selectedDeviceId !== last, "The camera did not change");
  await becomes((now) => !now.ready, "The next camera was not started"); await becomes((now) => now.ready, "The next camera is not shown");
};
const chooseCamera = async (at) => {
  const id = (await cameras())[at];
  await app.person([click('[data-tb-item="camera.device"] > button'), { action: "wait", selector: '.oas-tb-row[data-command="camera.select-device"]', state: "visible" }]);
  await app.person([click(`.oas-tb-row[data-command="camera.select-device"][data-command-input*=${JSON.stringify(id)}]`)]);
  await becomes((now) => now.ready && now.selectedDeviceId === id, `The camera ${at + 1} is not shown`);
};
const media = async (file) => { const { streams } = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_streams", "-of", "json", onDisk(file)], { timeout: 15_000 })).stdout), of = (type) => streams.find((item) => item.codec_type === type); return { picture: of("video")?.codec_name, sound: of("audio")?.codec_name ?? null }; };
const captured = async (kind, last) => (await becomes((now) => now.lastCapture?.kind === kind && now.lastCapture.filePath !== last?.filePath, `The ${kind} was not stored`)).lastCapture;
const shoot = async (command = "[data-photo]") => { const { lastCapture } = await state(); await app.person([click(command)]); return captured("photo", lastCapture); };
const film = async () => {
  const { lastCapture } = await state();
  await app.person([click("[data-mode-video]"), click("[data-record]")]); // the red button is only there for videos
  await becomes((now) => now.recording.active, "The recording did not begin");
  await app.person([{ action: "sleep", ms: 2500 }, click("[data-record]")]);
  return captured("video", lastCapture);
};
const others = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId !== app.appId);
const opens = async (steps) => {
  const known = new Set((await others()).map((item) => item.id));
  await app.person(steps);
  const found = await app.until(async () => (await others()).find((item) => !known.has(item.id)), "No window opened");
  await app.rpc("DesktopWindowRpc.performAction", { id: found.id, action: "close" });
  await app.until(async () => !(await others()).some((item) => item.id === found.id), "That window did not close");
  await app.rpc("DesktopWindowRpc.performAction", { id: (await app.windows())[0].id, action: "focus" });
};
const panels = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll("[data-panel]")].filter((e) => !e.hidden).map((e) => e.dataset.panel);' }]))[0];
const panel = async (name) => { for (let tries = 0; !(await panels()).includes(name) && tries < 2; tries++) await app.person([click("[data-gallery]"), { action: "sleep", ms: 600 }]); assert.deepEqual(await panels(), [name]); };
const inGallery = async (file, button) => {
  await panel("gallery");
  await new Promise((done) => { setTimeout(done, 1500); }); // the list is drawn again when its small pictures are there
  const at = (await state()).recent.findIndex((item) => item.filePath === file);
  return click(`.camera-gallery-item[data-index="${at}"] [data-action="${button}"]`);
};
const clipboard = async () => (await exec("setpriv", ["--reuid", String(uid), "--regid", String(gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, `WAYLAND_DISPLAY=${(await readdir(`/run/user/${uid}`)).find((name) => /^wayland-\d+$/u.test(name))}`, "wl-paste", "--list-types"])).stdout;
const copied = (kind) => app.until(async () => kind.test(await clipboard()), "It is not in the clipboard", 10_000);
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const ready = () => becomes((now) => now.ready || now.error, "No preview came", 60_000);

try {
  const before = new Set((await Promise.all(folders.map(files))).flat());
  app.cleanup(async () => {
    const [pictures, videos, , infos] = await Promise.all(folders.map(files));
    for (const file of [...pictures, ...videos]) if (!before.has(file)) await rm(file, { force: true });
    for (const info of infos) if (!before.has(info) && decodeURIComponent(await readFile(info, "utf8")).match(/^Path=.*\/Camera\/[^/]+$/mu)) {
      await rm(path.join(folders[2], path.basename(info, ".trashinfo")), { force: true }); await rm(info, { force: true });
    }
  });
  if (!/MUTED/u.test(await sound("get-volume", "@DEFAULT_AUDIO_SOURCE@").catch(() => "MUTED"))) {
    app.cleanup(() => sound("set-mute", "@DEFAULT_AUDIO_SOURCE@", "0"));
    await sound("set-mute", "@DEFAULT_AUDIO_SOURCE@", "1");
  }
  for (const camera of own) { app.cleanup(() => writeFile(`${DRIVER}/bind`, camera)); await writeFile(`${DRIVER}/unbind`, camera); }
  await app.until(async () => !(await videos()).length, "A real camera is still there");
  app.cleanup(() => without("vivid"));
  await exec("modprobe", ["vivid", "n_devs=2", "node_types=0x1,0x1"]);

  await app.test("Find the cameras, choose one, go on to the next, start it again", { job: ["discover-camera-devices", "select-camera-preview", "switch-to-next-camera", "restart-camera"], way: "person" }, async () => {
    await app.openFromLauncher();
    const was = await ready();
    app.whileOpen(async () => { await app.assistant("camera.settings.set", was.settings); });
    await device("camera.list-devices");
    await app.until(async () => (await cameras()).length === 2, "The two test cameras are not listed");
    await chooseCamera(0);
    await app.person([click("[data-switch]")]);
    await another((await cameras())[0]);
    await app.person([click(".oas-menu-button")]);
    await app.overlay([click(".os-context-menu .menu-item-left", { words: "Try again" })]);
    await app.person([{ action: "sleep", ms: 1500 }]);
    await becomes((now) => now.ready && now.trackState === "live", "The camera did not start again");
  });
  await app.test("Mode, timer, mirror, grid, resolution and the shutter sound", { job: "change-settings", way: "person" }, async () => {
    const { settings: was } = await state();
    await app.person([click("[data-mode-video]")]); await settings("mode", "video");
    await app.person([click("[data-mode-photo]")]); await settings("mode", "photo");
    for (const key of ["mirror", "grid"]) { await app.person([click(`[data-${key}]`)]); await settings(key, !was[key]); await app.person([{ action: "key", selector: "body", key: key[0] }]); await settings(key, was[key]); }
    await app.person([click("[data-timer]")]);
    await becomes((now) => now.settings.timerSeconds !== was.timerSeconds, "The timer did not change");
    await app.person([click('[data-tb-item="camera.panel.settings"] button, button[data-tb-item="camera.panel.settings"]'), { action: "select", selector: "[data-resolution]", value: "720p" }]); await settings("resolution", "720p");
    await app.person([{ action: "check", selector: "[data-sound]", value: false }]); await settings("shutterSound", false);
    await app.assistant("camera.settings.set", { timerSeconds: 0, resolution: "720p" });
    await app.person([{ action: "key", selector: "body", key: "Escape" }]);
  });
  await app.test("Show and hide the panels", { job: "show-panel", way: "person" }, async () => {
    await panel("gallery");
    await app.person([{ action: "key", selector: "body", key: "Escape" }, { action: "sleep", ms: 500 }]);
    assert.deepEqual(await panels(), []);
    await app.person([click(".oas-menu-button")]);
    await app.overlay([click(".os-context-menu .menu-item-left", { words: "Keyboard shortcuts" })]);
    await app.until(async () => (await panels()).includes("keys"), "The shortcuts are not shown");
    await app.person([{ action: "key", selector: "body", key: "Escape" }]);
  });
  let photo, video;
  await app.test("Take a photo, also after the timer, and stop the timer", { job: ["save-photo", "cancel-self-timer"], way: "person" }, async () => {
    photo = await shoot();
    assert.equal((await media(photo.filePath)).picture, "mjpeg");
    assert.equal((await stat(onDisk(photo.filePath))).uid, uid);
    await app.assistant("camera.settings.set", { timerSeconds: 10 });
    const { lastCapture } = await state();
    await app.person([click("[data-photo]"), click("[data-cancel-timer]")]);
    await becomes((now) => !now.countdown, "The timer still runs");
    await app.person([{ action: "sleep", ms: 11_000 }]);
    assert.equal((await state()).lastCapture?.filePath, lastCapture?.filePath, "no photo after it was cancelled");
    await app.assistant("camera.settings.set", { timerSeconds: 3 });
    await shoot();
    await app.assistant("camera.settings.set", { timerSeconds: 0 });
  });
  await app.test("Choose the microphone, record a video without and with sound", { job: ["list-microphones", "choose-microphone", "toggle-recording", "record-clip"], way: "person" }, async () => {
    await app.person([click("[data-mode-video]")]);
    await settings("mode", "video");
    const choose = async (text) => { await app.person([click('[data-tb-item="camera.microphone"] > button'), click(".oas-tb-row", { words: text })]); };
    await choose("No sound");
    await becomes((now) => now.microphone.choice === "off", "The sound is not off");
    assert.equal((await media((await film()).filePath)).sound, null);
    const rows = async () => (await app.person([click('[data-tb-item="camera.microphone"] > button'), { action: "sleep", ms: 500 }, { action: "eval", code: 'return [...document.querySelectorAll(".oas-tb-row")].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim());' }]))[2];
    const all = await rows();
    assert.ok(all.length >= 2, `The microphones are not listed: ${all}`);
    await app.person([click('[data-tb-item="camera.microphone"] > button')]);
    await app.assistant("camera.select-microphone", { microphone: "auto" });
    video = await film();
    assert.ok((await media(video.filePath)).picture);
    await app.person([click("[data-mode-photo]")]);
    await settings("mode", "photo");
  });
  await app.test("Copy, open and show a photo and a video in Files, and move the photo to the Trash", { job: ["copy-capture", "open-capture", "show-capture-in-files", "trash-capture"], way: "person" }, async () => {
    await app.person([await inGallery(photo.filePath, "copy")]);
    await copied(/^image\//mu);
    await app.person([await inGallery(video.filePath, "copy")]);
    await copied(/^text\/uri-list$/mu);
    await opens([await inGallery(photo.filePath, "open")]);
    await opens([await inGallery(photo.filePath, "folder")]);
    await app.person([await inGallery(photo.filePath, "trash")]);
    await app.until(async () => !(await stat(onDisk(photo.filePath)).catch(() => null)), "The photo is still there");
    assert.ok(await stat(onDisk(video.filePath)), "only the photo went");
  });

  await app.test("A refused photo is said, stays readable and is closed", { job: ["dismiss-notice", "save-photo"], way: "person" }, async () => {
    await refused("camera.take-photo", { filePath: video.filePath.replace(/\.webm$/u, ".txt") });
    const file = `${path.dirname(video.filePath)}/taken.jpg`;
    await app.assistant("camera.take-photo", { filePath: file });
    await refused("camera.take-photo", { filePath: file });
    await becomes((now) => now.notice?.code === "FILE_EXISTS", "It is not said");
    await app.person([click("[data-notice-close]")]);
    await becomes((now) => !now.notice, "The line is still there");
  });
  await app.test("A video by its command: begun, ended and saved", { job: "toggle-recording", way: "assistant" }, async () => {
    const { lastCapture } = await state();
    await app.assistant("camera.recording.toggle"); await becomes((now) => now.recording.active, "The recording did not begin");
    await app.person([{ action: "sleep", ms: 2500 }]); await app.assistant("camera.recording.toggle");
    const { filePath } = await captured("video", lastCapture);
    assert.ok((await media(filePath)).picture); await rm(onDisk(filePath), { force: true });
  });
  await app.test("What isn't possible is refused, and nothing changes", { job: ["discover-camera-devices", "select-camera-preview", "switch-to-next-camera", "restart-camera", "list-microphones", "choose-microphone", "dismiss-notice", "change-settings", "show-panel", "save-photo", "cancel-self-timer", "record-clip", "toggle-recording", "open-capture", "copy-capture", "show-capture-in-files", "trash-capture"], way: "failure" }, async () => {
    const pick = ({ settings: chosen, selectedDeviceId, ready: shown, microphone, recording, lastCapture }) => ({ chosen, selectedDeviceId, shown, choice: microphone.choice, active: recording.active, lastCapture }), now = pick(await state());
    for (const command of ["camera.list-devices", "camera.next-device", "camera.restart", "camera.list-microphones", "camera.notice.dismiss", "camera.timer.cancel"]) await refused(command, { more: 1 });
    await refused("camera.select-device", { deviceId: "no-such-camera" });
    await refused("camera.select-microphone", { microphone: "no-such-microphone" });
    await refused("camera.settings.set", { timerSeconds: 5 });
    await refused("camera.panel.set", { panel: "nothing" });
    await refused("camera.take-photo", { delaySeconds: 7000 });
    await refused("camera.record-video", { durationMs: 5 });
    await refused("camera.recording.toggle", { filePath: "/etc/no.webm" });
    for (const what of ["open", "copy", "show-in-files", "trash"]) await refused(`camera.capture.${what}`, { filePath: `${folders[0]}/never-taken.jpg` });
    assert.deepEqual(pick(await state()), now);
  });

  await app.test("Closed and opened again, the choices and what was taken are there, and everything works", { job: ["discover-camera-devices", "select-camera-preview", "switch-to-next-camera", "restart-camera", "change-settings", "show-panel", "save-photo", "cancel-self-timer", "toggle-recording", "record-clip", "open-capture", "copy-capture", "show-capture-in-files", "trash-capture"], way: "reopen" }, async () => {
    await app.assistant("camera.settings.set", { grid: true, timerSeconds: 0 });
    await chooseCamera(1);
    await app.close();
    await app.openFromLauncher();
    const now = await ready();
    assert.deepEqual([now.settings.grid, now.settings.resolution], [true, "720p"]);
    // The made-up cameras of the test computer have one name and the page names them anew at each start: which of the two it is can't be told.
    assert.ok((await cameras()).includes(now.selectedDeviceId), "no camera is chosen");
    assert.ok(now.recent.some((item) => item.filePath === video.filePath), "the video is not among the recent ones");
    await app.person([click("[data-switch]")]);
    await another(now.selectedDeviceId);
    await app.person([click(".oas-menu-button")]);
    await app.overlay([click(".os-context-menu .menu-item-left", { words: "Try again" })]);
    await app.person([{ action: "sleep", ms: 1500 }]);
    await becomes((later) => later.ready, "The camera did not start again");
    const next = await shoot();
    await app.assistant("camera.settings.set", { timerSeconds: 10 });
    await app.person([click("[data-photo]"), click("[data-cancel-timer]")]);
    await becomes((later) => !later.countdown, "The timer still runs");
    await app.assistant("camera.settings.set", { timerSeconds: 0 });
    await film();
    await app.person([await inGallery(next.filePath, "copy")]);
    await copied(/^image\//mu);
    await opens([await inGallery(next.filePath, "open")]);
    await opens([await inGallery(next.filePath, "folder")]);
    await app.person([await inGallery(next.filePath, "trash")]);
    await app.until(async () => !(await stat(onDisk(next.filePath)).catch(() => null)), "The photo is still there");
  });
  await app.test("Opened again, the microphone chosen before is kept, and a line can be closed", { job: ["list-microphones", "choose-microphone", "dismiss-notice"], way: "reopen" }, async () => {
    await app.assistant("camera.select-microphone", { microphone: "off" });
    await app.close();
    await app.openFromLauncher();
    await ready();
    assert.equal((await state()).microphone.choice, "off");
    assert.ok(Array.isArray((await app.assistant("camera.list-microphones")).devices));
    await app.assistant("camera.select-microphone", { microphone: "auto" });
    await refused("camera.take-photo", { filePath: `${path.dirname(video.filePath)}/taken.jpg` });
    await app.person([click("[data-notice-close]")]);
    await becomes((now) => !now.notice, "The line is still there");
  });
} finally { await app.finish(); }
