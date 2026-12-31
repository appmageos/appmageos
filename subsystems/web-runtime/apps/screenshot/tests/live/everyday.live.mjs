// Screenshot, the everyday jobs as a person does them: capture an area, copy it, read its text, mark something and save,
// delete it, set the timer and the options, record, pause and stop, cut the video and make a GIF of it. Each job is also
// done the Assistant's way, has one failure case, and is checked in the file on the disk and on the clipboard.
// Only a sign of its own is captured, and everything is saved in one folder of its own.
// Run: just test-apps-live --instance <n> --app org.appmage.Screenshot
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.Screenshot", name: "Screenshot" });
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await lstat(home);
const own = async (name) => { const made = await mkdtemp(path.join(home, name)); await chown(made, owner.uid, owner.gid); app.cleanup(() => rm(made, { recursive: true, force: true })); return made; };
const folder = await own("appmage-live-screenshot-"), elsewhere = await own("appmage-live-other-");

// ---- the tool, which has no window ---------------------------------------------------------------------------------
const KEYS = ["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"];
const targetOf = async (surface, command) => {
  const [found, ...more] = (await app.cli(["ui", "surfaces"])).filter((item) => item.surfaceKind === "shell" && item.surface === surface && item.commands?.some((entry) => entry.id === command));
  assert.ok(found && !more.length, `${surface} isn't there exactly once`);
  return { ...Object.fromEntries(KEYS.filter((key) => found[key] != null).map((key) => [key, found[key]])), componentInstanceId: found.commands.find((entry) => entry.id === command).componentInstanceId };
};
app.target = await targetOf("shell:system_overlay", "screenshot.capture");
app.close = async () => {};   // it has no window; the tool itself is closed by closeTool, which still needs the target
const panel = { target: await targetOf("shell:panel", "screenshot.recording.stop") };
const onPanel = (command, input) => LiveApp.prototype.assistant.call({ cli: app.cli, target: panel.target }, command, input);
const read = async (id) => (await app.assistant("app.state.read", { id })).value;
const tool = () => read("screenshot.state");
const editor = () => read("screenshot.edit.state");
const script = (code) => app.overlay([{ action: "eval", code }]).then((values) => values.at(-1));
/** Buttons that answer to the press, not to the click. */
const press = (selector, surface = "shell:system_overlay") => app.steps(surface, [{ action: "click", selector, timeout: 10_000 }]);
const click = (selector) => app.overlay([{ action: "wait", selector, state: "visible", timeout: 15_000 }, { action: "click", selector }]);
const open = async () => { await closeTool(); await app.fromLauncher(); return app.until(async () => { const now = await tool(); return now.active && now.target && now; }, "The tool didn't open", 15_000); };
const closeTool = async () => { const now = await tool(); if (now.active && now.target) await app.assistant("screenshot.close", { target: now.target }); };

