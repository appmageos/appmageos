// Saving through the system file picker: the suggested name stays while the person looks for a
// folder, a name without an ending gets one, and an existing file is replaced only after a yes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileSelectorDialog } from "../src/client/components/file-manager/FileSelectorDialog.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";

const DRAWINGS = [{ label: "Drawings", patterns: [".excalidraw", ".json"] }];
const PICTURES = [{ label: "PNG", patterns: [".png"] }, { label: "JPEG", patterns: [".jpg", ".jpeg"] }];

function picker(config, { exists = false, refuse = null } = {}) {
  FileSelectorDialog.prototype.applyStyles = () => {};
  const dialog = new FileSelectorDialog({ mode: "save-file", path: "/home/u", ...config });
  const out = { chosen: [], renders: 0, asked: [] };
  Object.assign(dialog, {
    _log: { warn() {}, error() {} }, t: (text) => text, onSelect: (value) => out.chosen.push(value.path),
    render() { out.renders += 1; }, updateBrowser: async () => {}, nameInput: { value: dialog.saveName },
    rpc: async (method, params) => { out.asked.push(params.paths); if (refuse) throw refuse; return { path: params.paths[0], paths: params.paths, exists }; },
  });
  return { dialog, out };
}
const type = (dialog, name) => { dialog.nameInput.value = dialog.saveName = name; };

for (const [typed, saved] of [["plan", "plan.excalidraw"], ["plan.v2", "plan.v2.excalidraw"], ["plan.", "plan.excalidraw"], ["plan.JSON", "plan.JSON"], ["plan.excalidraw", "plan.excalidraw"]]) {
  test(`"${typed}" is saved as "${saved}"`, async () => {
    const { dialog, out } = picker({ filterGroups: DRAWINGS, defaultExtension: ".excalidraw" });
    type(dialog, typed);
    await dialog.confirmSelection();
    assert.deepEqual(out.chosen, [`/home/u/${saved}`]);
  });
}

test("an app that names no ending gets the name as typed", async () => {
  const { dialog, out } = picker({ filterGroups: DRAWINGS });
  type(dialog, "plan");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, ["/home/u/plan"]);
});

test("choosing another type changes the ending, and a name without one gets the type's", async () => {
  const { dialog, out } = picker({ filterGroups: PICTURES, defaultExtension: ".png", suggestedName: "beach.png" });
  dialog.activeFilterIndex = 1;
  assert.equal(dialog.nameForType("beach.png"), "beach.jpg");
  assert.equal(dialog.nameForType("beach.jpeg"), "beach.jpeg");
  type(dialog, "beach");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, ["/home/u/beach.jpg"]);
});

test("the suggested name stays when the person changes folder", async () => {
  const { dialog, out } = picker({ filterGroups: DRAWINGS, defaultExtension: ".excalidraw", suggestedName: "Untitled.excalidraw" });
  dialog._navigate("/home/u/Documents");
  assert.equal(dialog.nameInput.value, "Untitled.excalidraw");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, ["/home/u/Documents/Untitled.excalidraw"]);
});

test("an existing file is replaced only after Replace; Cancel leaves the picker open", async () => {
  const { dialog, out } = picker({ filterGroups: DRAWINGS, defaultExtension: ".excalidraw" }, { exists: true });
  type(dialog, "plan");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, [], "nothing is chosen before the answer");
  assert.equal(dialog.replaceTarget.path, "/home/u/plan.excalidraw", "the question is about the final name");
  dialog.answerReplace(false);
  assert.deepEqual(out.chosen, []);
  assert.equal(dialog.replaceTarget, null);
  await dialog.confirmSelection();
  dialog.answerReplace(true);
  assert.deepEqual(out.chosen, ["/home/u/plan.excalidraw"]);
});

test("an app that asks the question itself is not doubled", async () => {
  const { dialog, out } = picker({ askReplace: false }, { exists: true });
  type(dialog, "notes.txt");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, ["/home/u/notes.txt"]);
});

test("a system error is never shown raw", async () => {
  const { dialog, out } = picker({}, { refuse: Object.assign(new Error("EACCES: permission denied, access '/root'"), { code: "EACCES" }) });
  type(dialog, "notes.txt");
  await dialog.confirmSelection();
  assert.deepEqual(out.chosen, []);
  assert.equal(dialog.selectionError, "That selection is not available.");
});

