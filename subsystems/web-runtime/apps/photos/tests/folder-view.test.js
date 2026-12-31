// docs/usage.md, "The folder view": previews of a folder, selecting by mouse and keyboard, the Trash and back.
import test from "node:test";
import assert from "node:assert/strict";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";

const DIR = "/home/u/Pictures", TRASH = "/home/u/.local/share/Trash/files", at = (name) => `${DIR}/${name}`;
const red = pictureFile(6, 4, plain(255, 0, 0, 255));
const NAMES = ["a2.png", "a10.jpg", "a1.png", "b.webp", "<img src=x>.png"];
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function open({ files = Object.fromEntries(NAMES.map((name) => [at(name), red])), start, refuse = () => false, ...options } = {}) {
  const watched = [], asked = [], socket = new Map();
  const before = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { constructor(tell) { this.tell = tell; } observe(target) { watched.push(target); this.tell([{ target, isIntersecting: true }]); } unobserve() {} disconnect() {} };
  const screen = await photosApp({ files: { ...files, [at("notes.txt")]: "text", [at("film.mp4")]: "film", ["/other/z.png"]: red }, open: start, ...options }), { app, disk } = screen, rpc = app.rpc;
  app.rpc = async (method, params) => {
    asked.push([method, params]);
    if (method === "ThumbnailRpc.get") return { picture: null, reason: "unreadable" };
    if (method === "FileManagerRpc.getUserDirectories") return { pictures: DIR, trash: TRASH };
    if (method === "FileManagerRpc.listDirectory") {
      if (params.directoryPath === "/closed") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return { files: [...[...disk.keys()].filter((file) => file.startsWith(`${params.directoryPath}/`)).map((file) => ({ name: file.split("/").at(-1), path: file, isDir: false, size: 1, mtime: 1 })), { name: "trip.png", path: at("trip.png"), isDir: true }] };
    }
    if (method === "FileManagerRpc.trashPaths") return { results: params.paths.map((file) => { if (refuse(file)) return { path: file, trashed: false, code: "EACCES" }; const name = file.split("/").at(-1); disk.set(`${TRASH}/${name}`, disk.get(file)); disk.delete(file); return { path: file, trashed: true, trashName: name }; }) };
    if (method === "FileManagerRpc.restorePaths") return { results: params.paths.map((file) => { const back = at(file.split("/").at(-1)); if (disk.has(back)) return { path: file, restored: false, code: "EEXIST" }; disk.set(back, disk.get(file)); disk.delete(file); return { path: file, restored: true }; }) };
    return rpc(method, params);
  };
  app.folder._log = app.slideshow._log = app._log;
  const { folder } = app, { model } = folder;
  const names = (files) => files.map((file) => file.split("/").at(-1));
  return Object.assign(screen, { folder, model, watched, asked,
    selected: () => names(model.chosen()), focused: () => model.focused?.split("/").at(-1), shown: () => model.pictures.map(({ name }) => name),
    click: (name, how = {}, type = "click") => { for (const fn of folder.tiles.get(at(name)).listeners.get(type)) fn({ ...how }); },
    key: (key, how = {}) => { let taken = false; folder.key({ key, target: folder.grid, preventDefault() { taken = true; }, stopPropagation() {}, ...how }); return taken; },
    state: () => app.applicationContract.read("photos.folder").value,
    done() { screen.close(); globalThis.IntersectionObserver = before; } });
}

test("Folder shows the pictures of the Pictures folder in name order, names as text, with shared previews", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, folder, shown, asked, watched, state } = screen;
  try {
    await app.showPicturesFolder(); await wait(120);
    assert.deepEqual(shown(), ["<img src=x>.png", "a1.png", "a2.png", "a10.jpg", "b.webp"]);
    assert.equal(folder.root.hidden, false);
    const tile = folder.tiles.get(at("<img src=x>.png"));
    assert.deepEqual([tile.children[1].textContent, tile.children[1].innerHTML], ["<img src=x>.png", ""]);
    assert.equal(watched.length, 5);
    assert.equal(asked.filter(([method]) => method === "ThumbnailRpc.get").length, 5);
    assert.equal(asked.filter(([method]) => method === "FileManagerRpc.readFile").length, 0, "no picture's own file is read for the view");
    assert.ok(watched.every(({ children }) => children.length === 1), "a picture without a preview keeps its icon");
    assert.deepEqual([state().open, state().folderPath, state().total], [true, DIR, 5]);
  } finally { screen.done(); }
});

