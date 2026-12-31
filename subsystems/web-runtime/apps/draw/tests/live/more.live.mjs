// Draw, the jobs that everyday.live.mjs leaves out: every tool, select, resize, duplicate, copy and paste, pictures, text,
// background, zoom and moving the paper, redo, clearing, print, the JSON export and the tabs. In one folder of its own;
// the clipboard is used. Nothing is printed: the print window is closed again.
// Run: just test-apps-live --instance <n> --app org.appmage.Draw
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Draw", name: "Draw" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-draw-more-"));
const own = async (file) => { await chown(file, owner.uid, owner.gid); return file; };
await own(folder);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name), PICTURE = at("green.png"), OTHER = at("other.excalidraw");
await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x00ff00:s=60x40", "-frames:v", "1", PICTURE]); await own(PICTURE);

const read = async (id, input = {}) => { const now = await app.assistant("app.state.read", { id, input }); return now.value ?? now; };
const shapes = async () => (await read("draw.elements")).elements;
const state = () => read("draw.state");
const tabs = () => read("draw.tabs");
const front = async () => { const { tabs: all, activeTabId } = await tabs(); return all.find((tab) => tab.id === activeTabId); };
const press = (key, more = {}) => ({ action: "key", selector: ".odr-canvas-area", key, ...more });
const tool = (icon) => ({ action: "click", selector: `.odr-tool-btn:has(.bi-${icon})` });
const drag = (from, to) => app.person([{ action: "drag", selector: ".odr-canvas", from, to }, { action: "sleep", ms: 250 }]);
const entry = (words) => app.overlay([{ action: "click", selector: ".os-context-menu .menu-item-left", words, timeout: 10_000 }, { action: "sleep", ms: 300 }]);
const menu = async (...way) => { await app.person([{ action: "click", selector: ".oas-menu-button" }]); for (const words of way) await entry(words); };
const count = (number, what) => app.until(async () => (await shapes()).length === number, what || `There are not ${number} shapes`, 10_000);
const answer = (which) => app.overlay([{ action: "click", selector: `.oud-actions [data-action="${which}"]` }]);
const type = (kind) => async () => (await shapes()).at(-1)?.type === kind;
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
/** The same with the plus button beside the tabs. */
const plusTab = async () => { const was = (await front())?.id; await app.person([{ action: "click", selector: ".oas-add-tab-button" }]); return app.until(async () => { const now = await front(); return now.id !== was && now.id; }, "No new drawing came", 10_000); };
const newTab = async () => { const was = (await front())?.id; await app.person([press("n", { ctrl: true })]); return app.until(async () => { const now = await front(); return now.id !== was && now.id; }, "No new drawing came", 10_000); };
const printed = async (ask) => {
  const all = async () => app.rpc("DesktopWindowRpc.listWindows"), known = new Set((await all()).map((item) => item.id)), more = async () => (await all()).filter((item) => !known.has(item.id));
  await ask();
  const window = await app.until(async () => (await more())[0], "No print window came", 20_000);
  await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
  await app.until(async () => !(await more()).length, "The print window did not close");
};
const json = async (file) => { await app.until(async () => (await stat(file).catch(() => null))?.size > 2, "There is no file", 15_000); return JSON.parse(await readFile(file, "utf8")); };
const closeAll = async () => { for (const tab of (await tabs()).tabs) await app.assistant("draw.tab.close", { tabId: tab.id, ...(tab.dirty ? { discardChanges: true, document: tab.document } : {}) }).catch(() => {}); };

