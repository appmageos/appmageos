// Files, what the everyday script leaves out: folders in the tree, tabs, printing, permissions, opening a file, Quick
// Look, the terminal drawer, stopping a copy and emptying the Trash. Everything is checked on the disk or at the part
// of the system that did it. It works in one folder of its own in the person's home; the clipboard is used. The Trash
// is only emptied when nothing but this script's own file lies in it.
// Run: just test-app-script <n> <uid> files/tests/live/more.live.mjs   (a USB stick: disk.live.mjs)
import assert from "node:assert/strict";
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Files", name: "Files" });
const uid = Number(app.uid), EDITOR_APP = "org.appmage.TextEditor";
const LIST = ".ofm-browser";
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
const row = (file) => `[data-path=${JSON.stringify(file)}]`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = (await lstat(home)).gid;
const folder = await mkdtemp(path.join(home, "appmage-live-files-more-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name);
const file = async (name, data) => { await writeFile(at(name), data); await chown(at(name), uid, gid); return at(name); };
const directory = async (name) => { await mkdir(at(name)); await chown(at(name), uid, gid); return at(name); };
const state = async () => { const read = await app.assistant("app.state.read", { id: "files.state" }); return read.value ?? read; };
const listWindows = () => app.rpc("DesktopWindowRpc.listWindows");
const goTo = (where) => app.assistant("files.navigate", { path: where });
const shown = (where) => app.person([{ action: "wait", selector: row(where), state: "visible" }]);
const absent = (where) => app.person([{ action: "wait", selector: row(where), state: "absent" }]);

/** Runs `ask`, waits for the one window it opens and closes it again. */
const opens = async (ask, isIt, what) => {
  const known = new Set((await listWindows()).map((item) => item.id));
  const fresh = async () => (await listWindows()).filter((item) => !known.has(item.id) && isIt(item));
  await ask();
  await app.until(async () => (await fresh()).length === 1, what, 20_000);
  for (const item of await fresh()) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
  await app.until(async () => !(await fresh()).length, "The window did not close");
};
const opensNothing = async (ask) => {
  const ids = async () => (await listWindows()).map((item) => String(item.id)).sort();
  const before = await ids();
  await assert.rejects(ask());
  await app.person([{ action: "sleep", ms: 1500 }]);
  assert.deepEqual(await ids(), before, "no window came up for it");
};

/** Quick Look's commands live in the desktop's overlay, not in the Files window. */
const look = async (command, input = {}) => {
  const found = await app.cli(["ui", "resolve", "--surface", "shell:system_overlay", "--command", command]);
  const files = app.target;
  app.target = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
  try { return await app.assistant(command, input); } finally { app.target = files; }
};

let view = null; // the person's own setting
try {
  const note = await file("note.txt", "First line\n"), inner = await directory("Inner");
  const deep = await file("Inner/deep.txt", "deep\n");

  await app.test("The arrow opens a folder in the tree", { job: "open-folder-in-tree", way: "person" }, async () => {
    await app.openFromLauncher();
    view = (await state()).view;
    await goTo(folder);
    await app.assistant("files.view.set", { mode: "tree" });
    await app.person([{ action: "click", selector: `${row(inner)} button.ofm-tree-expander` }, { action: "wait", selector: row(deep), state: "visible" }]);
  });
  await app.test("The Assistant closes and opens it", { job: "open-folder-in-tree", way: "assistant" }, async () => {
    await app.assistant("files.tree.set-open", { path: inner, open: false });
    await absent(deep);
    await app.assistant("files.tree.set-open", { path: inner, open: true });
    await shown(deep);
  });
  await app.test("A file can't be opened as a folder", { job: "open-folder-in-tree", way: "failure" }, async () => {
    await assert.rejects(app.assistant("files.tree.set-open", { path: note, open: true }));
    await shown(note);
  });

  await app.test("A new tab, and back to the first one", { job: ["open-another-tab", "choose-tab"], way: "assistant" }, async () => {
    const before = await state();
    await app.assistant("app.tab.new");
    const added = await app.until(async () => (await state()).tabs.find((tab) => !before.tabs.some((old) => old.id === tab.id)), "No tab was added");
    await app.assistant("app.tab.select", before.activeTabId);
    assert.equal((await state()).activeTabId, before.activeTabId);
    await app.assistant("files.tab.close", { tabId: added.id });
    assert.deepEqual((await state()).tabs.map((tab) => tab.id), before.tabs.map((tab) => tab.id));
  });
  await app.test("Ctrl+T opens a tab, a click on the first one goes back to it", { job: ["open-another-tab", "choose-tab"], way: "person", again: true }, async () => {
    const before = await state();
    await app.person([{ action: "key", selector: LIST, key: "t", ctrl: true }]);
    const added = await app.until(async () => (await state()).tabs.find((tab) => !before.tabs.some((old) => old.id === tab.id)), "No tab was added");
    await app.person([{ action: "click", selector: `.oas-tab[data-tab-id=${JSON.stringify(before.activeTabId)}]` }]);
    await app.until(async () => (await state()).activeTabId === before.activeTabId, "The click did not choose the tab");
    await app.assistant("files.tab.close", { tabId: added.id });
  });
  await app.test("A tab that isn't there is not chosen", { job: ["open-another-tab", "choose-tab"], way: "failure" }, async () => {
    const before = await state();
    await assert.rejects(app.assistant("app.tab.select", "never-made"));
    assert.equal((await state()).activeTabId, before.activeTabId);
  });

  const isPrint = (item) => item.appId !== app.appId;
  await app.test("The Assistant opens the print window", { job: "print-files", way: "assistant" }, () =>
    opens(() => app.assistant("files.entry.print", { paths: [note] }), isPrint, "No print window came"));
  await app.test("Print in a file's menu opens the print window", { job: "print-files", way: "person", again: true }, () => opens(async () => {
    await app.person([{ action: "contextmenu", selector: row(note) }]);
    await app.overlay([{ action: "click", selector: ".os-context-menu [data-i18n^=Print]", timeout: 10_000 }]);
  }, isPrint, "No print window came"));
  await app.test("A folder is not printed", { job: "print-files", way: "failure" }, () =>
    opensNothing(() => app.assistant("files.entry.print", { paths: [inner] })));

  const mode = async (where) => ((await lstat(where)).mode & 0o777).toString(8);
  await app.test("Permissions are changed and read", { job: ["change-permissions", "read-details"], way: "assistant" }, async () => {
    await app.rpc("FileManagerRpc.changePermissions", { filePath: note, mode: "640" });
    assert.equal(await mode(note), "640");
    assert.match(JSON.stringify(await app.rpc("FileManagerRpc.getFileMetadata", { filePath: note })), /640|rw-r-----/u);
    await app.rpc("FileManagerRpc.changePermissions", { filePath: note, mode: "644" });
  });
  await app.test("Properties shows the permissions, and a number typed there changes them", { job: ["change-permissions", "read-details"], way: "person" }, async () => {
    const { panels } = await state(), octal = ".ofm-prop-octal";
    await app.assistant("files.panels.set", { preview: true, rightTab: "properties" });
    try {
      const [, , before] = await app.person([{ action: "click", selector: row(note) }, { action: "wait", selector: octal, state: "visible" }, { action: "eval", code: `return document.querySelector("${octal}").value;` }]);
      assert.equal(before, "644");
      await app.person([{ action: "type", selector: octal, value: "600" }, { action: "key", selector: octal, key: "Enter" }]);
      await app.until(async () => (await mode(note)) === "600", "The permissions did not change", 10_000);
      await app.rpc("FileManagerRpc.changePermissions", { filePath: note, mode: "644" });
    } finally { await app.assistant("files.panels.set", { preview: panels.preview, rightTab: panels.rightTab }); }
  });
  await app.test("Permissions that make no sense change nothing", { job: ["change-permissions", "read-details"], way: "failure" }, async () => {
    await assert.rejects(app.rpc("FileManagerRpc.changePermissions", { filePath: note, mode: "999" }));
    assert.equal(await mode(note), "644");
    await assert.rejects(app.rpc("FileManagerRpc.getFileMetadata", { filePath: at("gone.txt") }));
  });

  const isEditor = (item) => item.appId === EDITOR_APP && String(item.title).includes("note.txt");
  await app.test("The Assistant opens a file in its app", { job: "open-file", way: "assistant" }, () =>
    opens(() => app.rpc("DesktopAppRegistryRpc.openFile", { filePath: note }), isEditor, "Text Editor did not open the file"));
  await app.test("Enter opens the chosen file in its app", { job: "open-file", way: "person", again: true }, () =>
    opens(() => app.person([{ action: "click", selector: row(note) }, { action: "key", selector: LIST, key: "Enter" }]), isEditor, "Text Editor did not open the file"));
  await app.test("A file that is gone opens nothing", { job: "open-file", way: "failure" }, () =>
    opensNothing(() => app.rpc("DesktopAppRegistryRpc.openFile", { filePath: at("gone.txt") })));

  const QUICK = ["quick-look-open", "quick-look-step", "quick-look-close"];
  await app.test("Quick Look by the Assistant: open, next, close", { job: QUICK, way: "assistant" }, async () => {
    assert.equal((await look("files.quicklook.open", { paths: [note, deep] })).path, note);
    await app.overlay([{ action: "wait", selector: ".oql-card", state: "visible" }]);
    assert.equal((await look("files.quicklook.go", { direction: "next" })).path, deep);
    await look("files.quicklook.close");
    await app.overlay([{ action: "wait", selector: ".oql-card", state: "absent" }]);
  });
  // The test tool makes a click of the key " "; Files knows Space by its code too.
  await app.test("Space previews a file, the arrow goes on, Escape closes", { job: QUICK, way: "person", again: true }, async () => {
    await app.person([{ action: "click", selector: row(note) }, { action: "key", selector: LIST, key: "Spacebar", code: "Space" }]);
    await app.overlay([
      { action: "wait", selector: ".oql-card", state: "visible" },
      { action: "key", selector: ".oql-card", key: "ArrowRight" }, { action: "key", selector: ".oql-card", key: "Escape" },
      { action: "wait", selector: ".oql-card", state: "absent" },
    ]);
  });
  await app.test("Closed, there is no next file", { job: QUICK, way: "failure" }, async () => {
    await assert.rejects(look("files.quicklook.go", { direction: "next" }));
    await assert.rejects(look("files.quicklook.open", { paths: ["note.txt"] }));
    assert.equal((await look("files.quicklook.close")).alreadyClosed, true);
  });

  await app.test("The text of a picture is copied", { job: "quick-look-copy-text", way: "assistant" }, async () => {
    // A picture made here, so that nothing of the person's screen is read.
    const [drawn] = await app.person([{ action: "eval", code: 'const c = document.createElement("canvas"); c.width = 900; c.height = 260; const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 900, 260); g.fillStyle = "#000"; g.font = "90px sans-serif"; g.fillText("Invoice 4711", 60, 160); return c.toDataURL("image/png");' }]);
    const picture = await file("bill.png", Buffer.from(String(drawn).split(",")[1], "base64"));
    await look("files.quicklook.open", { paths: [picture] });
    assert.match((await look("files.quicklook.text.copy")).text, /4711/u);
    assert.match(JSON.stringify(await app.rpc("ClipboardRpc.read")), /4711/u);
    await look("files.quicklook.close");
  });
  await app.test("The button in Quick Look copies the text of a picture", { job: "quick-look-copy-text", way: "person", again: true }, async () => {
    await app.rpc("ClipboardRpc.write", { text: "before" });
    await goTo(folder); // after tabs were opened and closed a new file may not show by itself
    await app.person([{ action: "click", selector: row(at("bill.png")) }, { action: "key", selector: LIST, key: "Spacebar", code: "Space" }]);
    await app.overlay([{ action: "wait", selector: '.oql-btn[data-act="text"]', state: "visible", timeout: 10_000 }, { action: "click", selector: '.oql-btn[data-act="text"]' }]);
    await app.until(async () => /4711/u.test(JSON.stringify(await app.rpc("ClipboardRpc.read"))), "The text is not on the clipboard", 30_000);
    await app.overlay([{ action: "click", selector: '.oql-btn[data-act="close"]' }, { action: "wait", selector: ".oql-card", state: "absent" }]);
  });
  await app.test("A text file has no picture to read", { job: "quick-look-copy-text", way: "failure" }, async () => {
    await look("files.quicklook.open", { paths: [note] });
    await assert.rejects(look("files.quicklook.text.copy"));
    await look("files.quicklook.close");
  });

  await app.test("The Assistant types into the drawer and reads it", { job: ["type-in-drawer", "read-drawer"], way: "assistant" }, async () => {
    const wasOpen = (await state()).terminal.open; // a drawer left open is still open in a new window
    if (wasOpen) await app.assistant("files.terminal.set-open", { open: false });
    const { sessionIds: [sessionId] } = await app.assistant("files.terminal.set-open", { open: true });
    try {
      await app.rpc("TerminalRpc.writeInput", { sessionId, data: `printf '%s' typed > '${at("typed.txt")}'; echo $((40 + 2))-done\n` }); // a shell that was there before is in a folder of its own
      await app.until(async () => (await readFile(at("typed.txt"), "utf8")) === "typed", "The shell did not run what was typed", 15_000);
      await app.until(async () => /42-done/u.test(JSON.stringify(await app.rpc("TerminalRpc.readOutputSnapshot", { sessionId }))), "The output could not be read", 15_000);
    } finally { await app.assistant("files.terminal.set-open", { open: false }); if (wasOpen) app.whileOpen(() => app.assistant("files.terminal.set-open", { open: true })); }
  });
  await app.test("A shell that isn't there gets nothing", { job: ["type-in-drawer", "read-drawer"], way: "failure" }, async () => {
    const sessionId = "00000000-0000-4000-8000-000000000000";
    await assert.rejects(app.rpc("TerminalRpc.writeInput", { sessionId, data: "true\n" }));
    await assert.rejects(app.rpc("TerminalRpc.readOutputSnapshot", { sessionId }));
  });

  // Many small files: the copy is still going on when it is stopped.
  const MANY = 6000, many = await directory("Many");
  for (let n = 0; n < MANY; n++) await file(`Many/${n}.txt`, `${n}\n`);
  const copying = async (name) => {
    const target = await directory(name);
    const { taskId } = await app.rpc("FileManagerRpc.copyOrMove", { sourcePaths: [many], targetDirectory: target, isMove: false });
    return { target, taskId };
  };
  const stopped = async ({ target, taskId }) => {
    const task = await app.until(async () => (await app.rpc("TaskRunnerRpc.listTasks")).find((item) => item.id === taskId && ["completed", "failed", "cancelled"].includes(item.status)), "The copy did not end", 60_000);
    assert.equal(task.status, "cancelled");
    assert.equal((await readdir(many)).length, MANY, "the originals are all there");
    assert.deepEqual(await readdir(target), [], "nothing half done stays behind");
  };
  await app.test("The Assistant stops a copy", { job: "cancel-file-task", way: "assistant" }, async () => {
    const copy = await copying("Copy 1");
    await app.assistant("files.task.cancel", { taskId: copy.taskId });
    await stopped(copy);
  });
  await app.test("Cancel in the bar at the bottom stops a copy", { job: "cancel-file-task", way: "person", again: true }, async () => {
    const copy = await copying(`Copy ${Date.now()}`);
    await app.person([{ action: "wait", selector: ".ofm-status-cancel", state: "enabled", timeout: 10_000 }, { action: "click", selector: ".ofm-status-cancel" }]);
    await stopped(copy);
  });
  await app.test("A task that isn't there is not stopped", { job: "cancel-file-task", way: "failure" }, () =>
    assert.rejects(app.assistant("files.task.cancel", { taskId: "never-made" })));

  await app.again(async () => { await goTo(folder); await shown(note); });

  // The button for it is for people only: no script may press it, so this job has no person's case.
  app.notRun("The person empties the Trash", { job: "empty-trash", way: "person" }, "No script may press this button");
  const trash = path.join(home, ".local/share/Trash/files");
  let emptied = null;
  const lying = async () => (await readdir(trash).catch((error) => { if (error.code === "ENOENT") return []; throw error; })).filter((name) => name !== ".gitkeep").sort(); // accounts made by 0.3 and before have that one
  if ((await lying()).length) app.notRun("The Assistant empties the Trash", { job: "empty-trash", way: "assistant" }, "Something of the person lies in the Trash");
  else await app.test("The Assistant empties the Trash", { job: "empty-trash", way: "assistant" }, async () => {
    await app.assistant("files.entry.trash", { paths: [await file("away.txt", "away\n")] });
    const inIt = await lying();
    assert.ok(inIt.length === 1 && inIt[0].startsWith("away"), "only our own file lies in the Trash");
    await app.rpc("FileManagerRpc.emptyTrash");
    assert.deepEqual(await lying(), []);
    [emptied] = inIt;
    assert.equal(await exists(note), true, "what is not in the Trash stays");
  });
  if (emptied) await app.test("What was in the emptied Trash can't be brought back", { job: "empty-trash", way: "failure" }, async () => {
    const { results: [result] } = await app.rpc("FileManagerRpc.restorePaths", { paths: [path.join(trash, emptied)] });
    assert.deepEqual([result.restored, result.code], [false, "SOURCE_MISSING"]);
    assert.equal(await exists(at("away.txt")), false);
  });

  // Our own folder without the right to write, open in the tab. Should the check fail, only our own small files move.
  const locked = await directory("Locked"), kept = await file("Locked/kept.txt", "kept\n"), free = await file("free.txt", "free\n");
  await chmod(locked, 0o555);
  await app.test("With a read-only folder open the Assistant still works on files elsewhere", { job: ["create-entry", "copy-or-move"], way: "assistant" }, async () => {
    await goTo(locked);
    await shown(kept);
    await app.assistant("files.entry.create", { kind: "file", name: "made.txt", parentPath: folder });
    await app.assistant("files.entry.transfer", { paths: [at("made.txt")], targetDirectory: inner, move: true });
    assert.deepEqual([await exists(at("made.txt")), await exists(path.join(inner, "made.txt"))], [false, true]);
  });
  await app.test("Moving out of a read-only folder is refused as a whole and says which folder it is", { job: "copy-or-move", way: "failure" }, async () => {
    await goTo(folder);
    await assert.rejects(app.assistant("files.entry.transfer", { paths: [free, kept], targetDirectory: inner, move: true }), (error) => /Locked" is read-only/u.test(error.message));
    assert.deepEqual([await exists(free), await exists(kept), await exists(path.join(inner, "free.txt"))], [true, true, false]);
  });
  await chmod(locked, 0o755);

  await app.test("After closing and opening again the files are as they were left", { job: ["open-folder-in-tree", "change-permissions", "type-in-drawer"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await goTo(folder);
    await shown(note);
    assert.equal(await mode(note), "644");
    assert.equal(await readFile(at("typed.txt"), "utf8"), "typed");
  });
} finally {
  if (view && app.target) await app.assistant("files.view.set", { mode: view }).catch((error) => app.cleanup(() => { throw error; }));
  await app.finish();
}
