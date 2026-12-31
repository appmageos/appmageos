// The desktop's own files: New folder, rename, copy, cut and paste. Its menu offered only Open and Move to Trash.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { seenFiles } from "../../system-ui-server/src/client/core/copiedFiles.js";
import { DesktopFiles, freeName, isCopyName } from "../src/client/DesktopFiles.js";

const store = new Map();
globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };

/** The system clipboard: what was copied last, here or in another program. */
let board = null;
const copied = (paths, cut = false) => { board = { paths, cut }; };

/** A canvas over a file service with NAMES on the desktop; ANSWERS overrides a method (an Error is thrown). */
function desktop(names = [], answers = {}, confirm = true, folder = "/home/a/Desktop") {
  store.clear();
  board = null;
  const calls = [], dialogs = [], questions = [];
  const canvas = { layout: { positions: {}, fileWorkspaces: {}, groups: [] }, currentWorkspaceKey: "1,0", saves: 0, draws: 0,
    t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_m, name) => values[name]), log: { warn() {} },
    saveLayout() { this.saves += 1; }, async rerender() { this.draws += 1; },
    alertDialog: async (text) => { dialogs.push(text); }, confirmDialog: async (text) => { questions.push(text); return confirm; },
    rpc: async (method, params) => {
      calls.push([method.split(".")[1], params]);
      const answer = answers[method.split(".")[1]];
      if (answer instanceof Error) throw answer;
      if (answer) return answer;
      if (method === "ClipboardRpc.write") { copied(params.filePaths, params.cut); return { ok: true }; }
      if (method === "ClipboardRpc.read") return { ok: true, kind: board ? "files" : "text", paths: board?.paths || [], cut: board?.cut === true };
      if (method.endsWith("listDirectory")) return { files: names.map((name) => ({ name })) };
      if (method.endsWith("createDirectory")) return { success: true, path: `${folder}/${params.name}` };
      return method.endsWith("getUserDirectories") ? { home: "/home/a", desktop: folder } : { success: true };
    } };
  return { files: new DesktopFiles(canvas), canvas, dialogs, questions, sent: (name) => calls.filter(([method]) => method === name).map(([, params]) => params) };
}

test("a new folder has a free name, lies where the menu was opened, on this workspace, and can be named at once", async () => {
  assert.equal(freeName("New Folder", new Set(["New Folder", "New Folder 2"])), "New Folder 3");
  const { files, canvas, sent } = desktop(["New Folder"]);
  await files.newFolder({ x: 203, y: 101 });
  assert.deepEqual(sent("createDirectory"), [{ parentPath: "/home/a/Desktop", name: "New Folder 2" }]);
  const made = "/home/a/Desktop/New Folder 2";
  assert.deepEqual([canvas.layout.fileWorkspaces[made], canvas.layout.positions[made], files.editing.path], ["1,0", { x: 200, y: 104 }, made]);
  const broken = desktop([], { createDirectory: new Error("ENOSPC: raw") });
  await broken.files.newFolder();
  assert.deepEqual(broken.dialogs, ["Nothing was changed. Try again in a moment."]);
});