test("the file service says whether the name is taken, and refuses a folder's name", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "save-picker-")));
  try {
    await fs.writeFile(path.join(home, "taken.png"), "x");
    await fs.mkdir(path.join(home, "folder"));
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home, uid: process.getuid() } });
    rpc.resolvePathSecurely = (_user, value) => value;
    const ask = (name) => rpc.validatePickerSelection({ mode: "save-file", paths: [path.join(home, name)] });
    assert.equal((await ask("taken.png")).exists, true);
    assert.equal((await ask("free.png")).exists, false);
    await assert.rejects(ask("folder"), /folder with this name/u);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test("a new document suggests its own name; a saved one starts from its file", async () => {
  const asked = [];
  const shell = (tab) => Object.assign(Object.create(OsAppShellBase.prototype), {
    config: { defaultExtension: ".excalidraw" }, documentTabs: [tab], activeTabId: tab.id,
    flushActiveEditorToTab() {}, showFileSelectorDialog: async (...args) => { asked.push(args[2]); return null; },
  });
  await shell({ id: "a", title: "Untitled.excalidraw", path: null }).saveActiveFileAs();
  await shell({ id: "b", title: "plan.excalidraw", path: "/home/u/plan.excalidraw" }).saveActiveFileAs();
  assert.deepEqual(asked, [{ suggestedName: "Untitled.excalidraw" }, {}]);
});

test("Save As beside a document offers its name, and Open its folder, with or without an ending or a dot in the folder", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const before = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { search: "" }, configurable: true, writable: true });
  try {
    for (const [document, folder, name] of [["/home/u/Documents/notes", "/home/u/Documents", "notes"], ["/srv/proj/Makefile", "/srv/proj", "Makefile"], ["/srv/notes.old/a.txt", "/srv/notes.old", "a.txt"], ["/srv/notes.old/list", "/srv/notes.old", "list"], ["/hosts", "/", "hosts"]]) {
      for (const mode of ["save-file", "open-file"]) {
        let props;
        const shell = Object.assign(Object.create(OsAppShellBase.prototype), {
          config: { appId: "org.appmage.TextEditor" }, documentTabs: [{ id: "t", path: document }], activeTabId: "t", t: value => value,
          transients: { open: async request => { props = request.props; return { closed: Promise.resolve(null) }; } },
        });
        await shell.showFileSelectorDialog(mode);
        const dialog = new FileSelectorDialog(props);
        assert.equal(dialog.currentPath, folder, `${mode} ${document}`);
        assert.equal(dialog.saveName, mode === "save-file" ? name : "", `${mode} ${document}`);
      }
    }
  } finally {
    if (before) Object.defineProperty(globalThis, "location", before); else delete globalThis.location;
  }
});

test("an app that asks for other files than its own documents is offered those, not its document types", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const before = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { search: "" }, configurable: true, writable: true });
  try {
    const own = [".excalidraw", ".json"];
    for (const [filters, more, fits, hidden] of [[[".png", ".jpg"], {}, "green.png", "plan.excalidraw"], [own, {}, "plan.excalidraw", "green.png"], [[], {}, "plan.json", "green.png"],
      [[".pdf"], { filterGroups: [{ label: "PDF Documents", patterns: ["*.pdf"] }] }, "a.pdf", "plan.json"]]) {
      let props;
      const shell = Object.assign(Object.create(OsAppShellBase.prototype), {
        config: { appId: "org.appmage.Draw", supportedExtensions: own, fileFilters: DRAWINGS }, documentTabs: [], t: value => value, defaultPickerFolder: async () => "/home/u",
        transients: { open: async request => { props = request.props; return { closed: Promise.resolve(null) }; } },
      });
      await shell.showFileSelectorDialog("open-file", filters, more);
      const dialog = new FileSelectorDialog(props), shown = (name) => dialog.filters.some(filter => new RegExp(`^${filter.replace(/^\*?\./u, ".*\\.")}$`, "u").test(name));
      assert.ok(shown(fits), `${fits} is hidden: ${dialog.filters}`);
      assert.ok(!shown(hidden), `${hidden} is shown: ${dialog.filters}`);
    }
  } finally {
    if (before) Object.defineProperty(globalThis, "location", before); else delete globalThis.location;
  }
});
