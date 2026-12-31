// Studio, the everyday jobs as a person does them: make a video, add a file, a title, split and trim, sound, undo,
// export and Trash. Each job is also done the Assistant's way, has one failure case and is checked in the video's files
// on the disk (and in the exported file), not in the window. Everything is in videos and one folder the script makes.
// Not here: narration and AI review (account and money), recording (it films the person's screen).
// Run: just test-apps-live --instance <n> --app org.appmage.Studio
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chown, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Studio", name: "Studio" });
const uid = Number(app.uid);
const token = randomUUID().slice(0, 8);
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
/** Selectors in the tab that is in front. */
const TAB = ".studio-tab:not([hidden])";
const EDIT = `${TAB} [data-mode-panel="edit"]`;
const DIALOG = "dialog.studio-dialog[open]";

const { home, videos } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = (await lstat(home)).gid;
const library = path.join(videos, "Studio");
const folderOf = (id) => path.join(library, `${id}.amstudio`);
const layer = async (id, name) => JSON.parse(await readFile(path.join(folderOf(id), `${name}.json`), "utf8"));
const clips = async (id) => (await layer(id, "timeline")).tracks.flatMap((track) => track.clips.map((clip) => ({ ...clip, track: track.kind })));
const pictures = async (id) => (await clips(id)).filter((clip) => clip.asset && clip.track === "video");
const titles = async (id) => (await clips(id)).filter((clip) => clip.template);
const rendered = async (id) => (await readdir(path.join(folderOf(id), "renders")).catch(() => [])).filter((name) => name.endsWith(".mp4")).sort();
const studio = async (method, params) => {
  const answer = await app.rpc(`StudioRpc.${method}`, params);
  if (!answer?.ok) throw Object.assign(new Error(answer?.error?.message || `${method} failed`), { code: answer?.error?.code });
  return answer.data;
};

// Every video of this run has the run's own token in its id; nothing else is ever removed.
const trash = path.join(home, ".local/share/Trash");
const trashed = async () => {
  const items = [];
  for (const name of await readdir(path.join(trash, "info")).catch(() => [])) {
    const info = path.join(trash, "info", name);
    try {
      const from = decodeURIComponent((await readFile(info, "utf8")).match(/^Path=(.*)$/mu)?.[1] || "");
      items.push({ info, from, file: path.join(trash, "files", name.replace(/\.trashinfo$/u, "")) });
    } catch { /* not ours */ }
  }
  return items;
};
const inTrash = async (id) => (await trashed()).find((item) => item.from === folderOf(id))?.file ?? null;
const ours = (name) => name.startsWith(`live-${token}-`) && name.endsWith(".amstudio");
app.cleanup(async () => {
  for (const name of await readdir(library).catch(() => [])) if (ours(name)) await rm(path.join(library, name), { recursive: true, force: true });
  for (const item of await trashed()) if (path.dirname(item.from) === library && ours(path.basename(item.from))) {
    await rm(item.file, { recursive: true, force: true });
    await rm(item.info, { force: true });
  }
});
const material = await mkdtemp(path.join(videos, "appmage-live-studio-"));
await chown(material, uid, gid);
app.cleanup(() => rm(material, { recursive: true, force: true }));
const own = async (name, make) => { const file = path.join(material, name); await make(file); await chown(file, uid, gid); return file; };

/** Home, where the videos are; a click on New video or on one of them. */
const goHome = () => app.person([
  { action: "eval", code: 'if (document.querySelector(".studio-home").hidden) document.querySelector(".oas-add-tab-button").click(); return true;' },
  { action: "wait", selector: ".studio-home:not([hidden]) .studio-card-new", state: "visible" },
]);
const fillNewVideo = async (title) => {
  await goHome();
  await app.person([
    { action: "click", selector: ".studio-card-new" },
    { action: "wait", selector: `${DIALOG} input[name=title]`, state: "visible" },
    { action: "type", selector: `${DIALOG} input[name=title]`, value: title },
    { action: "click", selector: `${DIALOG} [data-create]` },
  ]);
};
const front = (title) => app.until(async () => {
  const [shown] = await app.person([{ action: "text", selector: `${EDIT} [data-title]` }]);
  return shown === title;
}, `"${title}" is not the video in front`);
const mode = (name) => app.person([{ action: "click", selector: `.studio-moderow [data-mode="${name}"]` }, { action: "wait", selector: `${TAB} [data-mode-panel="${name}"]`, state: "visible" }]);
const jobEnd = (job) => app.until(async () => {
  const now = await studio("renderStatus", { job });
  return ["queued", "running"].includes(now.status) ? null : now;
}, "The job did not end", 300_000);
const probe = async (file) => JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file])).stdout);
const loudest = async (file) => Number((await exec("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"])).stderr.match(/max_volume: (-?[\d.]+|-inf) dB/u)?.[1]?.replace("-inf", "-Infinity"));