test("the folder of the open picture is shown with it selected; the picture and its changes stay as they are", { timeout: 60_000 }, async () => {
  const screen = await open({ start: at("a2.png") }), { app, run, selected } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await run("photos.folder.show");
    assert.deepEqual(selected(), ["a2.png"]);
    await run("photos.folder.show", { folderPath: "/other" });
    assert.deepEqual(selected(), []);
    await run("photos.workspace.set", { workspace: "view" });
    assert.deepEqual([app.folder.isOpen, app.folder.root.hidden, app.currentTab.dirty, app.rotation], [false, true, true, 90]);
  } finally { screen.done(); }
});

test("a picture opened from Files or by its tab comes to the front of the folder view", { timeout: 60_000 }, async () => {
  const screen = await open({ start: at("a2.png") }), { app, folder } = screen;
  try {
    const [tab] = app.documentTabs;
    await app.showPicturesFolder(); app.selectTab(tab.id); assert.equal(folder.isOpen, false);
    await app.showPicturesFolder(); await app.loadFile(at("b.webp")); assert.equal(folder.isOpen, false);
  } finally { screen.done(); }
});

test("selecting with the mouse", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, click, selected } = screen;
  try {
    await app.showPicturesFolder();
    click("a1.png"); assert.deepEqual(selected(), ["a1.png"]);
    click("a10.jpg", { shiftKey: true }); assert.deepEqual(selected(), ["a1.png", "a2.png", "a10.jpg"]);
    click("a2.png", { ctrlKey: true }); assert.deepEqual(selected(), ["a1.png", "a10.jpg"]);
    click("b.webp"); assert.deepEqual(selected(), ["b.webp"]);
    for (const fn of app.folder.grid.listeners.get("click")) fn({ target: app.folder.grid });
    assert.deepEqual(selected(), []);
  } finally { screen.done(); }
});

test("selecting with the keyboard, and Enter opens", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, folder, key, selected, focused } = screen;
  try {
    await app.showPicturesFolder();
    folder.columns = () => 2;
    assert.ok(key("ArrowRight")); assert.equal(focused(), "a1.png");
    key("ArrowDown"); assert.equal(focused(), "a10.jpg");
    key("ArrowUp"); key("ArrowRight", { shiftKey: true }); assert.deepEqual(selected(), ["a1.png", "a2.png"]);
    key("End"); assert.deepEqual(selected(), ["b.webp"]);
    key("ArrowDown"); assert.equal(focused(), "b.webp");
    key(" "); assert.deepEqual(selected(), []);
    key("a", { ctrlKey: true }); assert.equal(selected().length, 5);
    key("Escape"); assert.deepEqual([selected().length, folder.isOpen], [0, true]);
    // Enter on a button of the bar presses the button.
    assert.equal(key("Enter", { target: { closest: () => ({}) } }), false);
    key("Home"); key("ArrowRight"); key("Enter"); await wait(60);
    assert.deepEqual([app.currentTab.path, folder.isOpen, app.documentTabs.length], [at("a1.png"), false, 1]);
    await app.showPicturesFolder(); key("Escape"); key("Escape");
    assert.equal(folder.isOpen, false);
  } finally { screen.done(); }
});

test("Delete moves the selected pictures to the Trash and Ctrl+Z takes them back", { timeout: 60_000 }, async () => {
  const screen = await open({ start: at("a1.png") }), { app, key, click, disk, shown, selected, focused, toasts } = screen;
  try {
    await app.showPicturesFolder();
    click("a1.png"); click("a2.png", { ctrlKey: true });
    key("Delete"); await wait();
    assert.deepEqual([disk.has(at("a1.png")), disk.has(at("a2.png")), disk.has(`${TRASH}/a1.png`)], [false, false, true]);
    assert.deepEqual([shown(), focused()], [["<img src=x>.png", "a10.jpg", "b.webp"], "b.webp"]);
    assert.ok(!app.documentTabs.some((tab) => tab.path === at("a1.png")), "its tab is closed");
    assert.deepEqual(toasts, ["Moved to the Trash. Press Ctrl+Z to take it back."]);
    key("z", { ctrlKey: true }); await wait();
    assert.deepEqual([disk.has(at("a1.png")), disk.has(at("a2.png")), selected()], [true, true, ["a1.png", "a2.png"]]);
    const sent = screen.asked.length; key("z", { ctrlKey: true }); await wait();
    assert.equal(screen.asked.length, sent, "only once");
  } finally { screen.done(); }
});

test("the Assistant deletes and takes back the same way, once", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run, disk } = screen;
  try {
    await app.showPicturesFolder();
    await assert.rejects(run("photos.trash.restore"), "nothing was deleted yet");
    assert.deepEqual((await run("photos.folder.trash", { filePaths: [at("b.webp")] })).result.trashed, [at("b.webp")]);
    assert.equal(disk.has(at("b.webp")), false);
    assert.deepEqual((await run("photos.trash.restore")).result.failed, []);
    assert.equal(disk.has(at("b.webp")), true);
    await assert.rejects(run("photos.trash.restore"));
  } finally { screen.done(); }
});

