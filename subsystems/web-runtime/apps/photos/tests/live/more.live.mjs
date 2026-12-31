// Photos, the jobs that everyday.live.mjs leaves out: open, tabs, adjusting, the paint tools, export, copy, print, the
// folder with its Trash, the slideshow, the desktop background. In one folder of its own; the desktop's own background
// is put back, the print window is closed again.
// Run: just test-apps-live --instance <n> --app org.appmage.Photos
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Photos", name: "Photos" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-photos-more-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const trash = path.join(home, ".local/share/Trash");
app.cleanup(async () => {
  for (const info of await readdir(path.join(trash, "info")).catch(() => [])) {
    const from = decodeURIComponent(/^Path=(.*)$/mu.exec(await readFile(path.join(trash, "info", info), "utf8"))?.[1] || "");
    if (from.startsWith(`${folder}/`)) { await rm(path.join(trash, "files", info.replace(/\.trashinfo$/u, "")), { recursive: true, force: true }); await rm(path.join(trash, "info", info), { force: true }); }
  }
});
const at = (name) => path.join(folder, name), exists = (file) => lstat(file).then(() => true, () => false);
const picture = async (name, color) => { await exec("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=600x400`, "-frames:v", "1", at(name)]); await chown(at(name), owner.uid, owner.gid); return at(name); };
/** The colour of a file's picture at a place, read by another program. */
const colour = async (file, x, y) => {
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  return [...stdout.subarray((y * 600 + x) * 3, (y * 600 + x) * 3 + 3)];
};
const near = (got, want) => got.every((value, i) => Math.abs(value - want[i]) < 25);
const RED = await picture("a-red.png", "red"), BLUE = await picture("b-blue.png", "blue"), GREEN = await picture("c-green.png", "lime");

const read = async (id = "photos.state") => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const history = () => read("photos.history"), adjustments = () => read("photos.adjustments");
const tabs = () => read("photos.tabs"), place = () => read("photos.folder"), show = () => read("photos.slideshow");
const STAGE = ".photos-stage", TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const titled = (title) => click(`button[title="${title}"]`);
const press = (key, more = {}) => ({ action: "key", selector: STAGE, key, ...more });
const tool = (name) => click(`.photos-tool[data-tool="${name}"]`);
const room = (name) => click(`.photos-rail-btn[data-workspace="${name}"]`);
const shows = (file) => app.until(async () => { const now = await read(); return now.filePath === file && now.hasImage; }, `${path.basename(file)} is not shown`, 15_000);
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
const answer = (which) => app.overlay([click(`.oud-actions [data-action="${which}"]`)]);
const box = async () => {
  const [size] = await app.person([{ action: "eval", code: `const { width, height } = document.querySelector("${STAGE} canvas").getBoundingClientRect(); return [width, height];` }]);
  const scale = Math.min(size[0] / 600, size[1] / 400);
  return ([x, y]) => [(size[0] - 600 * scale) / 2 + x * scale, (size[1] - 400 * scale) / 2 + y * scale];
};
const drag = async (from, to) => { const spot = await box(); await app.person([{ action: "drag", selector: `${STAGE} canvas`, from: spot(from), to: spot(to) }, { action: "sleep", ms: 300 }]); };
const tap = async (point) => { const spot = await box(); await app.person([click(`${STAGE} canvas`, null, { at: spot(point) }), { action: "sleep", ms: 300 }]); };
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const windows = async (appId) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => !appId || item.appId === appId);
const opens = async (appId, act) => {
  const before = new Set((await windows(appId)).map((item) => item.id));
  await act();
  const window = await app.until(async () => (await windows(appId)).find((item) => !before.has(item.id)), "No window opened");
  await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "close" });
  await app.until(async () => !(await windows(appId)).some((item) => item.id === window.id), "The window did not close");
};
const clean = async () => { for (const tab of (await tabs()).tabs) await app.assistant("photos.tab.close", { tabId: tab.id, ...(tab.dirty ? { discardChanges: true, document: tab.document } : {}) }).catch(() => {}); };
const exported = async (name, ask) => { await rm(at(name), { force: true }); await ask(); await app.saveFile(at(name)); await app.until(() => exists(at(name)), "There is no file"); await new Promise((done) => { setTimeout(done, 800); }); return at(name); };
const background = () => app.rpc("OSConfigurationRpc.getSettings", { name: "wallpaper" });