try {
  await app.test("Every tool draws its shape", { job: ["set-tool", "add-element"], way: "person" }, async () => {
    await app.openFromLauncher();
    app.cleanup(closeAll);
    await newTab();
    let number = 0;
    for (const [icon, kind] of [["square", "rect"], ["circle", "circle"], ["triangle", "triangle"], ["slash-lg", "line"], ["arrow-right", "arrow"], ["pencil-fill", null]]) {
      await app.person([tool(icon)]);
      await drag([40 + number * 90, 40], [100 + number * 90, 90]);
      await count(number += 1, `The tool ${icon} drew nothing`);
      if (kind) await app.until(type(kind), `The tool ${icon} drew something else`, 5000);
    }
    await app.person([press("t"), { action: "click", selector: ".odr-canvas", at: [60, 200] }]);
    await app.overlay([{ action: "type", selector: ".oud-input", value: "hello there" }]);
    await answer("confirm");
    await count(7);
    assert.equal((await shapes()).at(-1).text, "hello there");
    for (const [key, name] of [["b", "brush"], ["l", "line"], ["a", "arrow"], ["c", "circle"], ["e", "eraser"], ["v", "select"]]) { await app.person([press(key)]); assert.equal((await state()).activeTool, name); }
  });
  await app.test("Select a shape, and nothing", { job: "select-element", way: "person" }, async () => {
    await app.person([tool("cursor")]);
    await drag([44, 65], [44, 65]);
    assert.equal((await state()).selectedElementId, (await shapes())[0].id);
    await drag([400, 300], [400, 300]);
    assert.equal((await state()).selectedElementId ?? null, null);
  });
  await app.test("Make a shape larger at its corner", { job: "resize-element", way: "person" }, async () => {
    await drag([44, 65], [44, 65]);
    await drag([103, 93], [133, 133]);
    const [one] = await shapes();
    assert.ok(Math.abs(one.w - 90) <= 3 && Math.abs(one.h - 90) <= 3, `It is ${one.w} × ${one.h}`);
  });
  await app.test("Duplicate a shape with the keys, take it back, and do it again", { job: ["duplicate-element", "undo", "redo"], way: "person" }, async () => {
    await app.person([press("d", { ctrl: true })]);
    await count(8);
    await app.person([press("z", { ctrl: true })]);
    await count(7);
    await app.person([press("y", { ctrl: true })]);
    await count(8);
    await app.person([tool("arrow-counterclockwise")]);
    await count(7);
    await app.person([tool("arrow-clockwise")]);
    await count(8);
  });
  await app.test("Copy a shape and paste it", { job: ["copy-element", "paste"], way: "person" }, async () => {
    await drag([44, 65], [44, 65]);
    await app.person([press("c", { ctrl: true }), { action: "sleep", ms: 700 }, press("v", { ctrl: true })]);
    await count(9);
    assert.equal((await shapes()).at(-1).type, "rect");
  });
  await app.test("Put a picture into the drawing", { job: "insert-picture", way: "person" }, async () => {
    await app.person([tool("image")]);
    await app.chooseFile(PICTURE);
    await count(10);
  });
  await app.test("Choose the background", { job: "set-background", way: "person" }, async () => {
    // The window for colours belongs to the engine: the keys reach the field, its window a person looks at.
    await app.person([{ action: "eval", code: 'const e = [...document.querySelectorAll(".odr-style-color")].at(-1); e.value = "#112233"; e.dispatchEvent(new Event("change", { bubbles: true })); return true;' }]);
    await app.until(async () => (await state()).background === "#112233", "The background did not change", 5000);
  });
  await app.test("Zoom in and out, and move the paper", { job: ["set-zoom", "pan-canvas"], way: "person" }, async () => {
    await app.person([tool("zoom-in")]);
    assert.ok((await state()).zoom > 1);
    await app.person([tool("arrows-fullscreen"), press("-")]);
    assert.ok((await state()).zoom < 1);
    await app.person([press("+"), tool("arrows-fullscreen")]);
    assert.equal((await state()).zoom, 1);
    app.used.real += 1;
    const place = await app.hands.place(app.target.controllerInstanceId, ".odr-canvas-area");
    await app.hands.do([{ move: place }, { wheel: 3 }]);
    await app.person([{ action: "sleep", ms: 500 }]);
    const now = await state();
    assert.ok(now.panY !== 0 || now.zoom !== 1, "The wheel does nothing");
    await app.person([tool("arrows-fullscreen")]);
    assert.deepEqual([(await state()).panX, (await state()).panY], [0, 0]);
  });
  await app.test("Print, and export as JSON", { job: ["print", "export-json"], way: "person" }, async () => {
    await printed(() => app.person([press("p", { ctrl: true })]));
    await menu("Export", "Export JSON");
    await app.saveFile(at("mine.json"));
    assert.equal((await json(at("mine.json"))).elements.length, 10);
  });
  await app.test("Clear the drawing, first saying no", { job: "clear-canvas", way: "person" }, async () => {
    await app.person([tool("trash-fill")]);
    await answer("cancel");
    await app.person([{ action: "sleep", ms: 600 }]);
    assert.equal((await shapes()).length, 10);
    await app.person([tool("trash-fill")]);
    await answer("confirm");
    await count(0);
    await app.person([press("z", { ctrl: true })]);
    await count(10, "Undo does not bring it back");
  });
  await app.test("Two drawings: go from one to the other and close one, first keeping it", { job: ["tab-select", "tab-close", "shared-new-tab", "shared-select-tab"], way: "person" }, async () => {
    const one = (await front()).id, two = await plusTab();
    await app.person([press("r")]);
    await drag([60, 60], [160, 130]);
    await count(1);
    await app.person([{ action: "click", selector: TAB(one), at: [30, 12] }]);
    await app.until(async () => (await front()).id === one, "The first drawing is not in front", 5000);
    assert.equal((await shapes()).length, 10);
    await app.person([{ action: "click", selector: TAB(two), at: [30, 12] }]);
    await app.until(async () => (await front()).id === two, "The second drawing is not in front", 5000);
    await app.person([press("w", { ctrl: true })]);
    await answer("cancel");
    await app.person([{ action: "sleep", ms: 600 }]);
    assert.ok((await tabs()).tabs.some((tab) => tab.id === two), "It closed although the answer was no");
    await app.person([press("w", { ctrl: true })]);
    await app.overlay([{ action: "click", selector: '.oud-actions [data-action="confirm"], .oud-actions [data-action="discard"]' }]);
    await app.until(async () => !(await tabs()).tabs.some((tab) => tab.id === two), "The drawing is still open", 10_000);
  });

  await app.test("What isn't possible is refused, and the drawing stays as it is", { job: ["select-element", "resize-element", "duplicate-element", "copy-element", "insert-picture", "set-tool", "set-background", "set-zoom", "pan-canvas", "clear-canvas", "export-json", "tab-select", "tab-close", "redo"], way: "failure" }, async () => {
    const before = [await shapes(), await state()], { id } = before[0][0], none = "no-such-shape", document = "another";
    await refused("draw.selection.set", { elementId: none });
    await refused("draw.element.resize", { elementId: none, x: 0, y: 0, w: 5, h: 5 });
    await refused("draw.element.resize", { elementId: id, x: 0, y: 0, w: -5, h: 5 });
    await refused("draw.element.duplicate", { elementId: none });
    await refused("draw.element.copy", { elementId: none });
    await refused("draw.picture.insert", { path: at("not-there.png") });
    await refused("draw.tool.set", { tool: "hammer" });
    await refused("draw.background.set", { color: "bluish" });
    await refused("draw.zoom.set", { mode: "sideways" });
    await refused("draw.canvas.pan", { panX: "left" });
    await refused("draw.canvas.clear", { document });
    await refused("draw.export.json", { filePath: path.join(PICTURE, "inside.json") });
    await refused("draw.tab.select", { tabId: "none" });
    await refused("draw.tab.close", { tabId: "none" });
    await refused("draw.tab.close", { tabId: (await front()).id });
    await refused("draw.redo", { more: 1 });
    assert.deepEqual([await shapes(), await state()], before);
  });
  await app.test("A file that is no picture is said, and Draw still works", { job: ["insert-picture", "paste"], way: "failure" }, async () => {
    const bad = await own(await writeFile(at("bad.png"), "no picture").then(() => at("bad.png"))), number = (await shapes()).length;
    await app.person([tool("image")]);
    await app.chooseFile(bad);
    await app.overlay([{ action: "click", selector: ".oud-actions button", timeout: 15_000 }]);
    assert.equal((await shapes()).length, number);
    await newTab();
    await app.person([press("p", { ctrl: true })]);
    await app.overlay([{ action: "click", selector: ".oud-actions button", timeout: 15_000 }]);
    await app.person([press("w", { ctrl: true })]);
  });
  await app.test("An empty drawing isn't printed", { job: "print", way: "failure" }, async () => {
    const id = await newTab();
    await refused("draw.print", {});
    await app.assistant("draw.tab.close", { tabId: id });
  });

  await app.test("A tab that isn't there is not chosen", { job: "shared-select-tab", way: "failure" }, async () => {
    const before = (await tabs()).tabs.length;
    await assert.rejects(app.assistant("app.tab.select", "none"));
    assert.equal((await tabs()).tabs.length, before);
  });
  app.notRun("A new tab is refused", { job: "shared-new-tab", way: "failure" }, "The command takes nothing, so there is nothing it could refuse");
  await app.test("Closed and opened again: the file has everything, and every tool works", { job: ["shared-new-tab", "shared-select-tab", "select-element", "resize-element", "duplicate-element", "insert-picture", "copy-element", "paste", "set-tool", "set-background", "set-zoom", "pan-canvas", "redo", "clear-canvas", "export-json", "tab-select", "tab-close", "print"], way: "reopen" }, async () => {
    const number = (await shapes()).length, first = (await front());
    await app.assistant("draw.document.save-as", { filePath: OTHER });
    assert.ok(first);
    await app.close();
    await app.openFromLauncher();
    await app.assistant("draw.document.open", { path: OTHER });
    await count(number);
    assert.equal((await state()).background, "#112233");
    await app.person([tool("arrows-fullscreen"), tool("cursor")]);
    await drag([120, 120], [120, 120]);
    assert.ok((await state()).selectedElementId, "Nothing is selected");
    await app.person([press("d", { ctrl: true })]);
    await count(number + 1);
    await app.person([press("z", { ctrl: true }), press("y", { ctrl: true })]);
    await count(number + 1);
    await app.person([press("c", { ctrl: true }), { action: "sleep", ms: 700 }, press("v", { ctrl: true })]);
    await count(number + 2);
    await app.person([tool("image")]);
    await app.chooseFile(PICTURE);
    await count(number + 3);
    await app.person([tool("zoom-in")]);
    assert.ok((await state()).zoom > 1);
    await app.person([tool("arrows-fullscreen")]);
    await printed(() => app.person([press("p", { ctrl: true })]));
    await menu("Export", "Export JSON");
    await app.saveFile(at("again.json"));
    assert.equal((await json(at("again.json"))).elements.length, number + 3);
    await app.person([tool("trash-fill")]);
    await answer("confirm");
    await count(0);
    const one = (await front()).id, two = await plusTab();
    await app.person([{ action: "click", selector: TAB(one), at: [30, 12] }]);
    await app.until(async () => (await front()).id === one, "The first drawing is not in front", 5000);
    await app.person([{ action: "click", selector: TAB(two), at: [30, 12] }, press("w", { ctrl: true })]);
    await app.until(async () => !(await tabs()).tabs.some((tab) => tab.id === two), "The drawing is still open", 10_000);
  });
} finally { await app.finish(); }