test("what can't be deleted or taken back stays, and the person is told", { timeout: 60_000 }, async () => {
  const screen = await open({ refuse: (file) => file.endsWith("a2.png") }), { app, run, key, disk, shown, toasts } = screen;
  try {
    await app.showPicturesFolder();
    key("a", { ctrlKey: true }); key("Delete"); await wait();
    assert.deepEqual(shown(), ["a2.png"]);
    assert.deepEqual(toasts, ["1 of 5 pictures could not be moved to the Trash."]);
    disk.set(at("b.webp"), red);
    key("z", { ctrlKey: true }); await wait();
    assert.equal(toasts[1], "Could not be taken back: 1. They are still in the Trash.");
    assert.ok(disk.has(`${TRASH}/b.webp`)); assert.equal(shown().length, 5);
    assert.equal(app.applicationContract.read("photos.folder").value.canRestore, 1, "it can be tried again");
    await assert.rejects(run("photos.folder.trash", { filePaths: [at("a2.png")] }), { code: "TRASH_FAILED" });
    await assert.rejects(run("photos.folder.trash", { filePaths: ["/home/u/secret.png"] }), { code: "TARGET_NOT_FOUND" });
  } finally { screen.done(); }
});

test("a picture open with unsaved changes is asked about first; the Assistant is refused", { timeout: 60_000 }, async () => {
  let reply = null;
  const screen = await open({ start: at("a1.png"), answer: () => reply }), { app, run, key, asked: sent, disk } = screen;
  try {
    await run("photos.transform", { kind: "rotation", amount: 90 });
    await app.showPicturesFolder();
    await assert.rejects(run("photos.folder.trash", { filePaths: [at("a1.png")] }), { code: "UNSAVED_CHANGES" });
    key("Delete"); await wait();
    assert.ok(disk.has(at("a1.png")) && app.currentTab.dirty, "Cancel keeps the file and the changes");
    assert.ok(!sent.some(([method]) => method === "FileManagerRpc.trashPaths"));
    reply = true;
    key("Delete"); await wait();
    assert.ok(!disk.has(at("a1.png")));
  } finally { screen.done(); }
});

test("the view follows the folder; a folder that can't be read is named and the view stays", { timeout: 60_000 }, async () => {
  const handlers = new Map(), screen = await open(), { app, folder, model, run, disk, shown, selected, click, toasts, asked } = screen;
  try {
    await app.showPicturesFolder();
    click("a2.png");
    disk.set(at("new.png"), red); disk.delete(at("b.webp"));
    folder._onChange({ directoryPath: DIR, itemPath: at("new.png") }); await wait(1100);
    assert.deepEqual([shown(), selected()], [["<img src=x>.png", "a1.png", "a2.png", "a10.jpg", "new.png"], ["a2.png"]]);
    await app.showPicturesFolder("/closed");
    assert.deepEqual([toasts, model.folderPath, folder.isOpen], [["The folder could not be opened."], DIR, true]);
    await app.showPicturesFolder("/empty");
    assert.deepEqual([folder.empty.hidden, folder.grid.hidden], [false, true]);
    await run("photos.folder.close");
    const calls = asked.filter(([method]) => /atchDirectory/u.test(method)).map(([method, { directoryPath }]) => `${method.split(".")[1]} ${directoryPath}`);
    assert.deepEqual(calls, [`watchDirectory ${DIR}`, `unwatchDirectory ${DIR}`, "watchDirectory /empty", "unwatchDirectory /empty"]);
  } finally { screen.done(); }
});

