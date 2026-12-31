// Photos, the everyday jobs as a person does them: turn a picture and save it, look through a folder, cut a part
// out, paint on it, take a change back, delete it. Each job is also done the Assistant's way, has one failure case,
// and is checked in the file on the disk, not in the window. Everything happens in one folder of its own.
// Not tried here: the file dialog and the question before an original is replaced; both take a real person only.
// Run: just test-apps-live --instance <n> --app org.appmage.Photos
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Photos", name: "Photos" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-photos-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const trash = path.join(home, ".local/share/Trash");
/** Where a file of ours lies in the Trash, or null. */
const inTrash = async (file) => {
  for (const name of await readdir(path.join(trash, "info")).catch(() => [])) {
    const from = decodeURIComponent((await readFile(path.join(trash, "info", name), "utf8")).match(/^Path=(.*)$/mu)?.[1] || "");
    if (from === file) return { info: path.join(trash, "info", name), file: path.join(trash, "files", name.replace(/\.trashinfo$/u, "")) };
  }
  return null;
};
app.cleanup(async () => {
  for (const name of ["one.png", "two.png", "three.png", "four.png"]) for (let it = await inTrash(at(name)); it; it = await inTrash(at(name))) { await rm(it.file, { force: true }); await rm(it.info, { force: true }); }
});

const at = (name) => path.join(folder, name);
const exists = (file) => lstat(file).then(() => true, () => false);
/** A picture 60 wide and 40 high: its left half red, its right half blue. */
const picture = async (name) => {
  await exec("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=red:s=30x40", "-f", "lavfi", "-i", "color=blue:s=30x40", "-filter_complex", "hstack", "-frames:v", "1", at(name)]);
  await chown(at(name), owner.uid, owner.gid);
  return at(name);
};
/** The picture in a file, read by another program. */
const read = async (file) => {
  const size = (await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file])).stdout.trim().split(",").map(Number);
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
  const [width, height] = size;
  return { width, height, is: (x, y) => { const [r, g, b] = stdout.subarray((y * width + x) * 3, (y * width + x) * 3 + 3); return r > 200 && g < 60 && b < 60 ? "red" : b > 200 && r < 60 && g < 60 ? "blue" : g > 200 && r < 60 && b < 60 ? "green" : `${r},${g},${b}`; } };
};
const STAGE = ".photos-stage";
const press = (key, more = {}) => ({ action: "key", selector: STAGE, key, ...more });
const click = (title) => ({ action: "click", selector: `button[title="${title}"]` });
const state = async (id = "photos.state") => (await app.assistant("app.state.read", { id })).value;
const shows = (file) => app.until(async () => { const now = await state(); return now.filePath === file && now.hasImage && now; }, `${path.basename(file)} is not shown`, 15_000);
const saved = (file) => app.until(async () => { const now = await state(); return now.filePath === file && !now.isDirty; }, "The picture is still unsaved", 15_000);
/** A drag over the picture, from one of its pixels to another, as the pointer does it. */
const drag = async (from, to) => {
  const { width, height } = (await state()).shown;
  const [box] = await app.person([{ action: "eval", code: `const { width, height } = document.querySelector("${STAGE} canvas").getBoundingClientRect(); return { width, height };` }]);
  const scale = Math.min(box.width / width, box.height / height), place = ([x, y]) => [(box.width - width * scale) / 2 + x * scale, (box.height - height * scale) / 2 + y * scale];
  await app.person([{ action: "drag", selector: `${STAGE} canvas`, from: place(from), to: place(to) }]);
};

