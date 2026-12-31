// Draw, the everyday jobs as a person does them: draw a shape, move it, change its line, delete it, take a change back,
// save, export and open again. Each job is also done the Assistant's way, has one failure case, and is checked in the
// file on the disk, not in the window. Everything happens in one folder of its own.
// Run: just test-apps-live --instance <n> --app org.appmage.Draw
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Draw", name: "Draw" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-draw-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));

const at = (name) => path.join(folder, name), plan = at("plan.excalidraw");
/** The shapes in the file, without their ids. */
const inFile = async (file = plan) => JSON.parse(await readFile(file, "utf8")).elements;
const CANVAS = ".odr-canvas";
const press = (key, more = {}) => ({ action: "key", selector: ".odr-canvas-area", key, ...more });
const tabs = async () => (await app.assistant("app.state.read", { id: "draw.tabs" })).value;
const shapes = async () => (await app.assistant("app.state.read", { id: "draw.elements" })).value.elements;
const front = async () => { const { tabs: all, activeTabId } = await tabs(); return all.find((tab) => tab.id === activeTabId); };
const saved = () => app.until(async () => { const tab = await front(); return tab?.path === plan && !tab.dirty; }, "The drawing is still unsaved", 15_000);
/** The pointer from one point of the drawing to another. */
const drag = (from, to) => app.person([{ action: "drag", selector: CANVAS, from, to }, { action: "sleep", ms: 200 }]);   // to the same point: a click there
const near = (real, wanted) => assert.ok(real.length === wanted.length && real.every((value, i) => Math.abs(value - wanted[i]) <= 1), `${real} instead of ${wanted}`);
const green = { type: "rect", x: 200, y: 40, w: 60, h: 40, color: "#00ff00", fill: "#00ff00" };