test("a rename keeps the icon's place, workspace and group; a taken or impossible name is said and can be changed", async () => {
  const from = "/home/a/Desktop/a.txt", to = "/home/a/Desktop/b.txt";
  const { files, canvas, sent } = desktop(["a.txt"]);
  Object.assign(canvas.layout, { positions: { [from]: { x: 8, y: 8 } }, fileWorkspaces: { [from]: "1,0" }, groups: [{ items: [from] }] });
  await files.rename({ path: from }, "a.txt"); await files.rename({ path: from }, "");
  assert.equal(sent("renameOrMove").length, 0);
  await files.rename({ path: from }, "b.txt");
  assert.deepEqual(sent("renameOrMove"), [{ sourcePath: from, targetPath: to, onConflict: "refuse" }]);
  assert.deepEqual(canvas.layout, { positions: { [to]: { x: 8, y: 8 } }, fileWorkspaces: { [to]: "1,0" }, groups: [{ items: [to] }] });
  const taken = desktop([], { renameOrMove: Object.assign(new Error("raw"), { code: "TARGET_EXISTS" }) });
  await taken.files.rename({ path: from }, "b.txt");
  assert.match(taken.dialogs[0], /already exists/u);
  assert.deepEqual([taken.files.editing.path, taken.files.editing.value], [from, "b.txt"], "the typed name is still there");
  await taken.files.rename({ path: from }, "../x");
  assert.match(taken.dialogs[1], /can't contain/u);
  assert.equal(taken.sent("renameOrMove").length, 1);
});

test("files copied in Files are pasted on the desktop, and the other way round; only what was asked about is replaced", async () => {
  const { files, sent, questions, canvas } = desktop(["old.txt"]);
  await files.copy("/home/a/Desktop/old.txt", true);
  assert.deepEqual(board, { cut: true, paths: ["/home/a/Desktop/old.txt"] });
  await files.paste();
  assert.equal(sent("copyOrMove").length, 0, "cut and pasted where it is");
  copied(["/home/a/Docs/old.txt", "/home/a/Docs/new.txt"], true);
  await files.paste();
  assert.match(questions[0], /"old\.txt" already exists/u);
  assert.deepEqual(sent("copyOrMove"), [
    { sourcePaths: ["/home/a/Docs/new.txt"], targetDirectory: "/home/a/Desktop", isMove: true, onConflict: "refuse" },
    { sourcePaths: ["/home/a/Docs/old.txt"], targetDirectory: "/home/a/Desktop", isMove: true, onConflict: "replace" }]);
  assert.equal(canvas.layout.fileWorkspaces["/home/a/Desktop/new.txt"], "1,0", "seen on the workspace it was pasted on");
});

test("No to the question changes nothing, and a second copy on the desktop is made without a question", async () => {
  const no = desktop(["old.txt"], {}, false);
  copied(["/x/old.txt"], true);
  await no.files.paste();
  assert.deepEqual([no.sent("copyOrMove").length, no.canvas.saves, seenFiles()?.paths.length], [0, 0, 1]);
  const twice = desktop(["old.txt"]);
  twice.files.copy("/home/a/Desktop/old.txt"); await twice.files.paste();
  assert.deepEqual([twice.questions.length, twice.sent("copyOrMove")[0].onConflict], [0, "refuse"]);
});

test("a clipboard that does not take the files, or cannot be read, is said; nothing looks copied", async () => {
  const { files, dialogs, sent } = desktop([], { write: { ok: false, code: "CLIPBOARD_WRITE_FAILED" }, read: { ok: false, code: "CLIPBOARD_READ_FAILED" } });
  await files.copy("/home/a/Desktop/a.txt", true);
  assert.deepEqual([dialogs, seenFiles()], [["The clipboard did not take the files. Try again."], null]);
  await files.paste();
  assert.deepEqual([dialogs.length, sent("copyOrMove").length], [2, 0]);
});

test("a file that could not go to the Trash is said", async () => {
  const { files, dialogs } = desktop([], { trashPaths: { success: false, results: [{ path: "/home/a/Desktop/a.txt", trashed: false, code: "EACCES" }] } });
  await files.trash("/home/a/Desktop/a.txt");
  assert.match(dialogs[0], /"a\.txt" was not moved/u);
});

test("keys on an icon: F2, Delete and the clipboard keys; Space, arrows and other chords stay with the desktop", () => {
  const { files } = desktop(), done = [];
  for (const name of ["copy", "paste", "trash", "startRename"]) files[name] = async (...args) => { done.push([name, ...args]); };
  const press = (key, extra = {}) => files.key({ key, preventDefault() {}, stopPropagation() {}, ...extra }, { path: "/p", isDir: true });
  assert.deepEqual([press("F2"), press("Delete"), press("C", { ctrlKey: true }), press("x", { ctrlKey: true }), press("v", { ctrlKey: true })], Array(5).fill(true));
  assert.deepEqual(done.map(([name]) => name), ["startRename", "trash", "copy", "copy", "paste"]);
  assert.deepEqual([press(" "), press("ArrowUp"), press("c"), press("c", { ctrlKey: true, altKey: true }), press("Delete", { shiftKey: true })], Array(5).fill(false));
});

test("both menus offer them, and every action they send is handled", async () => {
  const read = (name) => readFile(new URL(`../src/client/components/desktop/${name}.js`, import.meta.url), "utf8");
  const root = await read("OsDesktopRoot"), menus = `${root}${await read("OsDesktopCanvas")}`;
  for (const action of ["desktop_folder_new", "desktop_file_paste", "desktop_file_copy", "desktop_file_cut", "desktop_file_rename", "desktop_file_trash"]) {
    assert.ok(menus.includes(`action: "${action}"`), `${action} is offered`);
    assert.ok(root.includes(`case "${action}":`), `${action} is handled`);
  }
});

/** Icons for PATHS, as the canvas draws them; each 80x80, side by side. */
function drawn(canvas, paths) {
  const listeners = {}, all = paths.map((path, index) => {
    const classes = new Set(), own = {};
    return { dataset: { path }, style: { left: `${index * 100}px`, top: "8px" }, classes, own, focused: 0, focus() { this.focused += 1; }, setAttribute() {},
      classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, addEventListener: (type, fn) => { own[type] = fn; },
      getBoundingClientRect: () => ({ left: index * 100, right: index * 100 + 80, top: 0, bottom: 80 }) };
  });
  canvas.element = { all, listeners, querySelectorAll: (selector) => (selector.includes("data-path") ? all : []), appendChild() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }),
    addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; } };
  return canvas.element;
}
const A = "/home/a/Desktop/a.txt", B = "/home/a/Desktop/b.txt", C = "/home/a/Desktop/c.txt";