test("the Assistant's selection, and a folder opened with Photos", { timeout: 60_000 }, async () => {
  const screen = await open(), { app, run, selected } = screen;
  try {
    assert.equal(await app.loadFolder(DIR), null);
    assert.deepEqual([app.folder.isOpen, app.documentTabs.length], [true, 1]);
    await run("photos.folder.select", { mode: "all" }); assert.equal(selected().length, 5);
    await run("photos.folder.select", { mode: "remove", filePaths: [at("a1.png")] }); assert.equal(selected().length, 4);
    await run("photos.folder.select", { mode: "only", filePaths: [at("b.webp")] }); assert.deepEqual(selected(), ["b.webp"]);
    await assert.rejects(run("photos.folder.select", { mode: "only" }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(run("photos.folder.select", { mode: "add", filePaths: ["/other/z.png"] }), { code: "TARGET_NOT_FOUND" });
    await run("photos.folder.open", { filePath: at("b.webp") });
    assert.equal(app.currentTab.path, at("b.webp"));
  } finally { screen.done(); }
});

// ---- docs/usage.md, "Slideshow" -------------------------------------------------------------------

async function show(options = {}) {
  const screen = await open(options), { app } = screen, { slideshow } = app, el = app.el.bind(app);
  app.el = (tag, ...rest) => { const node = el(tag, ...rest); if (tag === "img") node.decode = async () => { if (options.torn?.(node.alt)) throw new Error("torn"); }; return node; };
  return Object.assign(screen, { slideshow, on: () => slideshow.image?.alt,
    press: async (key, how = {}) => { slideshow.key({ key, target: slideshow.root, preventDefault() {}, stopPropagation() {}, ...how }); await wait(); } });
}

test("the slideshow goes through the folder and around, by itself and by keys, and leaves everything as it was", { timeout: 60_000 }, async () => {
  const screen = await show({ start: at("a10.jpg") }), { app, run, slideshow, on, press } = screen;
  try {
    const { result } = await run("photos.slideshow.set", { action: "start", seconds: 1 });
    assert.deepEqual([on(), result.total, slideshow.root.hidden], ["a10.jpg", 5, false]);
    await wait(1100); assert.equal(on(), "b.webp");
    await press(" "); await wait(1100); assert.deepEqual([on(), slideshow.paused], ["b.webp", true]);
    await press("ArrowRight"); assert.equal(on(), "<img src=x>.png");
    await press("ArrowLeft"); assert.equal(on(), "b.webp");
    await wait(1100); assert.equal(on(), "b.webp", "still paused");
    await run("photos.slideshow.set", { action: "resume" }); assert.equal(slideshow.paused, false);
    // Two quick presses are two pictures on, though the first is still being read.
    slideshow.pause(true); slideshow.step(1); await slideshow.step(1); await wait(); assert.equal(on(), "a1.png");
    slideshow.step(-1); await slideshow.step(-1); await wait(); assert.equal(on(), "b.webp");
    await press("Escape");
    assert.deepEqual([slideshow.running, slideshow.root.hidden, slideshow.frame.children.length], [false, true, 0]);
    assert.deepEqual([app.documentTabs.map((tab) => tab.path), app.currentTab.dirty], [[at("a10.jpg")], false]);
    await wait(1100); assert.equal(slideshow.running, false);
    await assert.rejects(run("photos.slideshow.set", { action: "next" }), { code: "CONTROL_NOT_ACTIONABLE" });
  } finally { screen.done(); }
});

test("several selected pictures are shown alone; a torn one is passed over; none at all ends it with a word", { timeout: 60_000 }, async () => {
  let torn = (name) => name === "a1.png";
  const screen = await show({ torn: (name) => torn(name) }), { app, slideshow, on, press, click, toasts, selected } = screen;
  try {
    await app.showPicturesFolder();
    click("a1.png"); click("a10.jpg", { shiftKey: true });
    await app.startSlideshow();
    assert.deepEqual([on(), slideshow.pictures.length], ["a2.png", 3]);
    await press("PageDown"); await press("PageDown"); assert.equal(on(), "a2.png");
    await press("Escape"); assert.equal(selected().length, 3);
    torn = () => true;
    await app.startSlideshow();
    assert.deepEqual([slideshow.running, toasts], [false, ["The pictures could not be shown."]]);
    torn = () => false; click("b.webp");
    await app.startSlideshow(); await press("ArrowRight"); await press("Escape");
    assert.deepEqual(selected(), ["<img src=x>.png"], "the view goes on where it ended");
  } finally { screen.done(); }
});

test("Photos opened without a picture starts with the Pictures folder, and leaves everything else alone", { timeout: 60_000 }, async () => {
  const started = async (options, before = () => {}) => { const screen = await open(options); try { await before(screen); await screen.app.startWithPictures(); return screen.state().open; } finally { screen.done(); } };
  assert.equal(await started({}), true);
  assert.equal(await started({ files: {} }), false, "no pictures: the empty tab stays");
  assert.equal(await started({ start: at("a1.png") }), false, "a picture is open");
  assert.equal(await started({}, ({ run }) => run("photos.workspace.set", { workspace: "paint" })), false, "a sheet was begun");
  assert.equal(await started({}, ({ app }) => { app.folder.list = async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); }; }), false);
  assert.equal(await started({}, ({ app }) => { const { list } = app.folder; app.folder.list = async (folder) => { const found = await list.call(app.folder, folder); await app.loadFile(at("a1.png")); return found; }; }), false, "a picture was opened meanwhile");
});
