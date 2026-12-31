// Files, the everyday jobs as a person does them: new folder, rename, copy and paste, Trash and back.
// Each job is also done the Assistant's way, has one failure case and is checked on the disk, not in the
// window. Everything happens in one folder of its own in the person's home; the clipboard is used.
// Run: just test-apps-live --instance <n> --app org.appmage.Files
import assert from "node:assert/strict";
import { chown, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Files", name: "Files" });
const uid = Number(app.uid);
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
const row = (file) => `[data-path=${JSON.stringify(file)}]`;
const LIST = ".ofm-browser";
const EDITOR = ".ofm-inline-editor-input";
const EDITOR_APP = "org.appmage.TextEditor";

const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = (await lstat(home)).gid;
const folder = await mkdtemp(path.join(home, "appmage-live-files-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const trash = path.join(home, ".local/share/Trash");
/** What lies in the Trash. An entry of the person whose note can't be read is not ours: it is left alone. */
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
// Only what came out of our own folder leaves the Trash again, whatever name it got there.
app.cleanup(async () => {
  for (const item of await trashed()) if (item.from.startsWith(`${folder}/`)) {
    await rm(item.file, { recursive: true, force: true });
    await rm(item.info, { force: true });
  }
});
const file = async (name, text) => { const at = path.join(folder, name); await writeFile(at, text); await chown(at, uid, gid); return at; };
const at = (name) => path.join(folder, name);
/** The address bar, as a person uses it: double-click beside the path, type, Enter. */
const goTo = async (where, shows) => {
  await app.person([
    { action: "doubleclick", selector: ".ofm-breadcrumbs", at: [-20, 14] },
    { action: "wait", selector: ".ofm-address-input", state: "visible" },
    { action: "sleep", ms: 100 },
    { action: "type", selector: ".ofm-address-input", value: where },
    { action: "key", selector: ".ofm-address-input", key: "Enter" },
    ...(shows ? [{ action: "wait", selector: row(shows), state: "visible" }] : [{ action: "sleep", ms: 500 }]),
  ]);
};
const refresh = (shows) => app.person([{ action: "key", selector: LIST, key: "r", ctrl: true }, { action: "wait", selector: row(shows), state: "visible" }]);
const rename = async (from, name) => {
  await app.person([
    { action: "click", selector: row(from) }, { action: "key", selector: LIST, key: "F2" },
    { action: "wait", selector: EDITOR, state: "visible" }, { action: "type", selector: EDITOR, value: name },
    { action: "key", selector: EDITOR, key: "Enter" },
  ]);
};
const newFolder = async (name) => {
  await app.person([{ action: "contextmenu", selector: LIST }]);
  await app.overlay([{ action: "wait", selector: '[data-command-id="folder_new"]', state: "visible" }, { action: "click", selector: '[data-command-id="folder_new"]' }]);
  await app.person([{ action: "wait", selector: EDITOR, state: "visible" }, { action: "type", selector: EDITOR, value: name }, { action: "key", selector: EDITOR, key: "Enter" }]);
};
const isFolder = async (where) => { const info = await lstat(where); assert.ok(info.isDirectory(), `${where} is no folder`); assert.equal(info.uid, uid, "it belongs to the person"); return info.mode; };

try {
  const letter = await file("letter.txt", "Dear Anna\n");

  await app.test("New folder from the right-click menu", { job: "create-entry", way: "person" }, async () => {
    await app.openFromLauncher();
    // Large, so that the middle of the list is empty: in a small window with the terminal open a folder lies there.
    const window = (await app.windows())[0];
    if (!window.maximized) {
      await app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "maximize" });
      app.whileOpen(() => app.rpc("DesktopWindowRpc.performAction", { id: window.id, action: "unmaximize" }));
      await app.until(async () => (await app.windows())[0]?.maximized, "Files did not become large");
    }
    await goTo(folder, letter);
    await newFolder("Bills");
    await app.until(() => exists(at("Bills")), "The new folder is not on the disk");
    await isFolder(at("Bills"));
  });
  await app.test("New folder by the Assistant is the same", { job: "create-entry", way: "assistant" }, async () => {
    await app.assistant("files.entry.create", { kind: "folder", name: "Bills by Assistant", parentPath: folder });
    assert.equal(await isFolder(at("Bills by Assistant")), await isFolder(at("Bills")), "both folders have the same rights");
  });
  await app.test("A folder name that exists already changes nothing", { job: "create-entry", way: "failure" }, async () => {
    const before = (await readdir(folder)).sort();
    await writeFile(at("Bills/kept.txt"), "kept");
    await newFolder("Bills");
    // The window says so, and waits for OK.
    await app.overlay([{ action: "wait", selector: ".oud-actions button", state: "visible" }, { action: "click", selector: ".oud-actions button" }, { action: "wait", selector: ".oud-actions button", state: "absent" }]);
    assert.deepEqual((await readdir(folder)).sort(), before);
    assert.equal(await readFile(at("Bills/kept.txt"), "utf8"), "kept");
    await app.person([{ action: "wait", selector: EDITOR, state: "absent" }]);
  });

  await app.test("Rename with F2", { job: "rename-entry", way: "person" }, async () => {
    await rename(letter, "letter to Anna.txt");
    await app.until(() => exists(at("letter to Anna.txt")), "The new name is not on the disk");
    assert.equal(await exists(letter), false, "the old name is gone");
    assert.equal(await readFile(at("letter to Anna.txt"), "utf8"), "Dear Anna\n");
  });
  await app.test("Rename by the Assistant gives the same", { job: "rename-entry", way: "assistant" }, async () => {
    await app.assistant("files.entry.rename", { path: at("letter to Anna.txt"), newName: "letter.txt" });
    assert.equal(await exists(at("letter to Anna.txt")), false);
    assert.equal(await readFile(letter, "utf8"), "Dear Anna\n");
  });
  await app.test("Rename to a name that is taken asks, and Cancel keeps both", { job: "rename-entry", way: "failure" }, async () => {
    const other = await file("other.txt", "Other\n");
    await refresh(other);
    await rename(other, "letter.txt");
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([{ action: "wait", selector: EDITOR, state: "absent" }]);
    assert.equal(await readFile(letter, "utf8"), "Dear Anna\n");
    assert.equal(await readFile(other, "utf8"), "Other\n");
  });

  await app.test("Copy and paste into another folder", { job: "copy-or-move", way: "person" }, async () => {
    await app.person([{ action: "click", selector: row(letter) }, { action: "key", selector: LIST, key: "c", ctrl: true }, { action: "sleep", ms: 500 }]);
    await goTo(at("Bills"), at("Bills/kept.txt"));
    await app.person([{ action: "key", selector: LIST, key: "v", ctrl: true }, { action: "wait", selector: row(at("Bills/letter.txt")), state: "visible", timeout: 20_000 }]);
    assert.equal(await readFile(at("Bills/letter.txt"), "utf8"), "Dear Anna\n");
    assert.equal(await readFile(letter, "utf8"), "Dear Anna\n", "the original is still there");
  });
  await app.test("Copy by the Assistant gives the same", { job: "copy-or-move", way: "assistant" }, async () => {
    await app.assistant("files.entry.transfer", { paths: [letter], targetDirectory: at("Bills by Assistant"), move: false });
    assert.equal(await readFile(at("Bills by Assistant/letter.txt"), "utf8"), await readFile(at("Bills/letter.txt"), "utf8"));
    assert.ok(await exists(letter));
  });
  await app.test("Pasting over a changed file asks, and Cancel keeps it", { job: "copy-or-move", way: "failure" }, async () => {
    await writeFile(at("Bills/letter.txt"), "Changed by hand\n");
    await app.person([{ action: "key", selector: LIST, key: "v", ctrl: true }]);
    await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="cancel"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="cancel"]' }]);
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.equal(await readFile(at("Bills/letter.txt"), "utf8"), "Changed by hand\n");
  });

  const inTrash = async (where) => (await trashed()).find((item) => item.from === where)?.file ?? null;
  await app.test("Delete moves to the Trash and keeps the content", { job: "trash-entries", way: "person" }, async () => {
    await goTo(folder, letter);
    await app.person([{ action: "click", selector: row(letter) }, { action: "key", selector: LIST, key: "Delete" }]);
    await app.until(async () => !(await exists(letter)), "The file is still in its folder");
    assert.equal(await readFile(await app.until(() => inTrash(letter), "The file is not in the Trash"), "utf8"), "Dear Anna\n");
  });
  await app.test("Ctrl+Z brings it back from the Trash", { job: "restore-from-trash", way: "person" }, async () => {
    assert.ok(await inTrash(letter), "it must be in the Trash first");
    await app.person([{ action: "key", selector: LIST, key: "z", ctrl: true }]);
    await app.until(() => exists(letter), "The file did not come back");
    assert.equal(await readFile(letter, "utf8"), "Dear Anna\n");
    await app.until(async () => !(await inTrash(letter)), "Something of it stays in the Trash", 5_000);
  });
  await app.test("Trash by the Assistant gives the same", { job: "trash-entries", way: "assistant" }, async () => {
    await app.assistant("files.entry.trash", { paths: [letter] });
    assert.equal(await exists(letter), false);
    assert.equal(await readFile(await inTrash(letter), "utf8"), "Dear Anna\n");
  });
  await app.test("Restore by the Assistant gives the same", { job: "restore-from-trash", way: "assistant" }, async () => {
    await app.assistant("files.entry.restore", { paths: [await inTrash(letter)] });
    assert.equal(await readFile(letter, "utf8"), "Dear Anna\n");
    assert.equal(await inTrash(letter), null);
  });
  // Never a protected folder here: if its protection were broken, this script would do the damage. The host test
  // files-pass-safety.test.js tries those in a home folder made for it.
  await app.test("A file that isn't there is refused, and nothing beside it goes to the Trash", { job: "trash-entries", way: "failure" }, async () => {
    const before = (await readdir(folder)).sort();
    await assert.rejects(app.assistant("files.entry.trash", { paths: [letter, at("never made.txt")] }));
    assert.deepEqual((await readdir(folder)).sort(), before);
    assert.equal(await inTrash(letter), null);
  });
  await app.test("Restoring where a new file stands replaces nothing", { job: "restore-from-trash", way: "failure" }, async () => {
    await app.assistant("files.entry.trash", { paths: [letter] });
    await file("letter.txt", "A new letter\n");
    await assert.rejects(app.assistant("files.entry.restore", { paths: [await inTrash(letter)] }));
    assert.equal(await readFile(letter, "utf8"), "A new letter\n");
    assert.ok(await inTrash(letter), "the old one is still in the Trash");
  });

  // "Open With" once worked only now and then: the pointer opened the list and the click on the entry closed it again.
  const editors = async (shows) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === EDITOR_APP && String(item.title).includes(path.basename(shows)));
  const closeEditors = async (shows) => {
    for (const item of await editors(shows)) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
    await app.until(async () => !(await editors(shows)).length, "Text Editor did not close");
  };
  const openWith = async (shows) => {
    await app.person([{ action: "contextmenu", selector: row(shows) }]);
    await app.overlay([
      { action: "wait", selector: ".menu-item-submenu", state: "visible" },
      { action: "hover", selector: ".menu-item-submenu" },
      { action: "click", selector: ".menu-item-submenu" },
      { action: "wait", selector: `[data-command-id="openwith_${EDITOR_APP}"]`, state: "visible" },
      { action: "click", selector: `[data-command-id="openwith_${EDITOR_APP}"]` },
    ]);
    await app.until(async () => (await editors(shows)).length === 1, "Text Editor did not open the file");
  };
  await app.test("Open With opens the file in the app that was chosen, five times out of five", { job: "open-with", way: "person" }, async () => {
    await goTo(folder, letter);
    for (let time = 0; time < 5; time++) { await openWith(letter); await closeEditors(letter); }
  });
  await app.test("The Assistant opens a file with an app too", { job: "open-with", way: "assistant" }, async () => {
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: EDITOR_APP, filePath: letter });
    await app.until(async () => (await editors(letter)).length === 1, "Text Editor did not open the file");
    await closeEditors(letter);
  });
  await app.test("A file that is gone is not opened", { job: "open-with", way: "failure" }, async () => {
    const open = async () => (await app.rpc("DesktopWindowRpc.listWindows")).map((item) => String(item.id)).sort();
    const before = await open();
    await assert.rejects(app.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: at("gone.txt") }));
    await assert.rejects(app.rpc("DesktopAppRegistryRpc.openFile", { filePath: at("gone.txt") }));
    await app.person([{ action: "sleep", ms: 1500 }]);
    assert.deepEqual(await open(), before, "no window came up for it");
  });

  await app.test("After closing and opening again all of it is still so", { job: ["create-entry", "rename-entry", "copy-or-move", "trash-entries", "restore-from-trash", "open-with"], way: "reopen" }, async () => {
    await goTo(folder, at("other.txt"));
    await rename(at("other.txt"), "renamed.txt");
    await app.until(() => exists(at("renamed.txt")), "The new name is not on the disk");
    const back = await file("back.txt", "Back again\n");
    await app.assistant("files.entry.trash", { paths: [back] });
    await app.assistant("files.entry.restore", { paths: [await inTrash(back)] });
    await app.close();
    await app.openFromLauncher();
    await goTo(folder, at("Bills"));
    await app.person([letter, at("renamed.txt"), back].map((shown) => ({ action: "wait", selector: row(shown), state: "visible" })));
    await app.person([{ action: "wait", selector: row(at("other.txt")), state: "absent" }]);
    assert.equal(await readFile(await inTrash(letter), "utf8"), "Dear Anna\n", "the old letter is still in the Trash");
    await openWith(letter);
    await closeEditors(letter);
    await goTo(at("Bills"), at("Bills/letter.txt"));
    assert.equal(await readFile(at("Bills/letter.txt"), "utf8"), "Changed by hand\n");
  });
  if (app.target) await goTo(home); // the folder that Files opens next time must exist
} finally {
  await app.finish();
}