test("clicks select one, Ctrl adds and takes out, Shift takes the range; a drag of the icon selects nothing", () => {
  const { files, canvas } = desktop(), element = drawn(canvas, [A, B, C]);
  element.all.forEach((icon) => files.bindIcon(icon, { path: icon.dataset.path }));
  const click = (index, extra = {}, moved = 0) => { const { own } = element.all[index]; own.pointerdown({ button: 0, clientX: 5, clientY: 5 }); own.click({ clientX: 5 + moved, clientY: 5, ...extra }); return [...files.selected]; };
  assert.deepEqual(click(0), [A]);
  assert.deepEqual(click(2, { ctrlKey: true }), [A, C]);
  assert.deepEqual(click(0, { ctrlKey: true }), [C]);
  assert.deepEqual(click(1), [B]);
  assert.deepEqual(click(2, { shiftKey: true }), [B, C]);
  assert.deepEqual(click(0, {}, 40), [B, C]);
  assert.deepEqual(element.all.map((icon) => icon.classes.has("is-selected")), [false, true, true]);
  element.all[2].own.contextmenu(); assert.deepEqual([...files.selected], [B, C], "the menu of a selected icon is about all of them");
  element.all[0].own.contextmenu(); assert.deepEqual([...files.selected], [A]);
});

test("a frame on the empty desktop selects what it touches, and a click there selects nothing", () => {
  const { files, canvas } = desktop(), element = drawn(canvas, [A, B, C]);
  const made = globalThis.document;
  globalThis.document = { createElement: () => ({ style: {}, remove() {} }) };
  try {
    files.bindDesktop(element);
    const press = element.listeners.pointerdown;
    press({ button: 0, target: element, clientX: 90, clientY: 200 });
    element.listeners.pointermove({ clientX: 210, clientY: 40 });
    assert.deepEqual([...files.selected], [B, C]);
    element.listeners.pointerup();
    assert.equal(element.all[1].focused, 1, "Delete and Ctrl+C work at once");
    press({ button: 0, target: element.all[0], clientX: 5, clientY: 5 });
    assert.equal(files.selected.size, 2, "a press on an icon is not one on the desktop");
    press({ button: 0, target: element, clientX: 500, clientY: 500 }); element.listeners.pointerup();
    assert.equal(files.selected.size, 0);
  } finally { if (made === undefined) delete globalThis.document; else globalThis.document = made; }
});