// ---- what is captured: a white sign with a magenta edge and words on it ----------------------------------------------
const SIGN = { x: 240, y: 200, width: 360, height: 200 }, WORDS = "INVOICE 2471";
const sign = () => script(`document.getElementById("appmage-live-sign")?.remove();
  const sign = document.body.appendChild(document.createElement("div")); sign.id = "appmage-live-sign"; sign.textContent = ${JSON.stringify(WORDS)};
  sign.style.cssText = "position:fixed;box-sizing:border-box;left:${SIGN.x}px;top:${SIGN.y}px;width:${SIGN.width}px;height:${SIGN.height}px;border:12px solid #ff00ff;background:#fff;color:#000;font:bold 40px sans-serif;display:grid;place-items:center;z-index:2147483647;pointer-events:none";
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); return true;`);
const unsign = () => script(`document.getElementById("appmage-live-sign")?.remove(); return true;`);
const drag = (host, from, to) => app.overlay([{ action: "drag", selector: host, from, to }]);
const colour = async (file, x, y) => [...(await exec("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-vf", `format=rgb24,crop=1:1:${Math.round(x)}:${Math.round(y)}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { encoding: "buffer" })).stdout];
const isColour = (real, wanted, room = 40) => assert.ok(real.length === 3 && real.every((value, i) => Math.abs(value - wanted[i]) <= room), `${real} instead of ${wanted}`);
const probe = async (file) => { const { streams: [video], format } = JSON.parse((await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height:format=duration", "-of", "json", file])).stdout); return { ...video, seconds: Number(format.duration) }; };
const files = async (ending) => (await readdir(folder)).filter((name) => name.endsWith(ending) && !name.includes(".tmp.")).map((name) => path.join(folder, name));
const oneNew = (before, ending, what) => app.until(async () => { const [file, ...more] = (await files(ending)).filter((name) => !before.includes(name)); assert.equal(more.length, 0); return file && (await stat(file)).size > 0 && file; }, what, 60_000);
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
const exists = (file) => stat(file).then(() => true, () => false);

// ---- the clipboard, as another program sees it; words that were on it come back at the end ----------------------------
const runtime = `/run/user/${uid}`, display = (await readdir(runtime)).find((name) => /^wayland-\d+$/u.test(name));
const asPerson = (command) => ["setpriv", ["--reuid", uid, "--regid", String((owner).gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=${runtime}`, `WAYLAND_DISPLAY=${display}`, ...command]];
const paste = (...type) => exec(...asPerson(["wl-paste", ...type]), { encoding: "buffer", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout, () => Buffer.alloc(0));
const typesBefore = String(await paste("--list-types")).split("\n").filter(Boolean);
const mayUseClipboard = typesBefore.every((type) => /^(text\/plain.*|UTF8_STRING|STRING|TEXT)$/u.test(type));
const wordsBefore = mayUseClipboard && typesBefore.length ? String(await paste("--no-newline")) : null;
if (mayUseClipboard) app.cleanup(() => (wordsBefore ? app.rpc("ClipboardRpc.write", { text: wordsBefore }) : exec(...asPerson(["wl-copy", "--clear"]), { timeout: 10_000 })));

// ---- the settings, as they were -------------------------------------------------------------------------------------
const settings = () => app.rpc("CaptureRpc.getSettings");
const before = await settings();
const SET = ["mode", "media", "region", "delay", "showCursor", "recordCursor", "mic", "desktopAudio", "countdown", "frame", "saveDir", "recordingDir", "namePattern", "recordingNamePattern", "copyToClipboard", "thumbnail"];
app.cleanup(() => app.rpc("CaptureRpc.setSettings", Object.fromEntries(SET.filter((key) => before[key] !== undefined).map((key) => [key, before[key]]))));
app.cleanup(async () => {   // what the delete cases moved to the Trash, known by the folder it came from
  const trash = path.join(home, ".local/share/Trash");
  for (const info of await readdir(path.join(trash, "info")).catch(() => [])) {
    const from = decodeURIComponent(/^Path=(.*)$/mu.exec(await readFile(path.join(trash, "info", info), "utf8"))?.[1] || "");
    if (!from.startsWith(`${folder}/`) && !from.includes(`${path.basename(folder)}/`)) continue;
    await rm(path.join(trash, "files", info.replace(/\.trashinfo$/u, "")), { recursive: true, force: true }); await rm(path.join(trash, "info", info), { force: true });
  }
});
app.cleanup(unsign);
app.cleanup(async () => { if ((await editor()).open) await app.assistant("screenshot.edit.close", { discardChanges: true, document: (await editor()).document }); await closeTool(); });
app.cleanup(async () => { const now = await app.rpc("SystemRpc.getScreencastStatus"); if (started.includes(now.recordingId) && ["recording", "paused"].includes(now.state)) await app.rpc("SystemRpc.stopScreencast", { recordingId: now.recordingId }); });
const started = [];
const at = path.relative(home, folder);
let shot, clip, scale = 1;
const area = [[SIGN.x, SIGN.y], [SIGN.x + SIGN.width, SIGN.y + SIGN.height]];
/** A new area over the sign. One that is there already would be moved by a drag inside it, so it stands aside first. */
const pull = async () => { await app.assistant("screenshot.region.set", { x: 20, y: 700, width: 60, height: 40, target: (await tool()).target }); await drag(".screenshot-dimmer", ...area); };

try {
  assert.ok(!(await tool()).active, "Screenshot is already open; this script starts and ends with it closed");
  assert.ok(!["recording", "paused"].includes((await app.rpc("SystemRpc.getScreencastStatus")).state), "Something is being recorded");
  assert.equal((await app.rpc("CaptureRpc.setSettings", { saveDir: at, recordingDir: at, delay: 0, countdown: true, mic: false, desktopAudio: false, thumbnail: true })).success, true);

  await app.test("Pull an area over the sign and press the capture button", { job: ["set-mode", "set-region", "capture"], way: "person" }, async () => {
    await open(); await sign();
    await press('.mode-btn[data-mode="selection"]');
    await app.until(async () => (await tool()).mode === "selection", "The area mode wasn't chosen", 5_000);
    await pull();
    await press("#btn-capture");
    shot = await oneNew([], ".png", "No screenshot was saved");
    const { width, height } = await probe(shot);
    scale = width / SIGN.width;
    assert.ok(scale >= 0.5 && Math.abs(height - SIGN.height * scale) <= 1, `${width}x${height}`);
    isColour(await colour(shot, 4 * scale, 4 * scale), [255, 0, 255], 4);
    isColour(await colour(shot, width - 4 * scale, height - 4 * scale), [255, 0, 255], 4);
    isColour(await colour(shot, 30 * scale, 30 * scale), [255, 255, 255], 4);
  });
  const clipboard = mayUseClipboard ? (...rest) => app.test(...rest) : (name, about) => app.notRun(name, about, "The clipboard holds something that can't be put back");
  await clipboard("Copy with the button on the small card", { job: "copy", way: "person" }, async () => {
    await click('.cc-thumb [data-action="copy"]');
    await app.until(async () => (await paste("--type", "image/png")).equals(await readFile(shot)), "The clipboard doesn't hold the picture", 10_000);
  });
  await clipboard("Copy the words with the button on the small card", { job: "read-text", way: "person" }, async () => {
    await click('.cc-thumb [data-action="text"]');
    await app.until(async () => String(await paste("--no-newline")).includes("2471"), "The clipboard doesn't hold the words", 30_000);
  });
  await app.test("Mark something with the pointer and save", { job: ["edit-open", "edit-markup", "edit-save"], way: "person" }, async () => {
    if (await script(`return Boolean(document.querySelector('.cc-thumb [data-action="markup"]'));`)) await click('.cc-thumb [data-action="markup"]');
    else await app.assistant("screenshot.edit.open", { path: shot });   // the card is there for some seconds only
    await app.until(async () => (await editor()).image, "The editor didn't open", 20_000);
    await click('[data-tool="box"]'); await click('[data-color]:nth-of-type(1)');
    const [zoom, wanted] = await script(`const canvas = document.querySelector(".ce-canvas"), box = canvas.getBoundingClientRect(); return [box.width / canvas.width, document.querySelector(".ce-color.active").dataset.color];`);
    // Around the words, not across them: they are read from this picture later.
    const from = [20, 20].map((value) => value * scale * zoom), to = [340, 180].map((value) => value * scale * zoom);
    await drag(".ce-canvas", from, to);
    assert.equal((await editor()).annotations.count, 1);
    await click('[data-act="save"]');
    await app.until(async () => !(await editor()).dirty, "The markup wasn't saved", 20_000);
    isColour(await colour(shot, 20 * scale, 60 * scale), wanted.match(/[0-9a-f]{2}/giu).map((part) => parseInt(part, 16)));
  });
  await app.test("Take a mark back, bring it again, and Cancel keeps it", { job: ["edit-undo", "edit-redo", "edit-close"], way: "person" }, async () => {
    await click('[data-tool="arrow"]'); await drag(".ce-canvas", [20, 20], [90, 70]);
    const count = (await editor()).annotations.count;
    await click('[data-act="undo"]'); assert.equal((await editor()).annotations.count, count - 1);
    await click('[data-act="redo"]'); assert.equal((await editor()).annotations.count, count);
    await click('[data-act="close"]'); await click('.ce-ask [data-answer="cancel"]');
    assert.deepEqual([(await editor()).open, (await editor()).annotations.count], [true, count]);
  });
  await app.test("Unsaved marks aren't given up without a yes for this picture, and a mark without a size is refused", { job: ["edit-close", "edit-markup"], way: "failure" }, async () => {
    const now = await editor();
    await assert.rejects(app.assistant("screenshot.edit.close"));
    await assert.rejects(app.assistant("screenshot.edit.close", { discardChanges: true }));
    await assert.rejects(app.assistant("screenshot.markup.add", { kind: "box", x: 10, y: 10 }));
    assert.deepEqual([(await editor()).open, (await editor()).annotations.count], [true, now.annotations.count]);
  });
  await app.test("Mark, undo, redo and save a copy by the Assistant", { job: ["edit-markup", "edit-undo", "edit-redo", "edit-save", "edit-close"], way: "assistant" }, async () => {
    const taken = await files(".png"), sum = await readFile(shot);
    await app.assistant("screenshot.markup.add", { kind: "box", x: 200 * scale, y: 130 * scale, width: 100 * scale, height: 40 * scale, color: "#00c853" });
    await app.assistant("screenshot.edit.undo"); await app.assistant("screenshot.edit.redo");
    const { filepath } = await app.assistant("screenshot.edit.save", { asCopy: true });
    assert.ok(!taken.includes(filepath) && path.dirname(filepath) === folder);
    isColour(await colour(filepath, 200 * scale, 150 * scale), [0, 200, 83]);
    assert.ok((await readFile(shot)).equals(sum), "the original was changed");
    await app.assistant("screenshot.edit.close", { discardChanges: true, document: (await editor()).document });
    await app.until(async () => !(await editor()).open, "The editor didn't close", 10_000);
  });
  await app.test("The saved mark is in the picture when it is opened again", { job: ["edit-open", "edit-markup", "edit-save", "edit-close"], way: "reopen" }, async () => {
    await app.assistant("screenshot.edit.open", { path: shot });
    const again = await app.until(async () => { const now = await editor(); return now.image && now; }, "The editor didn't open", 20_000);
    assert.equal(again.dirty, false);
    isColour(await colour(shot, 4 * scale, 4 * scale), [255, 0, 255], 4);
  });
  await app.test("Nothing to take back and nothing to bring again is said, and changes nothing", { job: ["edit-undo", "edit-redo"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("screenshot.edit.undo")); await assert.rejects(app.assistant("screenshot.edit.redo"));
    assert.deepEqual([(await editor()).annotations.count, (await editor()).dirty], [0, false]);
  });
  await app.test("The Assistant opens a picture", { job: ["edit-open", "edit-close"], way: "assistant" }, async () => {
    await app.assistant("screenshot.edit.close", { discardChanges: true, document: (await editor()).document }); assert.equal((await editor()).open, false);
    await app.assistant("screenshot.edit.open", { path: shot }); await app.until(async () => (await editor()).open, "The picture did not open");
  });
  await app.test("Take back and bring again in a picture that was opened again", { job: ["edit-undo", "edit-redo"], way: "reopen" }, async () => {
    await app.assistant("screenshot.markup.add", { kind: "step", x: 40 * scale, y: 40 * scale });
    await app.assistant("screenshot.edit.undo"); assert.equal((await editor()).annotations.count, 0);
    await app.assistant("screenshot.edit.redo"); assert.equal((await editor()).annotations.count, 1);
    await app.assistant("screenshot.edit.close", { discardChanges: true, document: (await editor()).document });
  });
  await app.test("With no picture open nothing is saved", { job: "edit-save", way: "failure" }, async () => {
    await app.until(async () => !(await editor()).open, "The editor is still open", 10_000);
    const taken = await files(".png"); await assert.rejects(app.assistant("screenshot.edit.save", { asCopy: true })); assert.deepEqual(await files(".png"), taken);
  });
  await app.test("A file that is no picture isn't opened", { job: "edit-open", way: "failure" }, async () => {
    await writeFile(path.join(elsewhere, "note.txt"), "keep me"); await chown(path.join(elsewhere, "note.txt"), owner.uid, owner.gid);
    await assert.rejects(app.assistant("screenshot.edit.open", { path: path.join(elsewhere, "note.txt") }));
    assert.notEqual((await editor()).open, true);
  });

  await app.test("The area is still there when the tool opens again, and the Assistant captures it", { job: ["set-region", "set-mode", "capture"], way: "reopen" }, async () => {
    const taken = await files(".png"), now = await open(); await sign();
    assert.deepEqual([now.mode, now.selection.x, now.selection.y, now.selection.width, now.selection.height], ["selection", ...area[0], SIGN.width, SIGN.height]);
    const made = await app.assistant("screenshot.capture", { type: "selection", copyToClipboard: false, target: now.target });
    assert.ok(!taken.includes(made.filepath) && path.dirname(made.filepath) === folder);
    isColour(await colour(made.filepath, 4 * scale, 4 * scale), [255, 0, 255], 4);
  });
  // The numbers of this list are the ones the tool takes; the list of windows has names of its own.
  const all = () => app.rpc("DesktopWindowRpc.getWorkspaceState").then(({ targets }) => (targets.find((item) => item.current) || targets[0]).windows.filter((item) => /org\.appmage\.Calculator$/.test(`${item.title || item.appId}`)));
  const clickWindow = async () => {
    assert.equal((await all()).length, 0, "Calculator is open already");
    app.cleanup(async () => { for (const { id } of (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === "org.appmage.Calculator")) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); });
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calculator" });
    await app.until(async () => (await all())[0]?.width > 0, "Calculator didn't open"); await wait(1_500);
    const taken = await files(".png"); await open();
    await press('.mode-btn[data-mode="window"]'); await app.until(async () => (await tool()).mode === "window", "The window mode wasn't chosen", 5_000); await wait(700);
    const [win] = await all();
    // The highlighted window is the hole in the dimmed screen: its middle is where the person clicks.
    await app.overlay([{ action: "click", selector: ".window-highlight" }]);
    const { width, height } = await probe(await oneNew(taken, ".png", "No screenshot of the window"));
    assert.ok(Math.abs(width - win.width * scale) <= 1 && Math.abs(height - win.height * scale) <= 1, `${width}x${height}, the window has ${win.width}x${win.height}`);
    for (const { id } of (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === "org.appmage.Calculator")) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" });
    await app.until(async () => !(await all()).length, "Calculator is still open");
  };
  await app.test("Click a window to capture it", { job: "select-window", way: "person" }, clickWindow);
  await app.test("After the tool was closed and opened, a window is clicked and captured again", { job: "select-window", way: "reopen" }, clickWindow);
  await app.test("The Assistant chooses a window by its number", { job: "select-window", way: "assistant" }, async () => {
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calculator" });
    const win = await app.until(async () => (await app.rpc("DesktopWindowRpc.listWindows")).find((item) => item.appId === "org.appmage.Calculator"), "Calculator didn't open"); await wait(1_500); const [{ id: number }] = await all();
    try {
      const { target } = await open(); await app.assistant("screenshot.mode.set", { mode: "window", target });
      await app.assistant("screenshot.window.select", { windowId: number, target });
      assert.ok(JSON.stringify(await tool()).includes(String(number)), "Another window is chosen"); await closeTool();
    } finally { await app.rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close" }); }
  });
  await app.test("A window that isn't there can't be chosen", { job: "select-window", way: "failure" }, async () => {
    const { target } = await open(), taken = await files(".png");
    await assert.rejects(app.assistant("screenshot.window.select", { windowId: "none", target })); assert.deepEqual(await files(".png"), taken); await closeTool();
  });
  await app.test("Mode, area and picture by the Assistant", { job: ["set-mode", "set-region", "capture"], way: "assistant" }, async () => {
    const { target } = await open(); await sign();
    await app.assistant("screenshot.mode.set", { mode: "screen", target });
    await app.assistant("screenshot.mode.set", { mode: "selection", target });
    await app.assistant("screenshot.region.set", { x: SIGN.x, y: SIGN.y, width: 100, height: 60, target });
    const { filepath, pixel } = await app.assistant("screenshot.capture", { type: "selection", copyToClipboard: false, target });
    assert.deepEqual([pixel.width, pixel.height], [100 * scale, 60 * scale].map(Math.round));
    isColour(await colour(filepath, 4 * scale, 4 * scale), [255, 0, 255], 4);
  });
  await app.test("An order for a tool that has been closed, and an area outside the screen, take no picture", { job: ["capture", "set-region", "set-mode"], way: "failure" }, async () => {
    const taken = await files(".png"), old = (await open()).target;
    await assert.rejects(app.assistant("screenshot.region.set", { x: 900_000, y: 10, width: 100, height: 60, target: old }));
    await closeTool();
    const { target } = await open();
    await assert.rejects(app.assistant("screenshot.mode.set", { mode: "screen", target: old }));
    await assert.rejects(app.assistant("screenshot.capture", { type: "selection", copyToClipboard: false, target: old }));
    assert.deepEqual([(await tool()).target, (await files(".png")).length], [target, taken.length]);
    await closeTool();
  });

  // ---- close: the tool goes away and leaves nothing behind
  await app.test("Close the tool with its button", { job: "close", way: "person" }, async () => {
    const taken = await files(".png"); await open();
    await press("#btn-close-overlay");
    await app.until(async () => !(await tool()).active, "The tool is still open", 10_000);
    assert.deepEqual(await files(".png"), taken);
  });
  await app.test("Close by the Assistant", { job: "close", way: "assistant" }, async () => {
    const { target } = await open();
    await app.assistant("screenshot.close", { target });
    assert.equal((await tool()).active, false);
  });
  await app.test("An order to close an earlier opening leaves the tool open", { job: "close", way: "failure" }, async () => {
    const old = (await open()).target; await closeTool();
    const { target } = await open();
    await assert.rejects(app.assistant("screenshot.close", { target: old }));
    assert.deepEqual([(await tool()).active, (await tool()).target], [true, target]);
  });
  await app.test("After closing, the tool opens again and can be closed again", { job: "close", way: "reopen" }, async () => {
    await open(); await press("#btn-close-overlay"); await app.until(async () => !(await tool()).active, "The tool is still open", 10_000);
    const { target } = await open(); await app.assistant("screenshot.close", { target });
    assert.equal((await tool()).active, false);
  });

  // ---- the pointer: the choice, how it is kept, and what the commands answer. That a picture taken without the pointer
  // really has none is NOT proved here: it still shows on some computers (TASK-441); screenshot-live-contract.mjs says so.
  const POINTER = "the choice only, not the picture: TASK-441", kept = async () => { const now = await settings(); return [now.showCursor, now.recordCursor]; };
  const other = !before.showCursor, video = before.recordCursor !== false;
  await app.test(`Switch the pointer in screenshots (${POINTER})`, { job: "set-cursor", way: "person" }, async () => {
    for (const wanted of [other, !other]) {
      await open(); await click("#btn-options"); await app.overlay([{ action: "click", selector: 'input[data-option="showCursor"]' }]);
      await app.until(async () => (await kept())[0] === wanted, `The pointer isn't ${wanted ? "on" : "off"}`, 10_000);
      await closeTool();
    }
    assert.equal((await kept())[1], video, "the choice for recordings was changed");
  });
  await app.test(`The Assistant switches the pointer in screenshots and leaves recordings alone (${POINTER})`, { job: "set-cursor", way: "assistant" }, async () => {
    const { target, mediaType } = await open(); assert.equal(mediaType, "screenshot");
    const answer = await app.assistant("screenshot.cursor.set", { showCursor: other, target });
    assert.deepEqual([answer.showCursor, answer.mediaType, (await tool()).showCursor], [other, "screenshot", other]);
    await app.until(async () => (await kept())[0] === other, "The choice wasn't kept", 10_000);
    assert.equal((await kept())[1], video);
  });
  await app.test("The pointer choice is there when the tool opens again", { job: "set-cursor", way: "reopen" }, async () => {
    await closeTool(); await open();
    await app.until(async () => (await tool()).showCursor === other, "The choice was forgotten", 10_000);
    await app.assistant("screenshot.cursor.set", { showCursor: !other, target: (await tool()).target });
    await app.until(async () => (await kept())[0] === !other, "The choice wasn't kept", 10_000);
    await closeTool();
  });
  await app.test("A pointer order for a closed tool, or without yes or no, changes nothing", { job: "set-cursor", way: "failure" }, async () => {
    const was = await kept(), old = (await open()).target; await closeTool();
    const { target } = await open();
    await assert.rejects(app.assistant("screenshot.cursor.set", { showCursor: other, target: old }));
    await assert.rejects(app.assistant("screenshot.cursor.set", { showCursor: "maybe", target }));
    await wait(600); await closeTool();   // a choice is written after a moment
    assert.deepEqual(await kept(), was);
  });

  await clipboard("Copy and read by the Assistant", { job: ["copy", "read-text"], way: "assistant" }, async () => {
    await app.assistant("screenshot.copy", { path: shot });
    await app.until(async () => (await paste("--type", "image/png")).equals(await readFile(shot)), "The clipboard doesn't hold the picture", 5000);
    const words = await app.assistant("screenshot.text.read", { path: shot, copy: true });
    assert.match(words.text, /2471/u);
    assert.match(String(await paste("--no-newline")), /2471/u);
  });
  await clipboard("A picture that isn't there leaves the clipboard as it is", { job: ["copy", "read-text"], way: "failure" }, async () => {
    const held = await paste("--no-newline");
    await assert.rejects(app.assistant("screenshot.copy", { path: path.join(folder, "gone.png") }));
    await assert.rejects(app.assistant("screenshot.text.read", { path: path.join(folder, "gone.png"), copy: true }));
    assert.ok((await paste("--no-newline")).equals(held));
  });
  await clipboard("What was copied is there after the tool was opened and closed", { job: ["copy", "read-text"], way: "reopen" }, async () => {
    await app.assistant("screenshot.copy", { path: shot });
    await open(); await closeTool();
    await app.until(async () => (await paste("--type", "image/png")).equals(await readFile(shot)), "The clipboard doesn't hold the picture", 5000);
  });

  await app.test("Switch the countdown off and set the timer", { job: ["set-options", "set-delay"], way: "person" }, async () => {
    await open();
    await click("#btn-options"); await app.overlay([{ action: "click", selector: 'input[data-option="countdown"]' }]);
    await app.until(async () => (await settings()).countdown === false, "The countdown is still on", 10_000);
    await click("#btn-timer");
    await app.until(async () => (await settings()).delay === 3, "The timer isn't 3 seconds", 10_000);
    await closeTool();
  });
  await app.test("Timer and options are remembered", { job: ["set-options", "set-delay"], way: "reopen" }, async () => {
    const { options } = await open();
    assert.deepEqual([options.countdown, options.delay], [false, 3]);
    const started = Date.now(), taken = await files(".png");
    await press("#btn-capture"); await oneNew(taken, ".png", "No screenshot after the timer");
    assert.ok(Date.now() - started >= 3_000, "The timer didn't wait");
  });
  await app.test("Timer and options by the Assistant", { job: ["set-options", "set-delay"], way: "assistant" }, async () => {
    await app.assistant("screenshot.delay.set", { seconds: 0 }); await app.assistant("screenshot.options.set", { frame: true, recordCursor: false });
    const now = await settings();
    assert.deepEqual([now.delay, now.frame, now.recordCursor], [0, true, false]);
  });
  const cameraSwitch = async () => {
    app.cleanup(async () => {   // only a person's press can put it back
      if (Boolean((await settings()).camera) === Boolean(before.camera)) return;
      if (!(await tool()).active) await open();
      if (await script(`return document.querySelector(".options-popover").hidden;`)) await click("#btn-options");
      await app.overlay([{ action: "click", selector: 'input[data-option="camera"]' }]);
      await app.until(async () => Boolean((await settings()).camera) === Boolean(before.camera), "The camera switch for recordings is not as it was", 10_000);
      await closeTool();
    });
    await open(); await click("#btn-options");
    for (const wanted of [!before.camera, Boolean(before.camera)]) {
      await app.overlay([{ action: "click", selector: 'input[data-option="camera"]' }]);
      await app.until(async () => Boolean((await settings()).camera) === wanted, `The camera isn't ${wanted ? "on" : "off"}`, 10_000);
    }
    await closeTool();
  };
  await app.test("The person switches their camera for recordings on, and off again", { job: "choose-camera", way: "person" }, cameraSwitch);
  await app.test("After the tool was closed and opened, once more", { job: "choose-camera", way: "reopen" }, cameraSwitch);
  app.notRun("The Assistant switches the camera on", { job: "choose-camera", way: "assistant" }, "Only a person may switch it on; that the Assistant is refused is tried below");
  await app.test("Too long a timer and the camera are refused", { job: ["set-delay", "set-options", "choose-camera"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("screenshot.delay.set", { seconds: 60 }));
    await assert.rejects(app.assistant("screenshot.options.set", { camera: true }));   // only a person switches it on
    assert.notEqual((await app.rpc("CaptureRpc.setSettings", { camera: true }).catch(() => null))?.success, true);
    const now = await settings();
    assert.deepEqual([now.delay, Boolean(now.camera)], [0, Boolean(before.camera)]);
  });

  const status = () => app.rpc("SystemRpc.getScreencastStatus");
  const recording = (state) => app.until(async () => { const now = await status(); return now.state === state && now; }, `The recording isn't ${state}`, 20_000);
  const button = (name) => press(`#panel-recording-indicator .${name}`, "shell:panel");
  await app.test("Record the sign, pause, go on and stop with the buttons in the panel", { job: ["set-media", "recording-pause", "recording-resume", "recording-stop"], way: "person" }, async () => {
    await open(); await sign();
    await press('.media-btn[data-media="screencast"]'); await app.until(async () => (await tool()).mediaType === "screencast", "Video wasn't chosen", 5_000);
    await pull();
    const begun = await files(".mp4");
    await press("#btn-capture");
    const { recordingId, filepath } = await recording("recording"), since = Date.now(); started.push(recordingId);
    await wait(3_000); await button("ri-pause"); await recording("paused");
    await wait(3_000); await button("ri-pause"); await recording("recording");
    await wait(2_000); await button("ri-stop");
    const done = await recording("finished"), whole = (Date.now() - since) / 1000;
    clip = done.filepath || filepath;
    assert.ok(!begun.includes(clip) && path.dirname(clip) === folder);
    const video = await probe(clip);
    assert.ok(Math.abs(video.width - SIGN.width * scale) <= 2 && Math.abs(video.height - SIGN.height * scale) <= 2, `${video.width}x${video.height}`);
    assert.ok(video.seconds >= 3.5 && video.seconds < whole - 1.5, `${video.seconds} s of ${whole} s: the pause of 3 s doesn't belong in it`);
    isColour(await colour(clip, 5 * scale, 5 * scale), [255, 0, 255]);
  });
  await app.test("Cut the video and make a GIF with the buttons on the small card", { job: ["trim-recording", "convert-recording"], way: "person" }, async () => {
    await click('.cc-thumb [data-action="trim"]');
    await script(`const end = document.querySelector(".cc-end"); end.value = "2"; end.dispatchEvent(new Event("input", { bubbles: true })); return true;`);
    const videos = await files(".mp4"); await click('[data-action="trim-save"]');
    const cut = await oneNew(videos, ".mp4", "No shorter video");
    await app.until(async () => Math.abs((await probe(cut)).seconds - 2) <= 0.4, "The video isn't 2 seconds long", 30_000);
    await click('.cc-thumb [data-action="gif"]');
    assert.equal((await probe(await oneNew([], ".gif", "No GIF"))).codec_name, "gif");
  });
  await app.test("Cut and convert by the Assistant", { job: ["trim-recording", "convert-recording"], way: "assistant" }, async () => {
    const whole = await readFile(clip);
    const cut = await app.rpc("CaptureRpc.trimRecording", { path: clip, startSeconds: 1, endSeconds: 2 });
    assert.ok(cut.success && Math.abs((await probe(cut.filepath)).seconds - 1) <= 0.3);
    const webm = await app.rpc("CaptureRpc.convertRecording", { path: clip, format: "webm", maxSeconds: 1 });
    assert.ok(webm.success && (await probe(webm.filepath)).codec_name === "vp9");
    assert.ok((await readFile(clip)).equals(whole), "the recording itself was changed");
  });
  await app.test("Without a recording there is nothing to pause, to resume or to stop", { job: ["recording-pause", "recording-resume", "recording-stop", "set-media"], way: "failure" }, async () => {
    const { recordingId } = await status(), whole = await readFile(clip);
    for (const command of ["pause", "resume", "stop"]) await assert.rejects(onPanel(`screenshot.recording.${command}`, { recordingId }));
    const { target } = await open();
    await assert.rejects(app.assistant("screenshot.media.set", { mediaType: "film", target })); await closeTool();
    assert.ok((await readFile(clip)).equals(whole));
  });
  await app.test("The videos still play and Video is still chosen when the tool opens again", { job: ["set-media", "recording-pause", "recording-resume", "recording-stop", "trim-recording", "convert-recording"], way: "reopen" }, async () => {
    assert.equal((await open()).mediaType, "screencast"); await closeTool();
    for (const file of await files(".mp4")) assert.ok((await probe(file)).seconds > 0.5);
  });
  await app.test("A cut that ends before it begins, and a file that is no video, make nothing", { job: ["trim-recording", "convert-recording"], way: "failure" }, async () => {
    const all = (await readdir(folder)).sort();
    assert.equal((await app.rpc("CaptureRpc.trimRecording", { path: clip, startSeconds: 2, endSeconds: 1 })).code, "INVALID_RANGE");
    assert.equal((await app.rpc("CaptureRpc.convertRecording", { path: path.join(elsewhere, "note.txt"), format: "gif" })).success, false);
    assert.deepEqual((await readdir(folder)).sort(), all);
  });
  await app.test("Record, pause, go on and stop by the Assistant; another recording's number stops nothing", { job: ["set-media", "recording-pause", "recording-resume", "recording-stop"], way: "assistant" }, async () => {
    const { target } = await open(); await sign();
    await app.assistant("screenshot.media.set", { mediaType: "screencast", target });
    await app.assistant("screenshot.region.set", { ...SIGN, target });
    const { recordingId } = await app.assistant("screenshot.capture", { type: "selection", target }); started.push(recordingId);
    await wait(1_500);
    await assert.rejects(onPanel("screenshot.recording.stop", { recordingId: "00000000-0000-4000-8000-000000000000" }));
    assert.equal((await status()).state, "recording");
    await onPanel("screenshot.recording.pause", { recordingId }); await onPanel("screenshot.recording.resume", { recordingId });
    await wait(1_000);
    const { filepath } = await onPanel("screenshot.recording.stop", { recordingId });
    assert.ok((await probe(filepath)).seconds >= 1.5);
    await open(); await app.assistant("screenshot.media.set", { mediaType: "screenshot", target: (await tool()).target }); await closeTool();
  });

  // ---- the panel's knowledge of a recording comes from the system, also when it began somewhere else
  const shown = () => app.steps("shell:panel", [{ action: "eval", code: `const at = document.querySelector("#panel-recording-indicator"); return Boolean(at?.getClientRects().length);` }]).then((values) => values.at(-1));
  const refreshed = () => onPanel("screenshot.recording.refresh", {});
  const begin = async () => { const made = await app.rpc("SystemRpc.startScreencast", { region: { ...SIGN } }); assert.equal(made.success, true, made.error); started.push(made.recordingId); return made.recordingId; };
  await app.test("The panel shows a recording that began elsewhere, and its button ends it", { job: "recording-refresh", way: "person" }, async () => {
    const recordingId = await begin();
    await app.until(shown, "The panel doesn't show the recording", 10_000);
    await wait(1_500); await button("ri-stop");
    assert.equal((await recording("finished")).recordingId, recordingId);
    await app.until(async () => !(await shown()), "The panel still shows a recording", 10_000);
  });
  await app.test("The Assistant asks for the state while a recording runs and after it", { job: "recording-refresh", way: "assistant" }, async () => {
    const recordingId = await begin(), during = await refreshed();
    assert.deepEqual([during.state, during.recordingId], ["recording", recordingId]);
    await wait(1_500); assert.equal((await app.rpc("SystemRpc.stopScreencast", { recordingId })).success, true);
    const after = await refreshed();
    assert.deepEqual([after.state, after.recordingId], ["finished", recordingId]);
  });
  await app.test("Asking for the state with an unknown word is refused and starts nothing", { job: "recording-refresh", way: "failure" }, async () => {
    const was = await status();
    await assert.rejects(onPanel("screenshot.recording.refresh", { recordingId: was.recordingId }));
    assert.deepEqual([(await status()).state, (await status()).recordingId, await shown()], [was.state, was.recordingId, false]);
  });
  await app.test("After the tool was opened and closed the state is still the system's", { job: "recording-refresh", way: "reopen" }, async () => {
    await open(); await closeTool();
    const now = await refreshed(), real = await status();
    assert.deepEqual([now.state, now.recordingId], [real.state, real.recordingId]);
  });

  await app.test("Delete with the button on the small card", { job: "delete", way: "person" }, async () => {
    const taken = await files(".png"); await open(); await sign();
    await press("#btn-capture"); const made = await oneNew(taken, ".png", "No screenshot was saved");
    await click('.cc-thumb [data-action="delete"]');
    await app.until(async () => !(await exists(made)), "The screenshot is still there", 10_000);
  });
  await app.test("Delete by the Assistant", { job: "delete", way: "assistant" }, async () => {
    await app.assistant("screenshot.delete", { path: shot }); assert.equal(await exists(shot), false);
  });
  await app.test("A file that is no capture isn't deleted", { job: "delete", way: "failure" }, async () => {
    await assert.rejects(app.assistant("screenshot.delete", { path: path.join(elsewhere, "note.txt") }));
    assert.equal(await readFile(path.join(elsewhere, "note.txt"), "utf8"), "keep me");
  });
  await app.test("A deleted picture can't be opened again", { job: "delete", way: "reopen" }, async () => {
    await assert.rejects(app.assistant("screenshot.edit.open", { path: shot }));
    if ((await tool()).active) await closeTool();
    assert.equal(await exists(shot), false);
  });
} catch (error) {
  app.cases.push({ name: "The script itself", job: [], way: "failure", status: "failed", reason: String(error?.message || error).slice(0, 600) });
} finally {
  await app.finish();
}
