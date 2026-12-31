// Studio, everything around the editing: the preview and its controls, the timeline's view, finished renders (play, save a
// copy, share, Trash), rename and duplicate, tabs, modes, kept render work and the shared preview link. The editing
// itself is in everyday.live.mjs. What leaves a trace is checked on the disk, on the clipboard or by asking the link;
// what only the window shows (a playhead, a speed) is read from the player on the page after the person's click.
// Run: just test-apps-live --instance <n> --app org.appmage.Studio
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chown, lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Studio", name: "Studio" });
const uid = Number(app.uid), token = randomUUID().slice(0, 8);
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
const { home, videos } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = (await lstat(home)).gid, library = path.join(videos, "Studio");
const folderOf = (id) => path.join(library, `${id}.amstudio`);
const document = async (id) => JSON.parse(await readFile(path.join(folderOf(id), "document.json"), "utf8"));
const studio = async (method, params = {}) => {
  const answer = await app.rpc(`StudioRpc.${method}`, params);
  if (!answer?.ok) throw Object.assign(new Error(answer?.error?.message || `${method} failed`), { code: answer?.error?.code });
  return answer.data;
};
const jobEnd = (job) => app.until(async () => { const now = await studio("renderStatus", { job }); return ["queued", "running"].includes(now.status) ? null : now; }, "The job did not end", 300_000);

const ID = `live-${token}-window`, TITLE = `Live ${token} window`, COPY = `${TITLE} (2)`;
const ours = (name) => name.startsWith(`live-${token}-`) && name.endsWith(".amstudio");
const trash = path.join(home, ".local/share/Trash");
const trashed = async () => {
  const items = [];
  for (const name of await readdir(path.join(trash, "info")).catch(() => [])) {
    const info = path.join(trash, "info", name);
    try { items.push({ info, from: decodeURIComponent((await readFile(info, "utf8")).match(/^Path=(.*)$/mu)?.[1] || ""), file: path.join(trash, "files", name.replace(/\.trashinfo$/u, "")) }); } catch { /* not ours */ }
  }
  return items.filter((item) => item.from.startsWith(library) && ours(path.relative(library, item.from).split(path.sep)[0]));
};
app.cleanup(async () => {
  for (const name of await readdir(library).catch(() => [])) if (ours(name)) await rm(path.join(library, name), { recursive: true, force: true });
  for (const item of await trashed()) { await rm(item.file, { recursive: true, force: true }); await rm(item.info, { force: true }); }
});
app.cleanup(async () => { for (const link of (await studio("previewLinks", { project: ID }).catch(() => ({ links: [] }))).links) if (!link.revokedAt) await studio("previewRevoke", { id: link.id }); });
const material = await mkdtemp(path.join(videos, "appmage-live-studio-"));
await chown(material, uid, gid);
app.cleanup(() => rm(material, { recursive: true, force: true }));

const TAB = ".studio-tab:not([hidden])", EDIT = `${TAB} [data-mode-panel="edit"]`, EXPORT = `${TAB} [data-mode-panel="export"]`;
const read = async (id, scope = {}) => (await app.assistant("app.state.read", { id, ...(Object.keys(scope).length ? { input: scope } : {}) })).value;
const preview = () => read("studio.preview.state");
const timeline = () => read("studio.timeline.state");
const mode = (name) => app.person([{ action: "click", selector: `.studio-moderow [data-mode="${name}"]` }, { action: "wait", selector: `${TAB} [data-mode-panel="${name}"]`, state: "visible" }]);
const press = (selector) => app.person([{ action: "wait", selector, state: "enabled" }, { action: "click", selector }]);
const control = (id) => press(`${EDIT} [data-pc="${id}"]`);
/** An entry of the preview's More menu, by its words. */
const more = async (label) => {
  await press(`${EDIT} [data-pc-more]`);
  await app.person([{ action: "wait", selector: `${EDIT} .pc-item`, state: "visible" },
    { action: "click", selector: `${EDIT} .pc-item`, words: label }]);
};
const becomes = (probe, what) => app.until(probe, what, 20_000);
const openPreview = async () => {
  await app.assistant("studio.project.select", { project: ID });
  await mode("edit");
  if (!(await preview()).open) await press(`${EDIT} [data-preview]`);
  await app.until(async () => { const now = await preview(); return now.open && now.preparing !== true && now.preparing?.ready !== false; }, "The preview did not open", 60_000);
};
const goHome = () => app.person([
  { action: "eval", code: 'if (document.querySelector(".studio-home").hidden) document.querySelector(".oas-add-tab-button").click(); return true;' },
  { action: "wait", selector: ".studio-home:not([hidden]) .studio-card-new", state: "visible" },
]);
const cardMenu = async (title, icon) => {
  await goHome();
  await app.person([{ action: "click", selector: ".studio-card-more", words: { inside: ".studio-card-holder", text: title } }]);
  await app.overlay([{ action: "wait", selector: `.os-context-menu .${icon}`, state: "visible" }, { action: "click", selector: `.os-context-menu .${icon}` }]);
};
const renderButton = (icon) => app.person([{ action: "wait", selector: `${EXPORT} [data-renders] .studio-render .bi-${icon}`, state: "visible" }, { action: "click", selector: `${EXPORT} [data-renders] .studio-render .bi-${icon}` }]);
const films = async () => (await readdir(path.join(folderOf(ID), "renders")).catch(() => [])).filter((name) => name.endsWith(".mp4"));
const refused = (command, input) => assert.rejects(app.assistant(command, input));

