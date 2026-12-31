// Live contract of Camera: `just test-camera-live <instance> <uid>`, run as root on the machine.
// It brings its own two cameras (the kernel's test driver "vivid", a moving test picture) and its own silent microphone, and
// photographs and films only those. A real camera, if there is one, is only opened for the preview, as at every opening.
// What the buttons store lands in the person's own Camera folders, everything else in a folder of the run; the script removes
// exactly the files it made, also from the Trash. Settings, microphone and camera are put back. The clipboard is not: the last
// picture copied by the run stays in it as a dead entry.
// Only a real camera can prove: its permission and privacy switch, another program using it, unplugging, a phone camera, light.
import assert from "node:assert/strict";
import path from "node:path";
import { readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { exec, openOwnedWindow, pause, qualified, until } from "./live-contract-window.mjs";

/** Every job of Camera's plan and the command that proves it here. */
export const JOBS = Object.freeze({
  "discover-camera-devices": "camera.list-devices", "select-camera-preview": "camera.select-device", "switch-to-next-camera": "camera.next-device",
  "restart-camera": "camera.restart", "list-microphones": "camera.list-microphones", "choose-microphone": "camera.select-microphone",
  "dismiss-notice": "camera.notice.dismiss", "change-settings": "camera.settings.set", "show-panel": "camera.panel.set",
  "save-photo": "camera.take-photo", "cancel-self-timer": "camera.timer.cancel", "record-clip": "camera.record-video",
  "toggle-recording": "camera.recording.toggle", "open-capture": "camera.capture.open", "copy-capture": "camera.capture.copy",
  "show-capture-in-files": "camera.capture.show-in-files", "trash-capture": "camera.capture.trash"
});

const APP = "org.appmage.Camera", MICROPHONE = `appmage-live-${crypto.randomUUID()}`;
const uid = process.argv[2], app = await openOwnedWindow({ appId: APP, uid });
const [person, , , , , home] = (await exec("getent", ["passwd", uid])).stdout.trim().split(":");
const own = `~/.cache/appmage-camera-live-${crypto.randomUUID()}`;
const onDisk = file => (file.startsWith("~/") ? path.join(home, file.slice(2)) : file);
const made = new Set(), opened = [];
let cameras = false, microphone = null, before = null;

const state = () => app.read("camera.state");
const click = selector => app.inWindow(`const found = document.querySelectorAll(${JSON.stringify(selector)});
  if (found.length !== 1 || found[0].disabled || !found[0].getClientRects().length) throw new Error(${JSON.stringify(selector)} + " can't be pressed");
  found[0].click(); return true;`);
const windows = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId !== APP);
const inSession = (...command) => exec("runuser", ["-u", person, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, ...command], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
const nodeOf = async name => JSON.parse((await inSession("pw-dump")).stdout).find(item => item.info?.props?.["node.name"] === name)?.id;

/** The picture and sound of a stored file, read to its end by a program that isn't Camera. */
async function media(file) {
  made.add(file);
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", onDisk(file)], { timeout: 15_000 });
  await exec("ffmpeg", ["-v", "error", "-xerror", "-i", onDisk(file), "-f", "null", "-"], { timeout: 30_000 });
  assert.equal((await stat(onDisk(file))).uid, Number(uid), "the file is the person's");
  const { streams, format } = JSON.parse(stdout), of = type => streams.find(item => item.codec_type === type);
  assert.ok(of("video").width > 0 && of("video").height > 0);
  return { picture: of("video").codec_name, sound: of("audio")?.codec_name || null, format: format.format_name };
}

/** The window that a command opened, found by comparing the lists. It is closed again at the end. */
async function opens(commandId, input) {
  const known = new Set((await windows()).map(item => item.id));
  await app.command(commandId, input);
  opened.push(await until(async () => (await windows()).find(item => !known.has(item.id)), `${commandId} to open a window`));
}

/** The next capture that the person's own button stored. */
async function captured(kind, last) {
  const { lastCapture } = await until(async () => { const now = await state(); return now.lastCapture?.kind === kind && now.lastCapture.filePath !== last?.filePath && now; }, `the ${kind} to be stored`, { timeout: 25_000 });
  made.add(lastCapture.filePath);
  return lastCapture;
}

/** Takes what this run made out of the Trash, and nothing else. */
async function emptyOwnTrash() {
  const trash = path.join(home, ".local/share/Trash"), files = new Set([...made].map(onDisk));
  for (const name of await readdir(path.join(trash, "info")).catch(() => [])) {
    const info = path.join(trash, "info", name), from = /^Path=(.*)$/mu.exec(await readFile(info, "utf8").catch(() => ""))?.[1];
    if (!from || !files.has(decodeURIComponent(from))) continue;
    await rm(path.join(trash, "files", name.replace(/\.trashinfo$/u, "")), { force: true });
    await rm(info, { force: true });
  }
}

await qualified({
  app: "camera",
  async work(done) {
    const proven = job => { assert.ok(JOBS[job], `${job} is a job of the plan`); done(job); };
    assert.ok(!(await exec("lsmod")).stdout.includes("vivid"), "PREFLIGHT_DIRTY: test cameras are there already");
    await exec("modprobe", ["vivid", "n_devs=2", "node_types=0x1,0x1"]);
    cameras = true;
    await inSession("pw-cli", "create-node", "adapter", `{ factory.name=support.null-audio-sink node.name=${MICROPHONE} node.description=${MICROPHONE} media.class=Audio/Source/Virtual object.linger=true audio.position=[MONO] }`);
    microphone = await until(() => nodeOf(MICROPHONE), "the test microphone");
    await app.open();
    before = await until(async () => { const now = await state(); return (now.ready || now.error) && now; }, "the preview", { timeout: 40_000 });
    assert.deepEqual([before.recording.active, before.countdown], [false, 0]);

    // Cameras. The menu in the title bar shows the same list.
    const seen = await until(async () => { await app.command("camera.list-devices"); const { devices } = await state(); return devices.filter(item => /vivid/iu.test(item.label)).length === 2 && devices; }, "both test cameras to be listed");
    const [first, second] = seen.filter(item => /vivid/iu.test(item.label)).map(item => item.id);
    await click('[data-tb-item="camera.device"] > button');
    const rows = await until(async () => { const ids = await app.inWindow(`return [...document.querySelectorAll('.oas-tb-row[data-command="camera.select-device"]')].map(row => JSON.parse(row.dataset.commandInput).deviceId);`); return ids.length && ids; }, "the camera menu");
    assert.deepEqual(rows, seen.map(item => item.id));
    await click('.oas-tb-row[data-command="camera.list-devices"]');
    proven("discover-camera-devices");
    assert.equal((await app.command("camera.select-device", { deviceId: first })).deviceId, first);
    await app.refused("camera.select-device", { deviceId: "no-such-camera" }, "CAMERA_DEVICE_NOT_FOUND");
    let now = await state();
    assert.deepEqual([now.ready, now.selectedDeviceId, now.trackState], [true, first, "live"], "a refused choice leaves the preview");
    proven("select-camera-preview");
    const after = id => seen[(seen.findIndex(item => item.id === id) + 1) % seen.length].id;
    assert.equal((await app.command("camera.next-device")).deviceId, after(first));
    await app.command("camera.select-device", { deviceId: first });
    await click("[data-switch]");
    await until(async () => { now = await state(); return now.ready && now.selectedDeviceId === after(first); }, "the button to change the camera", { timeout: 25_000 });
    proven("switch-to-next-camera");
    await app.command("camera.select-device", { deviceId: second });
    assert.equal((await app.command("camera.restart")).deviceId, second);
    assert.equal((await state()).ready, true);
    proven("restart-camera");

    // Settings and panels.
    const wanted = { mode: "photo", timerSeconds: 0, mirror: !before.settings.mirror, grid: !before.settings.grid, resolution: "720p", shutterSound: false };
    await app.command("camera.settings.set", wanted);
    now = await state();
    assert.deepEqual([now.settings, now.ready], [wanted, true]);
    await click("[data-grid]");
    await until(async () => (await state()).settings.grid === before.settings.grid, "the grid button");
    await app.refused("camera.settings.set", { timerSeconds: 5 }, "INVALID_COMMAND_INPUT");
    await app.refused("camera.settings.set", { resolution: "9000p" }, "INVALID_COMMAND_INPUT");
    proven("change-settings");
    const shown = () => app.inWindow(`return [...document.querySelectorAll("[data-panel]")].filter(item => !item.hidden).map(item => item.dataset.panel);`);
    for (const panel of ["settings", "keys", "gallery"]) { await app.command("camera.panel.set", { panel }); assert.deepEqual(await shown(), [panel]); }
    await app.command("camera.panel.set", { panel: "none" });
    assert.deepEqual(await shown(), []);
    proven("show-panel");

    // Photos: a file says what it is, a name that is taken is refused, and the refusal stays readable until it is closed.
    const jpeg = await app.command("camera.take-photo", { filePath: `${own}/one.jpg` });
    assert.equal((await media(jpeg.filePath)).picture, "mjpeg");
    assert.equal((await app.rpc("FileManagerRpc.getFileDigest", { filePath: jpeg.filePath })).sha256, jpeg.sha256);
    const png = await app.command("camera.take-photo", { filePath: `${own}/two.png` });
    assert.equal((await media(png.filePath)).picture, "png");
    await app.refused("camera.take-photo", { filePath: `${own}/three.txt` }, "INVALID_EXTENSION");
    await app.refused("camera.take-photo", { filePath: jpeg.filePath }, "FILE_EXISTS");
    assert.equal((await app.rpc("FileManagerRpc.getFileDigest", { filePath: jpeg.filePath })).sha256, jpeg.sha256, "the first photo is as it was");
    assert.equal((await state()).notice?.code, "FILE_EXISTS");
    await app.command("camera.notice.dismiss");
    assert.equal((await state()).notice, null);
    proven("dismiss-notice");
    now = await state();
    await click("[data-photo]");
    const photo = await captured("photo", now.lastCapture);
    assert.match(path.basename(photo.filePath), /^Photo-\d{4}(?:-\d\d){5}-\d{3}\.jpg$/u);
    assert.equal((await media(photo.filePath)).picture, "mjpeg");
    proven("save-photo");
    const timed = app.command("camera.take-photo", { filePath: `${own}/late.jpg`, delaySeconds: 10 }).then(() => null, error => error);
    await until(async () => (await state()).countdown > 0, "the countdown", { timeout: 8000 });
    assert.equal((await app.command("camera.timer.cancel")).cancelled, true);
    assert.equal((await timed)?.code, "CAPTURE_CANCELLED");
    assert.equal(await stat(onDisk(`${own}/late.jpg`)).catch(() => null), null, "a cancelled photo is not taken");
    proven("cancel-self-timer");

    // The microphone is on only for a moment here and while recording.
    await click("[data-mode-video]");
    const microphones = (await app.command("camera.list-microphones")).devices, mine = microphones.find(item => item.label.includes(MICROPHONE));
    assert.ok(mine, "the test microphone is listed by its name");
    proven("list-microphones");
    assert.equal((await app.command("camera.select-microphone", { microphone: mine.id })).selectedId, mine.id);
    await app.refused("camera.select-microphone", { microphone: "no-such-microphone" }, "MICROPHONE_NOT_FOUND");
    assert.equal((await state()).microphone.selectedId, mine.id);
    const clip = await app.command("camera.record-video", { durationMs: 2500, filePath: `${own}/clip.webm` });
    let film = await media(clip.filePath);
    assert.match(film.format, /webm/u);
    assert.ok(film.sound, "the clip has the sound of the chosen microphone");
    assert.equal(clip.endedEarly, undefined);
    await app.command("camera.select-microphone", { microphone: "off" });
    const silent = await app.command("camera.record-video", { durationMs: 1500, filePath: `${own}/silent.webm` });
    assert.equal((await media(silent.filePath)).sound, null, "No sound means no sound");
    proven("choose-microphone");
    await app.refused("camera.record-video", { durationMs: 5 }, "INVALID_COMMAND_INPUT");
    await app.refused("camera.record-video", { durationMs: 1000, filePath: clip.filePath }, "FILE_EXISTS");
    proven("record-clip");
    now = await state();
    await click("[data-record]");
    await until(async () => (await state()).recording.active, "the recording to begin");
    await pause(2000);
    await click("[data-record]");
    const video = await captured("video", now.lastCapture);
    assert.match(path.basename(video.filePath), /^Video-\d{4}(?:-\d\d){5}-\d{3}\.webm$/u);
    film = await media(video.filePath);
    assert.match(film.format, /webm/u);
    assert.equal((await state()).recording.active, false);
    proven("toggle-recording");

    // What was taken: opened, copied, shown and put into the Trash.
    await app.refused("camera.capture.open", { filePath: `${own}/never-taken.jpg` }, "CAPTURE_NOT_FOUND");
    await opens("camera.capture.open", { filePath: jpeg.filePath });
    proven("open-capture");
    await app.command("camera.capture.copy", { filePath: jpeg.filePath });
    const types = async () => (await inSession("env", `WAYLAND_DISPLAY=${(await readdir(`/run/user/${uid}`)).find(name => /^wayland-\d+$/u.test(name))}`, "wl-paste", "--list-types")).stdout;
    await pause(1500);   // nothing else on the desktop may put something in its place
    assert.match(await types(), /^image\//mu, "a photo is copied as a picture");
    await app.command("camera.capture.copy", { filePath: clip.filePath });
    assert.match(await types(), /^text\/uri-list$/mu, "a video is copied as a file");
    proven("copy-capture");
    await opens("camera.capture.show-in-files", { filePath: photo.filePath });
    proven("show-capture-in-files");
    await app.command("camera.capture.trash", { filePath: photo.filePath });
    assert.equal(await stat(onDisk(photo.filePath)).catch(() => null), null);
    assert.ok(!(await state()).recent.some(item => item.filePath === photo.filePath));
    assert.ok(await stat(onDisk(jpeg.filePath)), "only the named photo went");
    proven("trash-capture");
    await app.staleRefused("camera.list-devices");
  },
  cleanup: [
    ["stop what is running", async () => { if (!before) return; const now = await state(); if (now.countdown) await app.command("camera.timer.cancel"); if (now.recording.active) await app.command("camera.recording.toggle"); }],
    ["note what was stored", async () => { if (before) for (const item of (await state()).recent) if (!before.recent.some(old => old.filePath === item.filePath)) made.add(item.filePath); }],
    ["put the settings back", async () => { if (before) await app.command("camera.settings.set", before.settings); }],
    ["put the microphone back", async () => { if (before) await app.command("camera.select-microphone", { microphone: before.microphone.choice === "device" ? before.microphone.selectedId : before.microphone.choice }); }],
    ["put the camera back", async () => { if (before?.ready && before.selectedDeviceId) await app.command("camera.select-device", { deviceId: before.selectedDeviceId }); }],
    ["close the windows that were opened", async () => { for (const { id } of opened) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); }],
    ["close the window", () => app.close()],
    ["remove what was stored", async () => {
      await emptyOwnTrash();
      for (const file of made) await rm(onDisk(file), { force: true });
      await rm(onDisk(own), { recursive: true, force: true });
      for (const folder of new Set([...made].map(file => path.dirname(onDisk(file))))) await rmdir(folder).catch(() => {});   // only when it is empty
    }],
    ["take the test microphone away", async () => { const id = await nodeOf(MICROPHONE); if (id) await inSession("pw-cli", "destroy", String(id)); }],
    ["take the test cameras away", async () => { if (cameras) await until(() => exec("modprobe", ["-r", "vivid"]).then(() => true, () => false), "the test cameras to be free", { every: 1000 }); }]
  ]
});