test("copy, cut and Trash take all selected files, or only the icon that isn't one of them", async () => {
  const { files, canvas, sent, dialogs } = desktop([], { trashPaths: { success: false, results: [{ path: A, trashed: true }, { path: B, trashed: false, code: "SOURCE_MISSING" }] } });
  drawn(canvas, [A, B, C]);
  files.select([A, B]);
  await files.copy(B, true);
  assert.deepEqual(board, { cut: true, paths: [A, B] });
  await files.copy(C);
  assert.deepEqual(board.paths, [C]);
  await files.trash(A);
  assert.deepEqual(sent("trashPaths"), [{ paths: [A, B] }]);
  assert.match(dialogs[0], /"b\.txt" was not moved/u, "only the one that stayed is named");
  const none = desktop([], { trashPaths: new Error("raw") });
  none.files.select([A, B]); await none.files.trash(A);
  assert.match(none.dialogs[0], /^2 items were not moved/u);
});

test("a redraw keeps the selection, but never of a file that is out of sight", () => {
  const { files, canvas } = desktop();
  drawn(canvas, [A, B]);
  files.select([A, B]);
  files.drawn(drawn(canvas, [B, C]));
  assert.deepEqual([...files.selected], [B]);
});

test("selected icons move together", () => {
  const { files, canvas } = desktop(), element = drawn(canvas, [A, B, C]);
  canvas.layout.positions[B] = { x: 104, y: 8 };
  files.select([A, B]);
  files.dragAlong(A, 40, 80); files.dragAlong(A, 48, 80, true);
  assert.deepEqual([canvas.layout.positions, element.all[2].style.left], [{ [B]: { x: 152, y: 88 } }, "200px"]);
});

test("a second copy of a desktop file appears on the workspace it was pasted on", async () => {
  assert.deepEqual(["a (Copy).txt", "a (Copy 12).txt", "a.txt (Copy)", "ab (Copy).txt", "a (Copy x).txt"].map((name) => isCopyName(name, "a.txt")), [true, true, true, false, false]);
  const { files, canvas } = desktop(["a.txt", "a (Copy).txt"]);
  files.copy(A);
  const pasting = files.paste();
  canvas.currentWorkspaceKey = "0,0"; // left before the copy was done
  await pasting;
  const file = (name) => ({ name, path: `/home/a/Desktop/${name}` });
  files.adopt([file("a.txt"), file("a (Copy).txt")]);
  assert.deepEqual(canvas.layout.fileWorkspaces, {}, "not there yet; the earlier copy stays where it is");
  files.adopt([file("a (Copy).txt"), file("a (Copy 2).txt")]);
  assert.deepEqual(canvas.layout.fileWorkspaces, { "/home/a/Desktop/a (Copy 2).txt": "1,0" });
  files.adopt([file("a (Copy 3).txt")]);
  assert.equal(Object.keys(canvas.layout.fileWorkspaces).length, 1, "a copy made elsewhere is not taken for it");
});

test("a desktop folder with another name is the one that is used", async () => {
  const { files, canvas, sent } = desktop([], {}, true, "/home/a/Escritorio");
  await files.newFolder();
  copied(["/x/a.txt"]);
  await files.paste();
  assert.equal(sent("createDirectory")[0].parentPath, "/home/a/Escritorio");
  assert.equal(sent("copyOrMove")[0].targetDirectory, "/home/a/Escritorio");
  assert.equal(canvas.layout.fileWorkspaces["/home/a/Escritorio/a.txt"], "1,0");
});