try {
  const one = await picture("one.png"), two = await picture("two.png"), three = await picture("three.png");

  await app.test("Turn and save by the Assistant; the original only when told so", { job: ["transform", "save"], way: "assistant" }, async () => {
    await app.openFromLauncher();
    await app.assistant("photos.open", { filePath: one });
    await app.assistant("photos.transform", { kind: "rotation", amount: 90 });
    await assert.rejects(app.assistant("photos.save", {}));
    assert.equal((await read(one)).width, 60, "the original is as it was");
    await app.assistant("photos.save", { replace: true, document: (await state()).document });
    const now = await read(one);
    assert.deepEqual([now.width, now.height, now.is(20, 5), now.is(20, 55)], [40, 60, "red", "blue"]);
  });
  await app.test("Turn it back with the toolbar and save with Ctrl+S", { job: ["transform", "save"], way: "person" }, async () => {
    await app.person([click("Rotate left"), press("s", { ctrl: true })]);
    await saved(one);
    const now = await read(one);
    assert.deepEqual([now.width, now.height, now.is(5, 20), now.is(55, 20)], [60, 40, "red", "blue"]);
  });
  await app.test("Saving over another file is refused and changes neither", { job: ["transform", "save"], way: "failure" }, async () => {
    const before = await readFile(two);
    await assert.rejects(app.assistant("photos.save", { filePath: two }));
    await assert.rejects(app.assistant("photos.transform", { kind: "rotation" }));
    assert.deepEqual(await readFile(two), before);
    assert.equal((await state()).filePath, one);
  });

  await app.test("The arrow keys show the next picture of the folder and go around", { job: "picture-step", way: "person" }, async () => {
    // By name: one, three, two.
    await app.person([press("ArrowRight")]); await shows(three);
    await app.person([press("ArrowRight")]); await shows(two);
    await app.person([press("ArrowRight")]); await shows(one);
  });
  await app.test("Next picture by the Assistant is the same one", { job: "picture-step", way: "assistant" }, async () => {
    assert.equal((await app.assistant("photos.picture.step", { direction: "next" })).filePath, three);
    assert.equal((await app.assistant("photos.picture.step", { direction: "previous" })).filePath, one);
  });
  await app.test("A file that is no picture is named and stays as it is", { job: "picture-step", way: "failure" }, async () => {
    await writeFile(at("p.png"), "no picture"); await chown(at("p.png"), owner.uid, owner.gid);
    assert.equal((await app.assistant("photos.open", { filePath: at("p.png") })).shown, false);
    const [text] = await app.person([{ action: "text", selector: ".photos-empty strong" }]);
    assert.match(text, /p\.png/u);
    assert.equal(await readFile(at("p.png"), "utf8"), "no picture");
    await rm(at("p.png"));
    await app.assistant("photos.open", { filePath: two });
  });

  await app.test("Drag over a part, Apply crop, and only that part is in the file", { job: "crop-apply", way: "person" }, async () => {
    await app.person([{ action: "click", selector: 'button[data-workspace="edit"]' }, { action: "sleep", ms: 300 }, { action: "click", selector: ".photos-action", words: "Select crop" }, { action: "sleep", ms: 300 }]);
    await drag([30, 0], [60, 40]);
    await app.person([press("Enter"), { action: "sleep", ms: 300 }]);
    await app.assistant("photos.save", { replace: true, document: (await state()).document });
    const now = await read(two);
    assert.ok(Math.abs(now.width - 30) <= 1 && Math.abs(now.height - 40) <= 1, `${now.width}x${now.height}`);
    assert.equal(now.is(15, 20), "blue");
  });
  await app.test("Crop by the Assistant keeps the area it was given", { job: "crop-apply", way: "assistant" }, async () => {
    await app.assistant("photos.open", { filePath: three });
    await app.assistant("photos.crop.select", { x: 10, y: 5, width: 40, height: 30 });
    await app.assistant("photos.crop.apply");
    await app.assistant("photos.save", { filePath: at("four.png") });
    const now = await read(at("four.png"));
    assert.deepEqual([now.width, now.height, now.is(5, 5), now.is(35, 5)], [40, 30, "red", "blue"]);
    assert.equal((await read(three)).width, 60, "the original is as it was");
  });
  await app.test("An area outside the picture is refused", { job: "crop-apply", way: "failure" }, async () => {
    await assert.rejects(app.assistant("photos.crop.select", { x: 30, y: 0, width: 40, height: 10 }));
    await assert.rejects(app.assistant("photos.crop.apply"));
    assert.deepEqual((await state()).shown, { width: 40, height: 30 });
  });

  await app.test("Paint a line with the pointer and save it", { job: "paint-add", way: "person" }, async () => {
    await app.assistant("photos.brush.set", { primaryColor: "#00ff00", strokeWidth: 6 });
    await app.person([{ action: "click", selector: 'button[data-workspace="paint"]' }, { action: "click", selector: 'button[data-tool="line"]' }, { action: "sleep", ms: 300 }]);
    await drag([5, 15], [35, 15]);
    await app.person([press("s", { ctrl: true })]);
    await saved(at("four.png"));
    const now = await read(at("four.png"));
    assert.deepEqual([now.is(20, 15), now.is(5, 28), now.is(35, 28)], ["green", "red", "blue"]);
  });
  await app.test("Ctrl+Z takes the line away again", { job: "undo", way: "person" }, async () => {
    await app.person([press("z", { ctrl: true }), press("s", { ctrl: true })]);
    await saved(at("four.png"));
    assert.equal((await read(at("four.png"))).is(10, 15), "red");
  });
  await app.test("The Assistant paints a box and takes it back", { job: ["paint-add", "undo"], way: "assistant" }, async () => {
    await app.assistant("photos.paint.add", { kind: "rectangle", points: [{ x: 5, y: 5 }, { x: 35, y: 25 }], color: "#00ff00", strokeWidth: 4 });
    await app.assistant("photos.save");
    assert.deepEqual([(await read(at("four.png"))).is(5, 15), (await read(at("four.png"))).is(12, 15)], ["green", "red"]);
    await app.assistant("photos.undo");
    await app.assistant("photos.save");
    assert.equal((await read(at("four.png"))).is(5, 15), "red");
  });
  await app.test("Painting beside the picture and undoing nothing are refused", { job: ["paint-add", "undo"], way: "failure" }, async () => {
    const before = await readFile(at("four.png"));
    await assert.rejects(app.assistant("photos.paint.add", { kind: "brush", points: [{ x: 400, y: 1 }] }));
    await app.assistant("photos.open", { filePath: one });
    // A freshly read picture has no steps; "one" was saved and read again.
    await app.assistant("photos.tab.close", { tabId: (await state("photos.tabs")).activeTabId });
    await app.assistant("photos.open", { filePath: one });
    await assert.rejects(app.assistant("photos.undo"));
    assert.deepEqual(await readFile(at("four.png")), before);
  });

  await app.test("What was saved is there after closing and opening Photos", { job: ["transform", "save", "crop-apply", "paint-add", "undo", "picture-step"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await app.assistant("photos.open", { filePath: at("four.png") });
    assert.deepEqual((await shows(at("four.png"))).shown, { width: 40, height: 30 });
    await app.person([press("ArrowRight")]);
    assert.deepEqual((await shows(one)).shown, { width: 60, height: 40 });
  });

  await app.test("Delete moves the picture to the Trash and shows the next one", { job: "trash", way: "person" }, async () => {
    await app.person([press("Delete")]);
    await app.until(async () => !(await exists(one)), "The file is still in its folder");
    assert.equal((await read((await inTrash(one)).file)).width, 60);
    await shows(three);
  });
  await app.test("Another picture than the open one is not deleted", { job: "trash", way: "failure" }, async () => {
    await assert.rejects(app.assistant("photos.trash", { filePath: two }));
    assert.ok(await exists(two) && await exists(three));
  });
  await app.test("Move to Trash by the Assistant is the same", { job: "trash", way: "assistant" }, async () => {
    await app.assistant("photos.trash", { filePath: three });
    assert.equal(await exists(three), false);
    assert.ok(await inTrash(three));
  });
  await app.test("A deleted picture is not shown again after a restart", { job: "trash", way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await app.assistant("photos.folder.show", { folderPath: folder });
    assert.deepEqual((await state("photos.folder")).names, ["four.png", "two.png"]);
    await app.assistant("photos.folder.close");
  });
} finally {
  await app.finish();
}