const TITLE = `Live ${token} person`, VIDEO = `live-${token}-person`;
const OTHER_TITLE = `Live ${token} assistant`, OTHER = `live-${token}-assistant`;
const EMPTY = `live-${token}-empty`;

try {
  const film = await own("holiday.mp4", (file) => exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]));
  const broken = await own("broken.mp4", (file) => writeFile(file, "This is no video.\n"));

  // ── a new video ──
  await app.test("New video from Home", { job: "create-video", way: "person" }, async () => {
    await app.openFromLauncher();
    await fillNewVideo(TITLE);
    await app.until(() => exists(path.join(folderOf(VIDEO), "document.json")), "The video is not on the disk");
    const made = await layer(VIDEO, "document");
    assert.equal(made.title, TITLE);
    assert.deepEqual([made.formats[0].width, made.formats[0].height], [1920, 1080]);
    assert.equal((await lstat(folderOf(VIDEO))).uid, uid, "it belongs to the person");
    await front(TITLE);
  });
  await app.test("A new video by the Assistant is the same", { job: "create-video", way: "assistant" }, async () => {
    await app.assistant("studio.project.create", { title: OTHER_TITLE });
    const [byPerson, byAssistant] = [await layer(VIDEO, "document"), await layer(OTHER, "document")];
    assert.equal(byAssistant.title, OTHER_TITLE);
    assert.deepEqual([byAssistant.kind, byAssistant.fps, byAssistant.formats], [byPerson.kind, byPerson.fps, byPerson.formats]);
  });
  await app.test("A video without a title is not made, and the dialog says so", { job: "create-video", way: "failure" }, async () => {
    const before = (await readdir(library)).sort();
    await fillNewVideo("   ");
    await app.person([{ action: "wait", selector: `${DIALOG} .studio-dialog-error`, state: "visible" }, { action: "click", selector: `${DIALOG} [data-cancel]` }, { action: "wait", selector: DIALOG, state: "absent" }]);
    assert.deepEqual((await readdir(library)).sort(), before);
  });

  // ── a file of the person's ──
  const sameFile = async (id) => {
    const [asset] = (await layer(id, "assets")).assets.filter((item) => item.kind === "video");
    assert.ok(asset, "the video has the file");
    const [clip] = await pictures(id);
    assert.equal(clip?.asset, `asset:${asset.id}`, "it is on the timeline");
    const copies = await readdir(path.join(folderOf(id), "media"));
    const bytes = await readFile(film);
    for (const name of copies) if (bytes.equals(await readFile(path.join(folderOf(id), "media", name)).catch(() => Buffer.alloc(0)))) return;
    throw new Error("The copy in the video is not the same file");
  };
  await app.test("Add files puts the chosen film on the timeline", { job: "add-media", way: "person" }, async () => {
    await app.assistant("studio.project.select", { project: VIDEO });
    await front(TITLE);
    await app.person([{ action: "click", selector: `${EDIT} [data-start-add]` }]);
    const choose = (name, action) => ({ action, selector: ".ofm-dialog-root .ofm-item-name", words: name });
    await app.overlay([
      { action: "wait", selector: ".ofm-dialog-root .ofm-browser-item", state: "visible", timeout: 15_000 },
      choose(path.basename(material), "doubleclick"), choose("holiday.mp4", "click"),
      { action: "click", selector: ".ofm-dialog-root .ofm-dialog-btn-primary" },
    ]);
    await app.until(async () => (await pictures(VIDEO)).length === 1, "The film is not on the timeline", 60_000);
    await sameFile(VIDEO);
  });
  await app.test("Added by the Assistant it is the same", { job: "add-media", way: "assistant" }, async () => {
    await app.assistant("studio.media.add", { tab: await tabOf(OTHER), files: [film], place: true });
    await app.until(async () => (await pictures(OTHER)).length === 1, "The film is not on the timeline", 60_000);
    await sameFile(OTHER);
  });
  await app.test("A damaged file adds nothing", { job: "add-media", way: "failure" }, async () => {
    const before = [await layer(OTHER, "assets"), await layer(OTHER, "timeline")];
    const { jobs } = await app.assistant("studio.media.add", { tab: await tabOf(OTHER), files: [broken], place: true });
    assert.equal((await jobEnd(jobs[0].job)).status, "failed");
    assert.deepEqual([await layer(OTHER, "assets"), await layer(OTHER, "timeline")], before);
  });

  // ── a title ──
  const words = async (id) => (await titles(id)).map((clip) => clip.params.title);
  await app.test("Add a title, then change its words", { job: "edit-title", way: "person" }, async () => {
    await app.assistant("studio.project.select", { project: VIDEO });
    await app.person([
      { action: "click", selector: `${EDIT} [data-add-title]` },
      { action: "wait", selector: `${DIALOG} input[name=text]`, state: "visible" },
      { action: "type", selector: `${DIALOG} input[name=text]`, value: "Our holiday" },
      { action: "click", selector: `${DIALOG} [data-add]` },
      { action: "wait", selector: DIALOG, state: "absent", timeout: 20_000 },
    ]);
    assert.deepEqual(await words(VIDEO), ["Our holiday"]);
    await openTimeline();
    await press((await titles(VIDEO))[0].id);
    await app.person([{ action: "wait", selector: `${EDIT} [data-field="text"]`, state: "visible" }, { action: "type", selector: `${EDIT} [data-field="text"]`, value: "Our holiday in May" }, { action: "key", selector: `${EDIT} [data-field="text"]`, key: "Tab" }]);
    await app.until(async () => (await words(VIDEO))[0] === "Our holiday in May", "The new words are not in the video");
    assert.equal((await titles(VIDEO)).length, 1);
  });
  await app.test("A title by the Assistant is the same", { job: "edit-title", way: "assistant" }, async () => {
    const tab = await tabOf(OTHER);
    await app.assistant("studio.timeline.edit", { tab, op: "insert", template: "title-card", params: { background: "transparent", title: "Our holiday" }, at: 0, duration: 3 });
    await app.assistant("studio.timeline.edit", { tab, op: "set", clip: (await titles(OTHER))[0].id, params: { title: "Our holiday in May" } });
    const [mine, theirs] = [(await titles(VIDEO))[0], (await titles(OTHER))[0]];
    assert.deepEqual([theirs.template, theirs.params, theirs.at, theirs.duration], [mine.template, mine.params, mine.at, mine.duration]);
  });
  await app.test("A title without words is not added", { job: "edit-title", way: "failure" }, async () => {
    await app.assistant("studio.project.select", { project: VIDEO });
    const before = await layer(VIDEO, "timeline");
    await app.person([
      { action: "click", selector: `${EDIT} [data-add-title]` },
      { action: "wait", selector: `${DIALOG} [data-add]`, state: "visible" },
      { action: "click", selector: `${DIALOG} [data-add]` },
      { action: "wait", selector: `${DIALOG} .studio-dialog-error`, state: "visible" },
      { action: "click", selector: `${DIALOG} [data-cancel]` },
    ]);
    assert.deepEqual(await layer(VIDEO, "timeline"), before);
  });

  // ── split and trim ──
  const lengths = async (id) => (await pictures(id)).map((clip) => Math.round((clip.duration ?? (clip.out ?? 4) - (clip.in ?? 0)) * 30));
  await app.test("Split at the playhead, then trim a frame off the end", { job: "split-and-trim", way: "person" }, async () => {
    await openTimeline();
    await press((await pictures(VIDEO))[0].id);
    const lane = `${EDIT} [data-tl-scroll]`;
    await app.person([
      { action: "key", selector: lane, key: "Enter" }, // the playhead goes to the start of the clip
      { action: "sleep", ms: 500 },
      { action: "key", selector: lane, key: "ArrowRight", shift: true },
      { action: "key", selector: lane, key: "ArrowRight", shift: true }, // at once: two seconds, however long the pictures take
    ]);
    await app.until(async () => Math.abs((await app.assistant("app.state.read", { id: "studio.preview.state", input: { tab: await tabOf(VIDEO) } })).value.t - 2) < 0.02, "The playhead is not at two seconds");
    await app.person([
      { action: "wait", selector: `${EDIT} [data-tl-tool="split"]`, state: "enabled" },
      { action: "click", selector: `${EDIT} [data-tl-tool="split"]` },
    ]);
    await app.until(async () => (await pictures(VIDEO)).length === 2, "The clip is not in two parts");
    assert.deepEqual(await lengths(VIDEO), [60, 60]);
    await press((await pictures(VIDEO))[1].id);
    await app.person([{ action: "key", selector: lane, key: "ArrowLeft", alt: true }]);
    await app.until(async () => (await lengths(VIDEO))[1] === 59, "The second part is not one frame shorter");
    assert.equal((await lengths(VIDEO))[0], 60, "the first part stays as it was");
  });
  await app.test("Split and trimmed by the Assistant it is the same", { job: "split-and-trim", way: "assistant" }, async () => {
    const tab = await tabOf(OTHER);
    await app.assistant("studio.timeline.edit", { tab, op: "split", clip: (await pictures(OTHER))[0].id, at: 2 });
    await app.assistant("studio.timeline.edit", { tab, op: "trim", clip: (await pictures(OTHER))[1].id, edge: "out", by: -1 / 30 });
    assert.deepEqual(await lengths(OTHER), await lengths(VIDEO));
  });
  await app.test("A split outside the clip changes nothing", { job: "split-and-trim", way: "failure" }, async () => {
    const before = await layer(OTHER, "timeline");
    await assert.rejects(app.assistant("studio.timeline.edit", { tab: await tabOf(OTHER), op: "split", clip: (await pictures(OTHER))[0].id, at: 60 }));
    assert.deepEqual(await layer(OTHER, "timeline"), before);
  });

  // ── sound ──
  await app.test("Mute the first part, then half the sound of the second", { job: "clip-sound", way: "person" }, async () => {
    await openTimeline();
    const [first, second] = await pictures(VIDEO);
    await press(first.id);
    await app.person([{ action: "wait", selector: `${EDIT} [data-field="mute"]`, state: "visible" }, { action: "check", selector: `${EDIT} [data-field="mute"]`, value: true }]);
    await app.until(async () => (await pictures(VIDEO))[0].volume === 0, "The first part is not muted");
    await press(second.id);
    await app.person([{ action: "wait", selector: `${EDIT} [data-field="volume"]`, state: "visible" }, { action: "type", selector: `${EDIT} [data-field="volume"]`, value: "50" }, { action: "key", selector: `${EDIT} [data-field="volume"]`, key: "Tab" }]);
    await app.until(async () => (await pictures(VIDEO))[1].volume === 0.5, "The second part is not quieter");
    assert.equal((await pictures(VIDEO))[0].volume, 0, "the first part is still muted");
  });
  await app.test("The Assistant mutes and quietens the same way", { job: "clip-sound", way: "assistant" }, async () => {
    const tab = await tabOf(OTHER), [first, second] = await pictures(OTHER);
    await app.assistant("studio.timeline.edit", { tab, op: "set", clip: first.id, volume: 0 });
    await app.assistant("studio.timeline.edit", { tab, op: "set", clip: second.id, volume: 0.5 });
    assert.deepEqual((await pictures(OTHER)).map((clip) => clip.volume), (await pictures(VIDEO)).map((clip) => clip.volume));
  });
  await app.test("A title has no sound to change", { job: "clip-sound", way: "failure" }, async () => {
    const before = await layer(OTHER, "timeline");
    await assert.rejects(app.assistant("studio.timeline.edit", { tab: await tabOf(OTHER), op: "set", clip: (await titles(OTHER))[0].id, volume: 0.5 }));
    assert.deepEqual(await layer(OTHER, "timeline"), before);
  });

  // ── undo and redo ──
  await app.test("Ctrl+Z takes a deleted clip back, Ctrl+Shift+Z deletes it again", { job: ["edit-undo", "edit-redo"], way: "person" }, async () => {
    await openTimeline();
    const lane = `${EDIT} [data-tl-scroll]`, before = await layer(VIDEO, "timeline");
    await press((await pictures(VIDEO))[1].id);
    await app.person([{ action: "key", selector: lane, key: "Delete" }]);
    await app.until(async () => (await pictures(VIDEO)).length === 1, "The clip is still there");
    const after = await layer(VIDEO, "timeline");
    await app.person([{ action: "key", selector: lane, key: "z", ctrl: true }]);
    await app.until(async () => (await pictures(VIDEO)).length === 2, "The clip did not come back");
    assert.deepEqual(await layer(VIDEO, "timeline"), before);
    await app.person([{ action: "key", selector: lane, key: "z", ctrl: true, shift: true }]);
    await app.until(async () => (await pictures(VIDEO)).length === 1, "Redo did not delete it again");
    assert.deepEqual(await layer(VIDEO, "timeline"), after);
    await app.person([{ action: "click", selector: `${EDIT} [data-tl-tool="undo"]` }]);
    await app.until(async () => (await pictures(VIDEO)).length === 2, "The Undo button did nothing");
  });
  await app.test("Undo and redo by the Assistant do the same", { job: ["edit-undo", "edit-redo"], way: "assistant" }, async () => {
    const tab = await tabOf(OTHER), before = await layer(OTHER, "timeline");
    await app.assistant("studio.timeline.edit", { tab, op: "delete", clip: (await pictures(OTHER))[1].id });
    const after = await layer(OTHER, "timeline");
    await app.assistant("studio.edit.undo", { tab });
    assert.deepEqual(await layer(OTHER, "timeline"), before);
    await app.assistant("studio.edit.redo", { tab });
    assert.deepEqual(await layer(OTHER, "timeline"), after);
    await app.assistant("studio.edit.undo", { tab });
    assert.deepEqual(await layer(OTHER, "timeline"), before);
  });
  await app.test("Undo in a new video has nothing to undo and changes nothing", { job: ["edit-undo", "edit-redo"], way: "failure" }, async () => {
    await app.assistant("studio.project.create", { title: `Live ${token} empty` });
    const before = [await layer(EMPTY, "document"), await layer(EMPTY, "timeline")];
    await assert.rejects(app.assistant("studio.edit.undo", { tab: await tabOf(EMPTY) }));
    assert.deepEqual([await layer(EMPTY, "document"), await layer(EMPTY, "timeline")], before);
  });

  // ── export ──
  const goodFilm = async (id) => {
    const [name] = await rendered(id);
    assert.ok(name, "there is a video file");
    const file = path.join(folderOf(id), "renders", name), facts = await probe(file);
    const picture = facts.streams.find((stream) => stream.codec_type === "video");
    assert.deepEqual([picture?.width, picture?.height], [1920, 1080]);
    assert.ok(facts.streams.some((stream) => stream.codec_type === "audio"), "it has sound");
    assert.ok(Math.abs(Number(facts.format.duration) - 119 / 30) < 0.15, `it is as long as the video: ${facts.format.duration} s`);
    assert.ok(await loudest(file) > -50, "the second part can be heard");
    return file;
  };
  await app.test("Render in Export makes a film that has the picture, the sound and the length", { job: "export-video", way: "person" }, async () => {
    await app.assistant("studio.project.select", { project: VIDEO });
    await mode("export");
    await app.person([{ action: "wait", selector: `${TAB} [data-mode-panel="export"] [data-render]`, state: "enabled" }, { action: "click", selector: `${TAB} [data-mode-panel="export"] [data-render]` }]);
    const job = await app.until(async () => (await studio("renderJobs", { project: VIDEO })).find((item) => !item.type), "No render started");
    const end = await jobEnd(job.id);
    assert.equal(end.status, "done", end.error?.message);
    await goodFilm(VIDEO);
    await app.person([{ action: "wait", selector: `${TAB} [data-renders] .studio-render`, state: "visible" }]);
  });
  await app.test("The Assistant's export is the same", { job: "export-video", way: "assistant" }, async () => {
    const { job } = await app.assistant("studio.render.start", { tab: await tabOf(OTHER) });
    const end = await jobEnd(job);
    assert.equal(end.status, "done", end.error?.message);
    await goodFilm(OTHER);
  });
  await app.test("An empty video can't be exported and leaves no file", { job: "export-video", way: "failure" }, async () => {
    await app.assistant("studio.project.select", { project: EMPTY });
    const [, button] = await app.person([{ action: "wait", selector: `${EDIT} [data-render-why]`, state: "visible" }, { action: "inspect", selector: `${EDIT} [data-render]` }]);
    assert.equal(button.disabled, true, "Render is grey");
    const started = await app.assistant("studio.render.start", { tab: await tabOf(EMPTY) }).catch(() => null);
    if (started) assert.notEqual((await jobEnd(started.job)).status, "done");
    assert.deepEqual(await rendered(EMPTY), []);
  });

  // ── the Trash ──
  const askTrash = async (title) => {
    await goHome();
    await app.person([{ action: "click", selector: ".studio-card-more", words: { inside: ".studio-card-holder", text: title } }]);
    await app.overlay([
      { action: "wait", selector: ".os-context-menu .bi-trash", state: "visible" },
      { action: "click", selector: ".os-context-menu .bi-trash" },
      { action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" },
    ]);
  };
  await app.test("Cancel keeps the video, and a video that isn't there is refused", { job: "delete-video", way: "failure" }, async () => {
    await askTrash(`Live ${token} empty`);
    await app.overlay([{ action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    const before = (await readdir(library)).sort();
    assert.ok(before.includes(`${EMPTY}.amstudio`));
    await assert.rejects(app.assistant("studio.project.delete", { project: `live-${token}-never-made`, revision: "0" }));
    assert.deepEqual((await readdir(library)).sort(), before);
  });
  await app.test("Move to Trash on Home moves the whole video there", { job: "delete-video", way: "person" }, async () => {
    const made = await layer(EMPTY, "document");
    await askTrash(`Live ${token} empty`);
    await app.overlay([{ action: "click", selector: ".oud-actions .oud-danger" }]);
    await app.until(async () => !(await exists(folderOf(EMPTY))), "The video is still in the library");
    const there = await app.until(() => inTrash(EMPTY), "The video is not in the Trash");
    assert.deepEqual(JSON.parse(await readFile(path.join(there, "document.json"), "utf8")), made);
  });
  await app.test("Deleted by the Assistant it is in the Trash too, film included", { job: "delete-video", way: "assistant" }, async () => {
    const films = await rendered(OTHER);
    const { revision } = (await app.rpc("StudioRpc.projectState", { project: OTHER })).data;
    await app.assistant("studio.project.delete", { project: OTHER, revision });
    assert.equal(await exists(folderOf(OTHER)), false);
    const there = await inTrash(OTHER);
    assert.ok(there, "it is in the Trash");
    assert.deepEqual((await readdir(path.join(there, "renders"))).filter((name) => name.endsWith(".mp4")).sort(), films);
  });

  await app.test("After closing and opening again all of it is still so", { job: ["create-video", "add-media", "edit-title", "split-and-trim", "clip-sound", "edit-undo", "edit-redo", "export-video", "delete-video"], way: "reopen" }, async () => {
    const before = [await layer(VIDEO, "document"), await layer(VIDEO, "assets"), await layer(VIDEO, "timeline"), await rendered(VIDEO)];
    await app.close();
    await app.openFromLauncher();
    await goHome();
    const [shown] = await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".studio-card-holder strong")].map((item) => item.textContent);' }]);
    assert.ok(shown.includes(TITLE), "the video is on Home");
    assert.ok(!shown.includes(OTHER_TITLE) && !shown.includes(`Live ${token} empty`), "the deleted ones are not");
    await app.person([{ action: "click", selector: ".studio-card-btn", words: { inside: ".studio-card-holder", text: TITLE } }]);
    await front(TITLE);
    assert.deepEqual([await layer(VIDEO, "document"), await layer(VIDEO, "assets"), await layer(VIDEO, "timeline"), await rendered(VIDEO)], before);
    await mode("edit");
    await openTimeline();
    await press((await titles(VIDEO))[0].id);
    const [value] = await app.person([{ action: "eval", code: `return document.querySelector(${JSON.stringify(`${EDIT} [data-field="text"]`)})?.value ?? null;`, retries: 20 }]);
    assert.equal(value, "Our holiday in May");
    await goodFilm(VIDEO);
    assert.ok(await inTrash(EMPTY) && await inTrash(OTHER), "the deleted ones are still in the Trash");
  });
} finally {
  await app.finish();
}

/** Studio's commands take a video's id as its tab; the tab is opened first when it isn't there. */
async function tabOf(id) { await app.assistant("studio.project.select", { project: id }); return id; }
/** Edit with its preview and timeline open, as the button there opens them. */
async function openTimeline() {
  await app.assistant("studio.project.select", { project: VIDEO });
  await mode("edit");
  const [open] = await app.person([{ action: "count", selector: `${EDIT} [data-tl-scroll]` }]);
  if (!open) await app.person([{ action: "wait", selector: `${EDIT} [data-start-open]`, state: "visible" }, { action: "click", selector: `${EDIT} [data-start-open]` }]);
  await app.person([{ action: "wait", selector: `${EDIT} [data-tl-scroll] .tl-clip`, state: "visible", timeout: 30_000 }]);
}
/** A press on a clip, once the timeline has drawn it. */
async function press(clip) {
  const selector = `${EDIT} .tl-clip[data-clip=${JSON.stringify(clip)}]`; // the preview's layers carry the id too
  await app.person([
    { action: "wait", selector, state: "visible", timeout: 20_000 },
    { action: "click", selector },
    { action: "wait", selector: `${selector}.tl-selected`, state: "visible" },
  ]);
}
