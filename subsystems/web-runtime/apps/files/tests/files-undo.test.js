// Undo of a rename, a move and a move to the Trash, on real files with the real file service (usage: Selection and keyboard).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";

process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));

async function window_(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-files-undo-")), at = (...names) => path.join(home, ...names);
  for (const folder of ["Documents", "a", "b"]) await mkdir(at(folder));
  const tasks = new Map(), waiting = [], told = [], policies = [], held = { on: false, state: "moved" };
  const service = Object.create(FileManagerRpc.prototype);
  service.appServer = { getService: async () => ({ refreshDriveForPath: async () => {} }) };
  service.getServices = async () => ({ user: { home, username: "tester" }, fileManager: { findArchiveSegment: () => null, getUserDirectories: () => ({ home, documents: at("Documents"), trash: at(".local/share/Trash/files") }) },
    taskRunner: { transferCompletion: () => null, async runCopyOrMoveTask(sources, folder, _move, policy) {
      policies.push(policy);
      const id = `t${tasks.size}`, results = [];
      for (const [index, source] of sources.entries()) {
        const moved = !(held.state !== "moved" && index === 0);
        if (moved) await rename(source, path.join(folder, path.basename(source)));
        results.push({ source: path.basename(source), target: path.basename(source), state: moved ? "moved" : held.state, code: moved ? null : "EIO" });
      }
      const done = results.filter(item => item.state === "moved").length;
      tasks.set(id, { id, type: "move", status: done === results.length ? "completed" : "failed", metadata: { results, outcome: { total: results.length, done } } });
      return { taskId: id };
    } } });
  const browser = Object.create(FileBrowser.prototype);
  Object.defineProperty(browser, "log", { value: { warn() {}, error() {} } });
  const app = { destroyed: false, browser, sidebar: {}, breadcrumbs: {}, currentPath: home, refreshMenu() {}, refreshWorkspace: async () => {},
    rpc: (method, params) => service[method.replace("FileManagerRpc.", "")](params),
    fileTasks: { waitFor: id => held.on ? new Promise(done => waiting.push(() => done(tasks.get(id)))) : Promise.resolve(tasks.get(id)) },
    execute: (_id, input) => app.model.trash(input), startFileTask: (_kind, input) => app.model.transfer(input) };
  app.model = new FilesModel({ app });
  Object.assign(browser, { app, items: [], t: (key, values) => key.replace(/\{(\w+)\}/gu, (whole, name) => values?.[name] ?? whole), alertDialog: async text => { told.push(text); } });
  try { await run({ service, policies, at, browser, model: app.model, undo: app.model.undo, told, held, waiting }); } finally { await rm(home, { recursive: true, force: true }); }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test("the last step is taken back first: Trash, move, rename", () => window_(async ({ at, browser, model, undo, told }) => {
  await writeFile(at("a/one.txt"), "1");
  await model.renameEntry({ path: at("a/one.txt"), newName: "two.txt" });
  await model.transfer({ paths: [at("a/two.txt")], targetDirectory: at("b"), move: true }); await tick();
  await browser.trashAll([at("b/two.txt")]);
  assert.deepEqual([undo.steps.map(step => step.kind), browser.undoLabel()], [["rename", "move", "trash"], "Undo Move to Trash"]);
  await browser.undoLast(); assert.deepEqual(await readdir(at("b")), ["two.txt"]);
  await browser.undoLast(); assert.deepEqual(await readdir(at("a")), ["two.txt"]);
  await browser.undoLast(); assert.equal(await readFile(at("a/one.txt"), "utf8"), "1");
  await browser.undoLast();
  assert.deepEqual([undo.last, told], [null, []], "taking back is not a step of its own, and with no step left nothing happens");
}));

test("60 files from two folders are one step, with few helper programs and one look at each folder", () => window_(async ({ at, browser, undo, service }) => {
  const paths = Array.from({ length: 60 }, (_, index) => at(index % 2 ? "a" : "b", `${index}.txt`));
  for (const file of paths) await writeFile(file, "x");
  // Counts the started helpers and the listings: with one of each per file, 60 files took 10 s.
  const real = process.env.APPMAGE_TEST_FILE_ENTRY_HELPER, counting = at("helper.py"), started = at("started");
  await writeFile(counting, `import runpy, sys\nopen(${JSON.stringify(started)}, "a").write("1")\nsys.argv[0] = ${JSON.stringify(real)}\nrunpy.run_path(sys.argv[0], run_name="__main__")\n`);
  let listings = 0;
  const list = service.listDirectory;
  service.listDirectory = input => { listings += 1; return list.call(service, input); };
  const from = performance.now();
  process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = counting;
  try {
    await browser.trashAll(paths);
    assert.equal(undo.steps.length, 1);
    await browser.undoLast();
  } finally { process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = real; }
  const took = performance.now() - from;
  assert.ok((await readFile(started, "utf8")).length <= 6, "a helper does all renames of a call");
  assert.ok(listings <= 12, `${listings} listings`);
  assert.ok(took < 3000, `${Math.round(took)} ms`);
  assert.deepEqual([(await readdir(at("a"))).length, (await readdir(at("b"))).length], [30, 30]);
}));

test("a taken name is never replaced: it is told, the item stays, and the step can be tried again", () => window_(async ({ at, browser, model, undo, told }) => {
  await writeFile(at("a/x.txt"), "mine");
  await model.transfer({ paths: [at("a/x.txt")], targetDirectory: at("b"), move: true }); await tick();
  await writeFile(at("a/x.txt"), "other");
  await browser.undoLast();
  assert.equal(told.length, 1);
  assert.deepEqual([await readFile(at("a/x.txt"), "utf8"), await readFile(at("b/x.txt"), "utf8")], ["other", "mine"]);
  await rm(at("a/x.txt"));
  await browser.undoLast();
  assert.equal(await readFile(at("a/x.txt"), "utf8"), "mine");
  assert.equal(undo.last, null);
}));

test("after a replacement nothing before it is taken back", () => window_(async ({ at, model, undo, service, policies }) => {
  await writeFile(at("a/x.txt"), "new"); await writeFile(at("b/y.txt"), "y"); await writeFile(at("b/x.txt"), "old");
  await model.renameEntry({ path: at("b/y.txt"), newName: "z.txt" });
  await model.transfer({ paths: [at("a/x.txt")], targetDirectory: at("b"), move: true, replacePaths: [at("a/x.txt")] }); await tick();
  assert.equal(undo.last, null);
  // Only what the person agreed to is replaced, and a call that may replace anything says so in the input the permission question looks at.
  assert.deepEqual(policies.at(-1), { onConflict: "refuse", replacePaths: [at("a/x.txt")] });
  await assert.rejects(service.copyOrMove({ sourcePaths: [at("b/z.txt")], targetDirectory: at("a"), replacePaths: [at("b/z.txt")] }), { code: "INVALID_ARGUMENT" });
}));

test("a move that still runs waits for its end; what it did not move is not part of the step", () => window_(async ({ at, browser, model, undo, told, held, waiting }) => {
  await writeFile(at("a/fails.txt"), "1"); await writeFile(at("a/goes.txt"), "2");
  await model.renameEntry({ path: at("a/goes.txt"), newName: "went.txt" });
  Object.assign(held, { on: true, state: "failed" });
  await model.transfer({ paths: [at("a/fails.txt"), at("a/went.txt")], targetDirectory: at("b"), move: true });
  await browser.undoLast();
  assert.match(told[0], /still being moved/u);
  assert.equal(undo.steps.length, 2, "the rename before it is not taken back instead");
  waiting[0](); await tick();
  assert.deepEqual(undo.last.items, [{ now: at("b/went.txt"), was: at("a/went.txt") }]);
}));

test("a step that can never succeed does not block the one before it", () => window_(async ({ at, browser, model, undo, told }) => {
  await writeFile(at("b/keep.txt"), "k"); await writeFile(at("a/x.txt"), "x");
  await model.renameEntry({ path: at("b/keep.txt"), newName: "kept.txt" });
  await model.transfer({ paths: [at("a/x.txt")], targetDirectory: at("b"), move: true }); await tick();
  await rm(at("a"), { recursive: true });
  await browser.undoLast();
  assert.equal(told.length, 1);
  assert.equal(undo.last.kind, "rename");
  await browser.undoLast();
  assert.deepEqual((await readdir(at("b"))).sort(), ["keep.txt", "x.txt"]);
}));

test("another item that got the same name in the Trash is not restored instead", () => window_(async ({ at, browser, undo, told }) => {
  await writeFile(at("a/x.txt"), "first"); await writeFile(at("b/x.txt"), "second");
  await browser.trashAll([at("a/x.txt")]);
  const step = undo.last;
  await browser.app.model.restore({ paths: [step.items[0].now] });
  await browser.trashAll([at("b/x.txt")]);
  undo.steps = [step]; // the later step was made in another window
  await browser.undoLast();
  assert.equal(told.length, 1);
  assert.deepEqual([await readdir(at("b")), await readFile(at("a/x.txt"), "utf8")], [[], "first"]);
}));

test("a folder that does not answer for a moment keeps the step", () => window_(async ({ at, browser, model, undo, told }) => {
  await writeFile(at("a/x.txt"), "x");
  await model.transfer({ paths: [at("a/x.txt")], targetDirectory: at("b"), move: true }); await tick();
  const { rpc } = browser.app;
  browser.app.rpc = async (method, params) => { if (params.directoryPath === at("a")) throw Object.assign(new Error("offline"), { code: "EIO" }); return rpc(method, params); };
  await browser.undoLast();
  assert.deepEqual([told.length, undo.last?.kind], [1, "move"]);
  browser.app.rpc = rpc;
  await browser.undoLast();
  assert.deepEqual(await readdir(at("a")), ["x.txt"]);
}));

test("an item whose note in the Trash is lost: its own sentence, it stays there, and the other items still go back", () => window_(async ({ at, browser, undo, told }) => {
  await writeFile(at("a/one.txt"), "1"); await writeFile(at("a/two.txt"), "2");
  await browser.trashAll([at("a/one.txt"), at("a/two.txt")]);
  await writeFile(at(".local/share/Trash/info/one.txt.trashinfo"), "[Trash Info]\n");
  await browser.undoLast();
  assert.deepEqual(told, ["Nothing was changed: the note of where it came from can't be read, so it stays in the Trash."]);
  assert.deepEqual(undo.last.items.map(item => item.was), [at("a/two.txt")]);
  await browser.undoLast();
  assert.deepEqual([await readdir(at("a")), await readdir(at(".local/share/Trash/files"))], [["two.txt"], ["one.txt"]]);
}));

test("a folder that cannot be read is told as that, and the item in it is not taken as gone", () => window_(async ({ at, browser, model, undo, told }) => {
  await writeFile(at("a/x.txt"), "x");
  await model.renameEntry({ path: at("a/x.txt"), newName: "y.txt" });
  const { rpc } = browser.app;
  browser.app.rpc = async (method, params) => { if (params.directoryPath === at("a")) throw Object.assign(new Error("raw text"), { code: "EIO" }); return rpc(method, params); };
  await assert.rejects(model.requireEntry(at("a/y.txt")), error => error.code === "TARGET_NOT_READY" && error.reason === "EIO");
  await browser.undoLast();
  assert.deepEqual(told, ["Nothing was changed: the disk stopped answering or was removed."]);
  assert.equal(undo.last?.kind, "rename");
  browser.app.rpc = rpc;
  assert.equal(await model.find(at("nowhere/y.txt")), null);
  await browser.undoLast();
  assert.deepEqual(await readdir(at("a")), ["x.txt"]);
}));