try {
  const shown = path.join(home, ".config/desktop-config/current-desktop-wallpaper.jpg"), paper = (await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig;
  app.cleanup(async () => {
    await app.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: paper });
    assert.deepEqual((await app.rpc("WallpaperRpc.getWallpapers")).desktopConfig, paper, "The background is not what it was");
  });

  await app.test("Open a picture with the button, a second one in its own tab, and go between them", { job: ["open", "tab-new", "tab-select", "tab-close"], way: "person" }, async () => {
    await app.openFromLauncher();
    app.whileOpen(clean);
    await app.person([titled("Open")]);
    await app.chooseFile(RED);
    await shows(RED);
    const first = (await tabs()).activeTabId;
    await app.person([click(".oas-add-tab-button")]);
    await app.until(async () => (await tabs()).activeTabId !== first, "No new tab came");
    await app.person([press("o", { ctrl: true })]);
    await app.chooseFile(BLUE);
    await shows(BLUE);
    const second = (await tabs()).activeTabId;
    await app.person([click(TAB(first), null, { at: [30, 12] })]);
    await shows(RED);
    await app.person([click(TAB(second), null, { at: [30, 12] })]);
    await shows(BLUE);
    await app.person([press("w", { ctrl: true })]);
    await app.until(async () => !(await tabs()).tabs.some((tab) => tab.id === second), "The tab is still open");
    await app.person([click(TAB(first), null, { at: [30, 12] })]);
    await shows(RED);
  });
  await app.test("Make it darker, compare with the original, take it back and do it again", { job: ["adjustment-set", "original-show", "redo"], way: "person", again: true }, async () => {
    await app.person([click(TAB((await tabs()).activeTabId), null, { at: [30, 12] }), room("edit"), { action: "type", selector: '[data-adjustment="brightness"]', value: 60 }]);
    const dark = await app.until(async () => { const { brightness } = await adjustments(); return brightness < 90 && brightness; }, "The brightness did not change");
    const place = await app.hands.place(app.target.controllerInstanceId, '[data-action="compare"]');
    await app.hands.do([{ move: place }]);
    await app.person([click('[data-action="compare"]')]);
    assert.equal((await adjustments()).brightness, dark, "comparing changes nothing");
    await app.person([titled("Undo")]);
    await app.until(async () => (await adjustments()).brightness === 100, "It was not taken back");
    await app.person([titled("Redo")]);
    await app.until(async () => (await adjustments()).brightness === dark, "It was not done again");
    await app.person([press("z", { ctrl: true })]);
    await app.until(async () => (await adjustments()).brightness === 100, "It was not taken back with the keys");
  });
  await app.test("Mark a part to cut out, then leave it", { job: ["crop-select", "selection-cancel"], way: "person" }, async () => {
    await app.person([click(".photos-action", "Select crop")]);
    await drag([100, 100], [300, 250]);
    await app.until(async () => (await read()).hasSelection, "Nothing is marked");
    await app.person([click(".photos-action", "Cancel selection")]);
    await app.until(async () => !(await read()).hasSelection, "It is still marked");
    assert.deepEqual((await read()).dimensions, { width: 600, height: 400 });
  });
  await app.test("Every paint tool: line, shapes, words, fill, a colour from the picture, eraser, clear", { job: ["tool-set", "brush-set", "color-pick", "paint-clear"], way: "person", again: true }, async () => {
    await app.person([room("paint"), { action: "type", selector: "#photo-stroke", value: 20 }]);
    const { strokeWidth } = await app.until(async () => { const now = await read(); return now.strokeWidth > 10 && now; }, "The size did not change");
    assert.ok(strokeWidth < 60);
    await app.assistant("photos.brush.set", { primaryColor: "#ffff00" }); // the colour window belongs to the engine
    for (const [name, from, to] of [["pencil", [50, 50], [150, 50]], ["brush", [50, 100], [150, 100]], ["line", [200, 50], [300, 50]], ["rectangle", [350, 50], [450, 120]], ["ellipse", [470, 50], [570, 120]]]) {
      await app.person([tool(name)]);
      assert.equal((await read()).tool, name);
      await drag(from, to);
      assert.ok((await read()).isDirty, `${name} drew nothing`);
    }
    await app.person([tool("eyedropper")]);
    await tap([300, 350]);
    await app.until(async () => near((/^#(..)(..)(..)$/u.exec((await read()).primaryColor) || []).slice(1).map((part) => parseInt(part, 16)), [255, 0, 0]), "The colour of the picture was not taken");
    await app.assistant("photos.brush.set", { primaryColor: "#ffffff" });
    await app.person([tool("eraser")]);
    await drag([50, 50], [100, 50]);
    await app.person([tool("fill")]);
    await tap([300, 350]);
    await app.person([tool("text")]);
    await tap([200, 250]);
    await app.overlay([{ action: "type", selector: ".oud-input", value: "hello" }]);
    await answer("confirm");
    await app.person([tool("select")]);
    const file = await exported("painted.png", () => app.person([click(".photos-action", "Export copy")]));
    assert.ok(near(await colour(file, 550, 380), [255, 255, 255]), "the filled part is not white");
    assert.ok(near(await colour(file, 140, 100), [255, 255, 0]), "the brush is not in the file");
    assert.ok(near(await colour(RED, 140, 100), [255, 0, 0]), "the original changed");
    await app.person([room("paint"), click(".photos-action", "Clear paint")]);
    await app.overlay([click('.oud-actions [data-action="confirm"]', null, { timeout: 3000 })]).catch(() => {});
    const empty = await exported("cleared.png", () => app.person([click(".photos-action", "Export copy")]));
    assert.ok(near(await colour(empty, 140, 100), [255, 0, 0]), "the paint is still there");
  });
  await app.test("Export a copy, copy it, print it, show it in Files", { job: ["export", "copy", "print", "show-in-files"], way: "person", again: true }, async () => {
    const file = await exported("copy.jpg", () => menu("Export copy…"));
    assert.ok(near(await colour(file, 300, 200), [255, 0, 0]));
    await app.person([room("view"), press("c", { ctrl: true })]);
    await app.until(async () => (await app.rpc("ClipboardRpc.read"))?.kind === "image" || JSON.stringify(await app.rpc("ClipboardRpc.read")).includes("image"), "No picture is on the clipboard", 10_000);
    await clean();
    await app.assistant("photos.open", { filePath: RED });
    await app.printWindow(() => app.person([press("p", { ctrl: true })]));
    await opens("org.appmage.Files", () => menu("Show in Files"));
  });
  await app.test("Make it the desktop background", { job: "background-set", way: "person", again: true }, async () => {
    const written = async () => (await stat(shown).catch(() => null))?.mtimeMs, last = await written(), value = async () => (await app.rpc("OSConfigurationRpc.getSettings", { name: "wallpaper-state" })).config?.value;
    const file = (await value()) === RED ? BLUE : RED; // the second time another picture: the same one again changes nothing
    await clean(); await app.assistant("photos.open", { filePath: file }); await shows(file);
    await menu("Set as desktop background");
    await app.until(async () => (await written()) !== last && (await value()) === file, "The background did not change", 15_000);
  });
  const tile = (file) => `.photos-tile[title="${path.basename(file)}"]`;
  await app.test("Look into the folder, mark, throw away and bring back, open one", { job: ["folder-show", "folder-select", "folder-trash", "trash-restore", "folder-close", "folder-open"], way: "person" }, async () => {
    await app.person([titled("Folder")]);
    await app.until(async () => (await place()).open && (await place()).folderPath === folder, "The folder is not shown");
    await app.person([click(tile(BLUE)), { action: "sleep", ms: 200 }, click(tile(GREEN), null, { ctrl: true })]);
    await app.until(async () => (await place()).selectedCount >= 1, "Nothing is marked");
    await app.person([click(tile(GREEN))]);
    await app.until(async () => (await place()).selected.join() === GREEN, "Not exactly the green one is marked");
    await app.person([click('.photos-folder-bar button[title="Move to Trash"]')]);
    await app.overlay([click('.oud-actions [data-action="confirm"]', null, { timeout: 3000 })]).catch(() => {});
    await app.until(async () => !(await exists(GREEN)), "The picture is still there");
    await app.person([click('.photos-folder-bar button[title="Undo"]')]);
    await app.until(() => exists(GREEN), "The picture did not come back");
    await app.person([titled("Folder")]);
    if ((await place()).open) await app.person([press("Escape")]);
    await app.until(async () => !(await place()).open, "The folder is still shown");
    await app.person([titled("Folder"), click(tile(BLUE)), { action: "key", selector: ".photos-folder-grid", key: "Enter" }]);
    await shows(BLUE);
  });
  await app.test("Slideshow: start, wait, go on, stop", { job: "slideshow-set", way: "person" }, async () => {
    await app.person([press("F5")]);
    await app.until(async () => (await show()).running ?? (await show()).open ?? (await show()).playing, "No slideshow runs");
    await app.person([{ action: "wait", selector: ".photos-show" }, { action: "key", selector: ".photos-show", key: " " }, { action: "key", selector: ".photos-show", key: "ArrowRight" }, { action: "key", selector: ".photos-show", key: "Escape" }]);
    await app.person([{ action: "wait", selector: ".photos-show", state: "hidden" }]);
  });

  await app.test("What isn't possible is refused, and nothing changes", { job: ["open", "tab-select", "tab-close", "adjustment-set", "adjustments-reset", "original-show", "tool-set", "brush-set", "color-pick", "paint-clear", "crop-select", "zoom-set", "export", "folder-show", "folder-open", "folder-select", "folder-trash", "slideshow-set", "redo", "copy", "print", "show-in-files", "background-set", "folder-close", "selection-cancel", "trash-restore", "tab-new"], way: "failure" }, async () => {
    const now = JSON.stringify([await read(), await adjustments(), await background(), (await tabs()).tabs.length]);
    const bad = await writeFile(at("bad.png"), "no picture").then(() => at("bad.png"));
    for (const [command, input] of [["photos.open", { filePath: at("gone.png") }], ["app.tab.select", { tabId: "none" }], ["photos.tab.close", { tabId: "none" }], ["photos.adjustment.set", { property: "brightness", value: 900 }], ["photos.adjustments.reset", { document: "other" }],
      ["photos.original.show", { show: "yes" }], ["photos.tool.set", { tool: "hammer" }], ["photos.brush.set", { strokeWidth: 900 }], ["photos.color.pick", { x: -4, y: 2 }], ["photos.paint.clear", { document: "other" }], ["photos.crop.select", { x: 90000, y: 0, width: 5, height: 5 }],
      ["photos.zoom.set", { mode: "huge" }], ["photos.export", { filePath: path.join(RED, "inside.png") }], ["photos.folder.show", { folderPath: at("none") }], ["photos.slideshow.set", { action: "fly" }], ...["photos.redo", "photos.copy", "photos.print", "photos.show-in-files", "photos.background.set", "photos.folder.close", "photos.selection.cancel", "photos.trash.restore", "photos.folder.select", "photos.folder.trash", "photos.folder.open"].map((name) => [name, { nothing: 1 }])]) await refused(command, input);
    await rm(bad);
    assert.equal(JSON.stringify([await read(), await adjustments(), await background(), (await tabs()).tabs.length]), now);
  });

  await app.test("Closed and opened again, everything works", { job: ["open", "tab-new", "tab-select", "tab-close", "adjustment-set", "adjustments-reset", "workspace-set", "zoom-set", "redo", "crop-select", "selection-cancel", "tool-set", "brush-set", "export", "copy", "folder-show", "folder-select", "folder-trash", "trash-restore", "folder-close", "folder-open", "slideshow-set"], way: "reopen" }, async () => {
    await clean();
    await app.close();
    await app.openFromLauncher();
    await app.person([titled("Open")]);
    await app.chooseFile(RED);
    await shows(RED);
    await app.person([titled("Zoom in")]);
    await app.until(async () => (await read()).zoomMode === "custom", "It is not larger");
    await app.person([room("edit"), { action: "type", selector: '[data-adjustment="contrast"]', value: 60 }]);
    await app.until(async () => (await adjustments()).contrast < 90, "The contrast did not change");
    await app.person([titled("Undo"), titled("Redo")]);
    await app.until(async () => (await adjustments()).contrast < 90, "Redo did nothing");
    await app.person([click(".photos-action", "Reset")]);
    await app.until(async () => (await adjustments()).contrast === 100, "Reset did nothing");
    await menu("Reset view");
    await app.person([click(".photos-action", "Select crop")]);
    await drag([100, 100], [300, 250]);
    await app.until(async () => (await read()).hasSelection, "Nothing is marked");
    await app.person([press("Escape")]);
    await app.until(async () => !(await read()).hasSelection, "It is still marked");
    await app.person([room("paint"), tool("brush")]);
    await drag([50, 200], [300, 200]);
    const file = await exported("again.png", () => app.person([click(".photos-action", "Export copy")]));
    assert.ok(!near(await colour(file, 200, 200), [255, 0, 0]), "the brush is not in the file");
    await app.person([room("view"), press("c", { ctrl: true })]);
    const first = (await tabs()).activeTabId;
    await app.person([click(".oas-add-tab-button")]);
    const second = await app.until(async () => { const { activeTabId } = await tabs(); return activeTabId !== first && activeTabId; }, "No new tab came");
    await app.person([click(TAB(first), null, { at: [30, 12] })]);
    await app.until(async () => (await tabs()).activeTabId === first, "The tab is not in front");
    await app.person([click(TAB(second), null, { at: [30, 12] }), press("w", { ctrl: true })]);
    await app.until(async () => !(await tabs()).tabs.some((tab) => tab.id === second), "The tab is still open");
    await app.person([titled("Folder"), click(tile(GREEN)), click('.photos-folder-bar button[title="Move to Trash"]')]);
    await app.overlay([click('.oud-actions [data-action="confirm"]', null, { timeout: 3000 })]).catch(() => {});
    await app.until(async () => !(await exists(GREEN)), "The picture is still there");
    await app.person([click('.photos-folder-bar button[title="Undo"]')]);
    await app.until(() => exists(GREEN), "The picture did not come back");
    await app.person([click(tile(BLUE)), { action: "key", selector: ".photos-folder-grid", key: "Enter" }]);
    await shows(BLUE);
    await app.person([press("F5"), { action: "wait", selector: ".photos-show" }, { action: "key", selector: ".photos-show", key: "Escape" }, { action: "wait", selector: ".photos-show", state: "hidden" }]);
    await clean(); // the painted picture is unsaved: closing the window would ask about it
  });
  await app.again(async () => { await app.assistant("photos.open", { filePath: RED }); await shows(RED); });
  await clean();
} finally { await app.finish(); }