try {
  await app.test("A new drawing by the Assistant gets a shape and a name", { job: ["document-new", "add-element", "document-save-as"], way: "assistant" }, async () => {
    await app.openFromLauncher();
    await app.assistant("draw.document.new");
    await app.assistant("draw.element.add", { element: green });
    await app.assistant("draw.document.save-as", { filePath: plan });
    const [shape, ...others] = await inFile();
    assert.deepEqual([others.length, shape.type, shape.x, shape.w], [0, "rect", 200, 60]);
  });
  await app.test("A name that is taken, or a shape without a size, is refused", { job: ["document-save-as", "add-element"], way: "failure" }, async () => {
    await writeFile(at("taken.excalidraw"), "keep me"); await chown(at("taken.excalidraw"), owner.uid, owner.gid);
    await assert.rejects(app.assistant("draw.document.save-as", { filePath: at("taken.excalidraw") }));
    assert.equal(await readFile(at("taken.excalidraw"), "utf8"), "keep me");
    await assert.rejects(app.assistant("draw.element.add", { element: { type: "rect", x: 10, y: 10 } }));
    assert.equal((await shapes()).length, 1);
  });

  await app.test("Draw a rectangle with the pointer and save with Ctrl+S", { job: ["add-element", "document-save"], way: "person" }, async () => {
    await app.person([press("r")]);
    await drag([40, 50], [140, 120]);
    await app.person([press("s", { ctrl: true })]);
    await saved();
    const file = await inFile();
    assert.equal(file.length, 2);
    near([file[1].x, file[1].y, file[1].w, file[1].h], [40, 50, 100, 70]);
  });
  await app.test("A click without a drag draws nothing", { job: "add-element", way: "person" }, async () => {
    await drag([300, 200], [300, 200]);
    assert.equal((await shapes()).length, 2);
    assert.equal((await front()).dirty, false);
  });

  await app.test("Pull the shape to another place", { job: "move-element", way: "person" }, async () => {
    await app.person([press("v")]);
    await drag([230, 60], [260, 100]);   // inside the green one
    await app.person([press("s", { ctrl: true })]);
    await saved();
    const [shape] = await inFile();
    near([shape.x, shape.y, shape.w], [230, 80, 60]);
  });
  await app.test("Move by the Assistant", { job: ["move-element", "document-save"], way: "assistant" }, async () => {
    const [shape] = await shapes();
    await app.assistant("draw.element.move", { elementId: shape.id, deltaX: -30, deltaY: -40 });
    await app.assistant("document.save", { filePath: plan });
    near([(await inFile())[0].x, (await inFile())[0].y], [200, 40]);
  });
  await app.test("Saving to another file than its own, and moving a shape that isn't there, are refused", { job: ["move-element", "document-save"], way: "failure" }, async () => {
    const before = await readFile(plan, "utf8");
    await assert.rejects(app.assistant("draw.element.move", { elementId: "no-such-shape", deltaX: 5, deltaY: 5 }));
    await assert.rejects(app.assistant("document.save", { filePath: at("taken.excalidraw") }));
    assert.deepEqual([await readFile(plan, "utf8"), await readFile(at("taken.excalidraw"), "utf8")], [before, "keep me"]);
  });

  await app.test("The line of the selected shape becomes dashed", { job: "set-style", way: "person" }, async () => {
    await drag([230, 60], [230, 60]);   // a click selects it
    await app.person([{ action: "select", selector: ".odr-select", value: "dashed" }, press("s", { ctrl: true })]);
    await saved();
    assert.deepEqual((await inFile()).map((shape) => shape.strokeStyle || "solid"), ["dashed", "solid"]);
  });
  await app.test("The Assistant changes the colour of one shape", { job: "set-style", way: "assistant" }, async () => {
    const shape = (await shapes())[1];
    await app.assistant("draw.style.set", { elementId: shape.id, strokeColor: "#0000ff" });
    await app.assistant("document.save", { filePath: plan });
    assert.deepEqual((await inFile()).map(({ color }) => color), ["#00ff00", "#0000ff"]);
  });
  await app.test("A colour that is none is refused", { job: "set-style", way: "failure" }, async () => {
    await assert.rejects(app.assistant("draw.style.set", { elementId: (await shapes())[1].id, strokeColor: "bluish" }));
    assert.equal((await front()).dirty, false);
  });

  await app.test("Delete the shape, then Ctrl+Z brings it back", { job: ["delete-element", "undo"], way: "person" }, async () => {
    await drag([230, 60], [230, 60]);
    await app.person([press("Delete"), press("s", { ctrl: true })]);
    await saved();
    assert.equal((await inFile()).length, 1);
    await app.person([press("z", { ctrl: true }), press("s", { ctrl: true })]);
    await saved();
    assert.deepEqual((await inFile()).map(({ color }) => color), ["#00ff00", "#0000ff"]);
  });
  await app.test("Delete and undo by the Assistant", { job: ["delete-element", "undo"], way: "assistant" }, async () => {
    const { id } = (await shapes())[1];
    await app.assistant("draw.element.delete", { elementId: id });
    assert.equal((await shapes()).length, 1);
    await app.assistant("draw.undo");
    assert.equal((await shapes())[1].id, id);
  });
  await app.test("A shape that isn't there can't be deleted", { job: ["delete-element", "undo"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("draw.element.delete", { elementId: "no-such-shape" }));
    assert.equal((await shapes()).length, 2);
    await app.assistant("document.save", { filePath: plan });
  });

  await app.test("The exported picture shows the drawing", { job: "export-png", way: "assistant" }, async () => {
    await app.assistant("draw.export.png", { filePath: at("plan.png") });
    const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", at("plan.png"), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
    let count = 0;
    for (let i = 0; i < stdout.length; i += 3) if (stdout[i] < 60 && stdout[i + 1] > 200 && stdout[i + 2] < 60) count += 1;
    assert.ok(count > 1000, `${count} green pixels`);
  });
  await app.test("A person exports a picture", { job: "export-png", way: "person" }, async () => {
    await app.person([{ action: "click", selector: ".odr-tool-btn:has(.bi-download)" }]);
    await app.saveFile(at("mine.png"));
    await app.until(async () => (await stat(at("mine.png")).catch(() => null))?.size > 100, "There is no picture", 15_000);
    assert.equal((await readFile(at("mine.png"))).subarray(1, 4).toString(), "PNG");
  });
  await app.test("An export to a place that is a file, not a folder, says so", { job: "export-png", way: "failure" }, async () => {
    await assert.rejects(app.assistant("draw.export.png", { filePath: path.join(plan, "plan.png") }));
  });

  const mine = at("mine.excalidraw");
  await app.test("A person makes a new drawing, gives it a name, and opens another from the file dialog", { job: ["document-new", "document-save-as", "document-open"], way: "person" }, async () => {
    await app.person([press("n", { ctrl: true })]);
    await app.until(async () => (await front())?.path == null, "No new drawing came", 10_000);
    await app.person([press("r")]);
    await drag([60, 60], [160, 130]);
    await app.person([press("s", { ctrl: true })]);
    await app.saveFile(mine);
    await app.until(async () => (await front())?.path === mine && !(await front()).dirty, "The drawing has no name", 15_000);
    assert.deepEqual((await inFile(mine)).map(({ type }) => type), ["rect"]);
    await app.assistant("draw.tab.close", { tabId: (await front()).id });
    await app.person([press("o", { ctrl: true })]);
    await app.chooseFile(mine);
    await app.until(async () => (await front())?.path === mine, "The drawing did not open", 15_000);
    assert.equal((await shapes()).length, 1);
    await app.assistant("draw.tab.close", { tabId: (await front()).id });
    await app.until(async () => (await front())?.path === plan, "The first drawing isn't in front again", 10_000);
  });
  await app.test("Without a place, no new drawing is made in one's stead", { job: "document-new", way: "failure" }, async () => {
    const { tabs: before } = await tabs();
    await assert.rejects(app.assistant("draw.document.new", { filePath: path.join(plan, "inside-a-file.excalidraw") }));
    assert.deepEqual((await tabs()).tabs.map((tab) => tab.id), before.map((tab) => tab.id));
  });

  await app.test("What was saved is there after closing and opening Draw", { job: ["add-element", "move-element", "set-style", "delete-element", "undo", "document-save", "document-save-as", "document-open", "export-png"], way: "reopen" }, async () => {
    const before = await inFile();
    await app.close();
    await app.openFromLauncher();
    await app.assistant("draw.document.open", { path: plan });
    assert.deepEqual((await shapes()).map(({ type, color }) => [type, color]), [["rect", "#00ff00"], ["rect", "#0000ff"]]);
    assert.equal((await front()).dirty, false);
    assert.deepEqual(await inFile(), before);
    assert.ok((await stat(at("mine.png"))).size > 100);
  });
  await app.test("A new drawing after closing and opening is empty", { job: "document-new", way: "reopen" }, async () => {
    await app.assistant("draw.document.new");
    assert.equal((await shapes()).length, 0);
    await app.assistant("draw.tab.close", { tabId: (await front()).id });
    await app.until(async () => (await front())?.path === plan, "The drawing isn't in front again", 10_000);
  });
  await app.test("A file that is no drawing is refused and stays as it is", { job: "document-open", way: "failure" }, async () => {
    await assert.rejects(app.assistant("draw.document.open", { path: at("taken.excalidraw") }));
    assert.equal((await front()).path, plan);
    assert.equal(await readFile(at("taken.excalidraw"), "utf8"), "keep me");
  });
} finally {
  await app.finish();
}