try {
  // One video with a film of ten seconds in two shapes; its making is everyday.live.mjs's to test.
  const film = path.join(material, "walk.mp4");
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=10", "-f", "lavfi", "-i", "sine=f=330:d=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", film]);
  await chown(film, uid, gid);

  await app.test("Open a video from Home, and switch to Media and back with the buttons", { job: ["project-select", "mode-set"], way: "person" }, async () => {
    await app.openFromLauncher();
    await app.assistant("studio.project.create", { title: TITLE });
    await studio("projectPatch", { project: ID, ops: [{ op: "add", path: "/document/formats/-", value: { id: "vertical", width: 1080, height: 1920 } }] });
    const { jobs } = await app.assistant("studio.media.add", { files: [film], place: true });
    assert.equal((await jobEnd(jobs[0].job)).status, "done");
    await app.until(async () => (await read("studio.state")).clips > 0, "The film is not on the timeline");
    await app.assistant("studio.project.close");
    await goHome();
    await app.person([{ action: "click", selector: ".studio-card-btn", words: { inside: ".studio-card-holder", text: TITLE } }]);
    await becomes(async () => (await read("studio.state")).project === ID, "The video did not open");
    await mode("media");
    assert.equal((await read("studio.state")).mode, "media");
    await mode("edit");
  });
  await app.test("The Assistant opens it and switches its mode", { job: ["project-select", "mode-set"], way: "assistant" }, async () => {
    await app.assistant("studio.project.select", { project: ID });
    await app.assistant("studio.mode.set", { mode: "export" });
    await app.person([{ action: "wait", selector: EXPORT, state: "visible" }]);
    await app.assistant("studio.mode.set", { mode: "edit" });
  });
  await app.test("A video or a mode that isn't there is refused, and the open one stays", { job: ["project-select", "mode-set"], way: "failure" }, async () => {
    await refused("studio.project.select", { project: `live-${token}-none` });
    await refused("studio.mode.set", { mode: "paint" });
    const now = await read("studio.state");
    assert.deepEqual([now.project, now.mode], [ID, "edit"]);
    assert.equal(await exists(folderOf(`live-${token}-none`)), false);
  });

  // ── the preview ──
  await app.test("Preview, play, pause and single pictures with the buttons", { job: ["preview-open", "preview-play", "preview-pause", "preview-step"], way: "person", again: true }, async () => {
    await openPreview();
    await control("play");
    await becomes(async () => { const now = await preview(); return now.playing && now.t > 0.5; }, "The preview does not play");
    await control("play");
    await becomes(async () => !(await preview()).playing, "The preview does not pause");
    const { t, fps } = await preview();
    await control("fwd");
    await becomes(async () => Math.round(((await preview()).t - t) * fps) === 1, "One picture forward did not happen");
    await control("back");
    await becomes(async () => Math.round(((await preview()).t - t) * fps) === 0, "One picture back did not happen");
  });
  await app.test("The Assistant plays, pauses, steps and seeks", { job: ["preview-open", "preview-play", "preview-pause", "preview-step", "preview-seek"], way: "assistant" }, async () => {
    await app.assistant("studio.preview.open", { project: ID, play: true });
    await becomes(async () => (await preview()).playing, "It does not play");
    await app.assistant("studio.preview.pause");
    assert.equal((await app.assistant("studio.preview.seek", { t: 2 })).t, 2);
    await app.assistant("studio.preview.step", { frames: 3 });
    assert.ok(Math.abs((await preview()).t - 2.1) < 0.005);
  });
  await app.test("Go to a time by typing it", { job: "preview-seek", way: "person", again: true }, async () => {
    await press(`${EDIT} [data-pc-time]`);
    await app.person([{ action: "wait", selector: `${EDIT} [data-pc-goto]`, state: "visible" }, { action: "type", selector: `${EDIT} [data-pc-goto]`, value: "0:04.00" }, { action: "key", selector: `${EDIT} [data-pc-goto]`, key: "Enter" }]);
    await becomes(async () => Math.abs((await preview()).t - 4) < 0.02, "The preview is not at 4 seconds");
  });
  await app.test("What the preview can't do is refused, and it stays where it is", { job: ["preview-open", "preview-play", "preview-pause", "preview-step", "preview-seek", "preview-format", "preview-rate", "preview-range", "preview-quality", "preview-audio"], way: "failure" }, async () => {
    const before = await preview();
    await refused("studio.preview.open", { project: `live-${token}-none` });
    await refused("studio.preview.seek", { scene: "no-such-scene" });
    await refused("studio.preview.step", { frames: 100_000 });
    await refused("studio.preview.format", { format: "round" });
    await refused("studio.preview.rate", { rate: 40 });
    await refused("studio.preview.range", { scene: "no-such-scene" });
    await refused("studio.preview.quality", { quality: "8k" });
    await refused("studio.preview.audio", { mode: "louder" });
    const after = await preview();
    for (const key of ["t", "playing", "rate", "format", "loop", "quality", "audio"]) assert.deepEqual(after[key], before[key], key);
  });

  await app.test("Speed, loop, layers, hidden parts and the pause from the More menu, sharpness and captions with their buttons", { job: ["preview-rate", "preview-range", "preview-layers", "preview-guides", "preview-autopause", "preview-quality"], way: "person", again: true }, async () => {
    const before = await preview();
    await more("Speed 1.5×");
    await becomes(async () => (await preview()).rate === 1.5, "The speed is not 1.5");
    await more("Loop scene");
    await becomes(async () => Boolean((await preview()).loop), "Nothing is looped");
    await more("Loop scene");
    await becomes(async () => !(await preview()).loop, "It is still looped");
    await more("Music");
    await becomes(async () => (await preview()).layers.music === false, "The music is not off");
    await control("cc");
    await becomes(async () => (await preview()).layers.captions === false, "The captions are not off");
    await more("Show redactions");
    await more("Pause when the window is hidden");
    await becomes(async () => (await preview()).pauseWhenHidden === !before.pauseWhenHidden, "The pause setting did not change");
    await control("quality");
    await becomes(async () => (await preview()).quality === "1080p", "The picture is not 1080p");
  });
  await app.test("The Assistant puts all of them back", { job: ["preview-rate", "preview-range", "preview-layers", "preview-guides", "preview-autopause", "preview-quality", "preview-audio"], way: "assistant" }, async () => {
    await app.assistant("studio.preview.rate", { rate: 1 });
    await app.assistant("studio.preview.range", { from: 1, to: 3 });
    assert.deepEqual((await preview()).loop, { from: 1, to: 3 });
    // more than two passes later the picture still moves, inside the loop
    await app.assistant("studio.preview.play", {});
    await app.person([{ action: "sleep", ms: 5000 }]);
    const first = await preview();
    await app.person([{ action: "sleep", ms: 500 }]);
    const later = await preview();
    await app.assistant("studio.preview.pause", {});
    assert.ok(first.playing && later.playing && first.t !== later.t, `The loop stands still at ${later.t}`);
    assert.ok(later.t >= 1 && later.t <= 3.1, `Outside the loop: ${later.t}`);
    await app.assistant("studio.preview.range", { loop: false });
    await app.assistant("studio.preview.layers", { music: true, captions: true });
    await app.assistant("studio.preview.guides", { redactions: false });
    await app.assistant("studio.preview.autopause", { on: true });
    await app.assistant("studio.preview.quality", { quality: "540p" });
    await app.assistant("studio.preview.audio", { mode: "live" });
    const now = await preview();
    assert.deepEqual([now.rate, now.loop, now.layers.music, now.layers.captions, now.pauseWhenHidden, now.quality, now.audio], [1, null, true, true, true, "540p", "live"]);
  });
  await app.test("Fill the window and go back, pin the bar and the scenes", { job: ["preview-fullscreen", "preview-controls"], way: "person", again: true }, async () => {
    await control("fullscreen");
    await becomes(async () => (await preview()).fullscreen, "The preview does not fill the window");
    await control("fullscreen");
    await becomes(async () => !(await preview()).fullscreen, "The editor did not come back");
    await press(`${EDIT} [data-pc-pin]`);
    await becomes(async () => (await preview()).autoHide === false, "The bar is not pinned");
    await press(`${EDIT} [data-pc-grip]`);
    await becomes(async () => (await preview()).controls.scenes.pinned, "The scenes are not pinned");
  });
  await app.test("The Assistant does the same and takes the pins out", { job: ["preview-fullscreen", "preview-controls"], way: "assistant" }, async () => {
    await app.assistant("studio.preview.fullscreen", { on: true });
    assert.equal((await preview()).fullscreen, true);
    await app.assistant("studio.preview.fullscreen", { on: false });
    await app.assistant("studio.preview.controls", { autoHide: true, scenes: false });
    const now = await preview();
    assert.deepEqual([now.fullscreen, now.autoHide, now.controls.scenes.pinned], [false, true, false]);
  });
  await app.test("Another shape from the picker", { job: "preview-format", way: "person", again: true }, async () => {
    await app.person([{ action: "wait", selector: `${EDIT} [data-format-picker] select`, state: "visible" }, { action: "select", selector: `${EDIT} [data-format-picker] select`, value: "vertical" }]);
    await app.until(async () => (await preview()).format === "vertical", "The preview is not vertical", 60_000);
  });
  await app.test("The Assistant shows the wide shape again", { job: "preview-format", way: "assistant" }, async () => {
    // the person's choice may still be finishing: "not settled" means try again in a moment, any other refusal counts
    await app.until(() => app.assistant("studio.preview.format", { format: "wide" }).then(() => true), "The person's change of shape never finished", 30_000, (error) => !/has not settled/u.test(error.message));
    assert.equal((await preview()).format, "wide");
  });
  await app.test("Run the checks from the menu", { job: "preview-check", way: "person", again: true }, async () => {
    await more("Run checks");
    await app.until(async () => typeof (await preview()).qa.pass === "boolean", "The checks gave no result", 120_000);
  });
  await app.test("The Assistant runs the checks and shows the newest state of the video", { job: ["preview-check", "preview-apply"], way: "assistant", again: true }, async () => {
    await app.until(async () => !(await preview()).qa.checking, "The checks still run", 120_000);
    assert.ok((await app.assistant("studio.preview.check")).job);
    await app.until(async () => !(await preview()).qa.checking, "The checks still run", 120_000);
    await studio("projectPatch", { project: ID, ops: [{ op: "replace", path: "/document/title", value: TITLE }] });
    const { revision } = await studio("projectState", { project: ID });
    await app.assistant("studio.preview.apply");
    assert.equal((await preview()).revision, revision);
  });

  // ── the timeline's view ──
  await app.test("Zoom, fit and select a clip on the timeline", { job: ["timeline-zoom", "timeline-select"], way: "person", again: true }, async () => {
    const { zoom } = await timeline();
    await press(`${EDIT} [data-tl-zoom="in"]`);
    await becomes(async () => (await timeline()).zoom > zoom, "It did not zoom in");
    await press(`${EDIT} [data-tl-fit]`);
    await app.person([{ action: "click", selector: `${EDIT} .tl-clip[data-clip]` }]);
    await becomes(async () => (await timeline()).selection.length === 1, "No clip is selected");
  });
  await app.test("The Assistant selects, zooms and checks a change without making it", { job: ["timeline-zoom", "timeline-select", "timeline-check"], way: "assistant", again: true }, async () => {
    const clip = (await timeline()).lanes.find((lane) => lane.clips.length).clips[0].id;
    await app.assistant("studio.timeline.select", { clips: [clip] });
    assert.deepEqual((await timeline()).selection, [clip]);
    await app.assistant("studio.timeline.zoom", { pxPerSecond: 240 });
    assert.equal(Math.round((await timeline()).zoom), 240);
    const before = await studio("projectState", { project: ID });
    await app.assistant("studio.timeline.check");
    assert.equal((await studio("projectState", { project: ID })).revision, before.revision);
  });
  await app.test("A clip that isn't there can't be selected", { job: ["timeline-zoom", "timeline-select"], way: "failure" }, async () => {
    const before = await timeline();
    await refused("studio.timeline.select", { clips: ["no-such-clip"] });
    await refused("studio.timeline.zoom", { pxPerSecond: -5 });
    const after = await timeline();
    assert.deepEqual([after.selection, after.zoom], [before.selection, before.zoom]);
  });

  // ── the link ──
  const answers = async (url) => (await fetch(url)).status;
  await app.test("Share a link from the menu, open it, and end it", { job: ["preview-share", "preview-revoke"], way: "person", again: true }, async () => {
    await more("Share link…");
    const link = await becomes(async () => (await studio("previewLinks", { project: ID })).links.find((item) => !item.revokedAt), "No link was made");
    await press(`${EDIT} [data-preview-share] [data-revoke]`);
    await becomes(async () => { const now = (await studio("previewLinks", { project: ID })).links.find((item) => item.id === link.id); return !now || now.revokedAt; }, "The link was not ended");
  });
  await app.test("The Assistant's network link opens until it is ended", { job: ["preview-share", "preview-revoke"], way: "assistant" }, async () => {
    const { id, lanUrl, note } = await app.assistant("studio.preview.share", { lan: true, days: 1 });
    assert.ok(lanUrl, note || "there is no network address");
    assert.equal(await answers(lanUrl), 200);
    await app.assistant("studio.preview.revoke", { id });
    assert.notEqual(await answers(lanUrl).catch(() => 0), 200, "the ended link still opens");
  });
  await app.test("A link that isn't there can't be ended, and one for a year isn't made", { job: ["preview-share", "preview-revoke"], way: "failure" }, async () => {
    await refused("studio.preview.revoke", { id: "nope" });
    await refused("studio.preview.share", { days: 365 });
    assert.equal((await studio("previewLinks", { project: ID })).links.filter((item) => !item.revokedAt).length, 0);
  });

  // ── finished renders ──
  // Cancelled in a video of three minutes: a fast computer has the short one ready before anybody can press Cancel.
  const LONG = `live-${token}-long`, longFilms = async () => (await readdir(path.join(folderOf(LONG), "renders")).catch(() => [])).filter((name) => name.endsWith(".mp4"));
  const openLong = async () => {
    if (await exists(folderOf(LONG))) return app.assistant("studio.project.select", { project: LONG });
    const long = path.join(material, "long.mp4");
    await exec("ffmpeg", ["-v", "error", "-stream_loop", "17", "-i", film, "-c", "copy", long]); await chown(long, uid, gid);
    await app.assistant("studio.project.create", { title: `Live ${token} long` });
    const { jobs } = await app.assistant("studio.media.add", { files: [long], place: true });
    assert.equal((await jobEnd(jobs[0].job)).status, "done");
    return app.until(async () => (await read("studio.state")).clips > 0, "The film is not on the timeline");
  };
  await app.test("Cancel a render", { job: "job-cancel", way: "person", again: true }, async () => {
    await openLong();
    await mode("export");
    await press(`${EXPORT} [data-render]`);
    const job = await becomes(async () => (await studio("renderJobs", { project: LONG })).find((item) => !item.type && ["queued", "running"].includes(item.status)), "No render started");
    await app.person([{ action: "wait", selector: `${EXPORT} [data-jobs] .studio-job button`, state: "visible" }, { action: "click", selector: `${EXPORT} [data-jobs] .studio-job button` }]);
    assert.equal((await jobEnd(job.id)).status, "cancelled");
    assert.deepEqual(await longFilms(), []);
  });
  await app.test("The Assistant cancels a render", { job: "job-cancel", way: "assistant" }, async () => {
    await openLong();
    const { job } = await app.assistant("studio.render.start");
    await app.assistant("studio.job.cancel", { job });
    assert.equal((await jobEnd(job)).status, "cancelled");
    assert.deepEqual(await longFilms(), []);
  });
  await app.assistant("studio.project.select", { project: ID }); await mode("export");
  assert.equal((await jobEnd((await app.assistant("studio.render.start")).job)).status, "done"); // the film the next cases work with
  await app.test("A job that isn't there can't be cancelled", { job: "job-cancel", way: "failure" }, () => refused("studio.job.cancel", { job: "no-such-job" }));
  await app.test("Play a finished render", { job: "render-play", way: "person", again: true }, async () => {
    await app.assistant("studio.project.select", { project: ID }); await mode("export");
    await renderButton("play-fill");
    await app.person([{ action: "wait", selector: `${EXPORT} video.studio-player`, state: "visible" }]);
    await becomes(async () => (await app.person([{ action: "eval", code: `return document.querySelector('${EXPORT} video.studio-player').currentTime;` }]))[0] > 0.2, "The film does not play");
  });
  await app.test("Play it by the Assistant", { job: "render-play", way: "assistant" }, async () => {
    const [{ key }] = await studio("renderList", { project: ID });
    assert.equal((await app.assistant("studio.render.play", { key })).key, key);
  });
  await app.test("A copy in a folder never replaces a file", { job: "render-save", way: "assistant" }, async () => {
    for (const count of [1, 2]) {
      assert.equal((await jobEnd((await app.assistant("studio.render.save", { folder: material })).job)).status, "done");
      const copies = (await readdir(material)).filter((name) => name.startsWith(TITLE));
      assert.equal(copies.length, count);
      for (const name of copies) assert.deepEqual(await readFile(path.join(material, name)), await readFile(path.join(folderOf(ID), "renders", (await films())[0])));
    }
  });
  await app.test("Save a copy with the folder window", { job: "render-save", way: "person", again: true }, async () => {
    const before = await readdir(material);
    await renderButton("download");
    // The window may start in the home folder or in Videos: go to the folder that holds ours, then choose ours.
    const row = (name) => ({ selector: ".ofm-dialog-root .ofm-item-name", words: name, timeout: 4000 }), ours = row(path.basename(material));
    if ((await app.overlay([{ action: "click", ...ours, optional: true }]))[0] === null) await app.overlay([{ action: "doubleclick", ...row(path.basename(videos)) }, { action: "click", ...ours, timeout: 15_000 }]);
    await app.overlay([{ action: "sleep", ms: 300 }, { action: "click", selector: ".ofm-dialog-root .ofm-dialog-btn-primary" }]);
    const added = await app.until(async () => { const now = (await readdir(material)).filter((name) => !before.includes(name) && name.endsWith(".mp4")); return now.length ? now : null; }, "No copy came into the folder", 30_000);
    assert.equal(added.length, 1);
    await app.until(async () => Buffer.compare(await readFile(path.join(material, added[0])), await readFile(path.join(folderOf(ID), "renders", (await films())[0]))) === 0, "The copy is not the same film", 20_000);
  });
  const clipboard = async () => JSON.stringify(await app.rpc("ClipboardRpc.read", {}));
  await app.test("Share puts the film on the clipboard", { job: "render-copy", way: "person", again: true }, async () => {
    await renderButton("share");
    await becomes(async () => (await clipboard()).includes(ID), "The film is not on the clipboard");
  });
  await app.test("The Assistant copies the same file", { job: "render-copy", way: "assistant" }, async () => {
    const { path: file } = await app.assistant("studio.render.copy");
    assert.ok((await clipboard()).includes(path.basename(file)));
  });
  const files = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === "org.appmage.Files");
  await app.test("Show in Files opens Files", { job: "render-show-in-files", way: "person", again: true }, async () => {
    const before = new Set((await files()).map((item) => item.id));
    await renderButton("folder2-open");
    const opened = await becomes(async () => (await files()).find((item) => !before.has(item.id)), "Files did not open");
    await app.rpc("DesktopWindowRpc.performAction", { id: opened.id, action: "close" });
  });
  await app.test("The Assistant shows the same folder", { job: "render-show-in-files", way: "assistant" }, async () => {
    const before = new Set((await files()).map((item) => item.id));
    assert.equal((await app.assistant("studio.render.show-in-files")).folder, path.join(folderOf(ID), "renders"));
    const opened = await becomes(async () => (await files()).find((item) => !before.has(item.id)), "Files did not open");
    await app.rpc("DesktopWindowRpc.performAction", { id: opened.id, action: "close" });
  });
  await app.test("A render that isn't there is refused everywhere, and the film stays", { job: ["render-play", "render-save", "render-copy", "render-show-in-files", "render-delete"], way: "failure" }, async () => {
    const before = await films();
    for (const command of ["play", "save", "copy", "show-in-files", "delete"]) await refused(`studio.render.${command}`, { key: "no-such-render" });
    assert.deepEqual(await films(), before);
  });

  // ── kept render work ──
  await app.test("The Assistant counts and clears the kept render work; the film stays", { job: ["cache-stats", "cache-clear"], way: "assistant", again: true }, async () => {
    const before = await app.assistant("studio.cache.stats");
    assert.ok(Object.values(before.document).some((kind) => kind?.files > 0), "a render keeps some work");
    await app.assistant("studio.cache.clear");
    const after = await app.assistant("studio.cache.stats");
    for (const kind of ["scenes", "audio", "proxies", "overlays"]) assert.equal(after.document[kind].files, 0, kind);
    assert.equal((await films()).length, 1);
  });
  await app.test("A kind of kept work that isn't known is refused", { job: ["cache-stats", "cache-clear"], way: "failure" }, async () => {
    await refused("studio.cache.clear", { kinds: ["renders"] });
    await refused("studio.cache.stats", { tab: "no-such-tab" });
    assert.equal((await films()).length, 1);
  });

  await app.again(async () => { await app.assistant("studio.project.select", { project: ID }); await mode("edit"); });
  app.toRepeat = [];
  await app.test("Move a render to the Trash: No keeps it, Yes moves only it", { job: "render-delete", way: "person" }, async () => {
    const [name] = await films();
    await renderButton("trash");
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([{ action: "sleep", ms: 800 }]);
    assert.deepEqual(await films(), [name]);
    await renderButton("trash");
    await app.overlay([{ action: "wait", selector: ".oud-actions .oud-danger", state: "visible" }, { action: "click", selector: ".oud-actions .oud-danger" }]);
    await becomes(async () => (await films()).length === 0, "The film is still there");
    assert.ok((await trashed()).some((item) => path.basename(item.from) === name), "it is in the Trash");
    assert.ok(await exists(path.join(folderOf(ID), "document.json")), "the video stays");
  });
  await app.test("The Assistant moves a render to the Trash", { job: "render-delete", way: "assistant" }, async () => {
    const end = await jobEnd((await app.assistant("studio.render.start", { draft: true })).job);
    assert.equal(end.status, "done", end.error?.message);
    await app.assistant("studio.library.refresh");
    await app.until(async () => (await read("studio.state")).renders.some((item) => item.path), "The new film is not listed");
    const { key } = (await read("studio.state")).renders.find((item) => item.path);
    await app.assistant("studio.render.delete", { key });
    assert.deepEqual(await films(), []);
  });
  await app.test("The Assistant renders anyway when the person wants it", { job: "render-anyway", way: "assistant" }, async () => {
    await studio("projectPatch", { project: ID, ops: [{ op: "add", path: "/presentation/qa", value: { rules: "film" } }] });
    const stopped = await jobEnd((await app.assistant("studio.render.start")).job);
    assert.equal(stopped.error?.code, "STUDIO_QA_FAILED");
    const end = await jobEnd((await app.assistant("studio.render.anyway", { job: stopped.id, reason: "a film without music is wanted" })).job);
    assert.equal(end.status, "done", end.error?.message);
    await studio("projectPatch", { project: ID, ops: [{ op: "remove", path: "/presentation/qa" }] });
    await app.assistant("studio.library.refresh");
    await app.until(async () => (await read("studio.state")).renders.some((item) => item.path), "The new film is not listed");
    await app.assistant("studio.render.delete", { key: (await read("studio.state")).renders.find((item) => item.path).key });
    assert.deepEqual(await films(), []);
  });
  app.notRun("A new tab is refused", { job: "new-tab", way: "failure" }, "The command takes nothing, so there is nothing it could refuse");
  for (const way of ["person", "reopen"]) app.notRun("What has no button", { job: ["cache-stats", "cache-clear", "timeline-check", "preview-audio", "preview-apply"], way }, "No button in Studio: only the Assistant and other programs use it");
  await app.test("Render anyway makes the film that only the checks stopped", { job: "render-anyway", way: "person", again: true }, async () => {
    // The strict rules for a film stop a video without music.
    await studio("projectPatch", { project: ID, ops: [{ op: "add", path: "/presentation/qa", value: { rules: "film" } }] });
    const stopped = await jobEnd((await app.assistant("studio.render.start")).job);
    assert.deepEqual([stopped.status, stopped.error?.code, await films()], ["failed", "STUDIO_QA_FAILED", []]);
    const known = (await studio("renderJobs", { project: ID })).map((item) => item.id);
    await mode("export");
    await app.person([{ action: "click", selector: `${EXPORT} [data-jobs] button`, words: "Render anyway", timeout: 20_000 }]);
    const job = await app.until(async () => (await studio("renderJobs", { project: ID })).find((item) => !item.type && !known.includes(item.id)), "No render started");
    const end = await jobEnd(job.id);
    assert.equal(end.status, "done", end.error?.message);
    assert.equal((await films()).length, 1);
    await studio("projectPatch", { project: ID, ops: [{ op: "remove", path: "/presentation/qa" }] });
    await app.assistant("studio.library.refresh");
    await app.until(async () => (await read("studio.state")).renders.some((item) => item.path), "The new film is not listed");
    await app.assistant("studio.render.delete", { key: (await read("studio.state")).renders.find((item) => item.path).key });
    assert.deepEqual(await films(), []);
  });

  // ── the library and the tabs ──
  await app.test("Rename and duplicate from the menu on Home", { job: ["project-rename", "project-duplicate"], way: "person" }, async () => {
    await cardMenu(TITLE, "bi-copy");
    await app.until(async () => (await studio("libraryList")).some((item) => item.title === COPY), "There is no copy", 60_000);
    const copy = (await studio("libraryList")).find((item) => item.title === COPY);
    app.cleanup(() => rm(folderOf(copy.id), { recursive: true, force: true }));
    assert.deepEqual((await readdir(path.join(folderOf(copy.id), "media"))).sort(), (await readdir(path.join(folderOf(ID), "media"))).sort());
    await app.until(async () => (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(".studio-card-holder strong")].some((item) => item.textContent === ${JSON.stringify(COPY)});` }]))[0], "The copy is not on Home", 20_000);
    await cardMenu(COPY, "bi-pencil");
    await app.overlay([{ action: "wait", selector: ".oud-actions .oud-btn", state: "visible" }, { action: "type", selector: ".oud-input", value: `Live ${token} renamed` }, { action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
    await becomes(async () => (await document(copy.id)).title === `Live ${token} renamed`, "The new title is not in the file");
  });
  await app.test("The Assistant renames and duplicates", { job: ["project-rename", "project-duplicate"], way: "assistant", again: true }, async () => {
    const { project, job } = await app.assistant("studio.project.duplicate", { project: ID, title: `Live ${token} second` });
    assert.equal((await jobEnd(job)).status, "done");
    app.cleanup(() => rm(folderOf(project), { recursive: true, force: true }));
    await app.assistant("studio.project.rename", { project, title: `Live ${token} third` });
    assert.equal((await document(project)).title, `Live ${token} third`);
    assert.equal((await document(ID)).title, TITLE, "the first one keeps its title");
  });
  await app.test("An empty title and a video that isn't there are refused", { job: ["project-rename", "project-duplicate"], way: "failure" }, async () => {
    const before = (await readdir(library)).sort();
    await refused("studio.project.rename", { project: ID, title: "  " });
    await refused("studio.project.duplicate", { project: `live-${token}-none` });
    assert.equal((await document(ID)).title, TITLE);
    assert.deepEqual((await readdir(library)).sort(), before);
  });
  await app.test("Refresh on Home shows a video that is gone from the disk", { job: "library-refresh", way: "person" }, async () => {
    const gone = `live-${token}-gone`;
    await studio("projectCreate", { id: gone, title: `Live ${token} gone`, kind: "video", formats: [{ id: "wide", width: 1920, height: 1080 }] });
    await rm(folderOf(gone), { recursive: true });
    await goHome();
    await app.person([{ action: "click", selector: ".studio-home-head .studio-btn" }]);
    await becomes(async () => !(await app.person([{ action: "text", selector: ".studio-home" }]))[0].includes(`Live ${token} gone`), "The video is still shown");
  });
  await app.test("The Assistant reads the list again", { job: "library-refresh", way: "assistant" }, async () => {
    await app.assistant("studio.library.refresh");
    assert.equal((await read("studio.state")).libraryCount, (await studio("libraryList")).length);
  });
  await app.test("Reading the list again takes no other wish", { job: "library-refresh", way: "failure" }, () => refused("studio.library.refresh", { project: ID }));

  const tabs = async () => (await read("studio.state")).tabs;
  await app.test("A new tab, another tab and closing one with the mouse", { job: ["new-tab", "select-tab", "project-close"], way: "person", again: true }, async () => {
    await app.assistant("studio.project.select", { project: ID });
    const before = (await tabs()).length;
    await app.person([{ action: "click", selector: ".oas-add-tab-button" }]);
    await becomes(async () => (await read("studio.state")).home, "Home did not come to the front");
    const mine = (await tabs()).find((tab) => tab.project === ID);
    await app.person([{ action: "click", selector: `.oas-tab[data-tab-id=${JSON.stringify(mine.id)}]` }]);
    await becomes(async () => (await read("studio.state")).project === ID, "The video's tab did not come to the front");
    await app.person([{ action: "eval", code: `document.querySelector('.oas-tab[data-tab-id=${JSON.stringify(mine.id)}]').closest(".oas-tab-row").querySelector(".oas-tab-close").click(); return true;` }]);
    await becomes(async () => !(await tabs()).some((tab) => tab.project === ID), "The tab is still open");
    assert.ok((await tabs()).length <= before);
    assert.ok(await exists(folderOf(ID)), "the video stays");
  });
  await app.test("The Assistant opens, chooses and closes tabs", { job: ["new-tab", "select-tab", "project-close"], way: "assistant" }, async () => {
    await app.assistant("studio.project.select", { project: ID });
    const mine = (await tabs()).find((tab) => tab.project === ID);
    await app.assistant("app.tab.new");
    assert.equal((await read("studio.state")).home, true);
    await app.assistant("app.tab.select", mine.id);
    assert.equal((await read("studio.state")).project, ID);
    await app.assistant("studio.project.close");
    assert.equal((await tabs()).some((tab) => tab.project === ID), false);
  });
  await app.test("A tab that isn't there can't be chosen or closed", { job: ["select-tab", "project-close"], way: "failure" }, async () => {
    const before = await tabs();
    await refused("app.tab.select", "no-such-tab");
    await refused("studio.project.close", { tab: "no-such-tab" });
    assert.deepEqual(await tabs(), before);
  });

  await app.test("Close the preview from its menu", { job: "preview-close", way: "person", again: true }, async () => {
    await openPreview();
    await more("Close preview");
    await becomes(async () => !(await preview()).open, "The preview is still open");
  });
  await app.test("The Assistant closes the preview", { job: "preview-close", way: "assistant" }, async () => {
    await openPreview();
    await app.assistant("studio.preview.close");
    assert.equal((await preview()).open, false);
  });
  await app.test("Without a preview its controls are refused", { job: ["preview-close", "preview-fullscreen", "preview-controls", "preview-guides", "preview-layers", "preview-autopause", "preview-apply", "preview-check"], way: "failure" }, async () => {
    for (const [command, input] of [["fullscreen", { on: true }], ["controls", { visible: true }], ["guides", { redactions: true }], ["layers", { music: false }], ["autopause", { on: true }], ["apply", {}], ["check", {}]]) await refused(`studio.preview.${command}`, input);
  });

  await app.test("After closing and opening, the video, its title and its tab are there again", { job: ["project-select", "mode-set", "project-rename", "render-delete", "new-tab", "select-tab"], way: "reopen" }, async () => {
    await app.assistant("studio.project.select", { project: ID });
    await app.assistant("studio.mode.set", { mode: "media" });
    await app.person([{ action: "sleep", ms: 1500 }]);
    await app.close();
    await app.openFromLauncher();
    const mine = await becomes(async () => (await tabs()).find((tab) => tab.project === ID), "The video's tab did not come back");
    assert.deepEqual([mine.title, mine.mode], [TITLE, "media"]);
    assert.deepEqual(await films(), []);
  });
  await app.again(async () => { await app.assistant("studio.project.select", { project: ID }); await mode("edit"); });
} finally {
  await app.finish();
}
