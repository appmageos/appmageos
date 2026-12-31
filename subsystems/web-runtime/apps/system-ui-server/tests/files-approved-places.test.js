// Every file call that an installed app can make works on the place the permission gate approved, also when a folder or the
// file itself is swapped for a link right after the permission was given, or before any later step of the call.
import { atEachFileStep } from "./helpers/file-steps.js"; // first
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";
import { permissionGate, PermissionGate } from "../src/server/permissions/PermissionGate.js";
import { publishEntry } from "../src/server/helpers/file-entry-publication.js";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import FileManagerService from "../src/server/services/FileManagerService.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";

const REPO = path.resolve(import.meta.dir, "../../../../..");
process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = path.join(REPO, "mkosi.extra/usr/lib/appmage/appmage-file-entry.py");
const withApproved = await import("../src/server/permissions/ApprovedPlaces.js").then((module) => module.withApprovedPlaces, () => (_places, run) => run());

// Archivers and searches run under Landlock (util-linux 2.41 or newer). Where the test machine's setpriv is older, a stand-in
// starts them without it (the same for bwrap): the swaps below must hold there too, only the test of the confinement itself needs the real one.
const LANDLOCK = /--landlock-access/u.test(spawnSync("setpriv", ["--help"], { encoding: "utf8" }).stdout || "");
const SECLUDED = /--ro-bind-fd/u.test(spawnSync("bwrap", ["--help"], { encoding: "utf8" }).stdout || "") && spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]).status === 0; // (0.9 or newer)
const REQUIRED = process.env.APPMAGE_RELEASE_CHECKS === "1"; // (just test-file-boundary) then nothing is skipped and nothing stands in
const oldPath = process.env.PATH, standIn = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-setpriv-"));
if (!LANDLOCK && !REQUIRED) {
  fs.writeFileSync(path.join(standIn, "setpriv"), '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
}
if (!SECLUDED && !REQUIRED) {
  fs.writeFileSync(path.join(standIn, "bwrap"), `#!/bin/bash
sub=(); while [ "$1" != -- ]; do case "$1" in --bind-fd|--ro-bind-fd) sub+=("$3=/proc/self/fd/$2"); shift 3;; *) shift;; esac; done; shift
args=(); for a in "$@"; do for s in "\${sub[@]}"; do [ "$a" = "\${s%%=*}" ] && a=\${s#*=}; done; args+=("$a"); done; exec "\${args[@]}"
`, { mode: 0o755 });
}
process.env.PATH = `${standIn}:${oldPath}`;
afterAll(() => { process.env.PATH = oldPath; fs.rmSync(standIn, { recursive: true, force: true }); });

const APP = "com.example.notes", SECRET = "a private text";
const sha = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
let root, home, own, sub, outside, before, rpc, tasks, emitted;

const picture = (folder) => fs.readdirSync(folder, { recursive: true }).sort().map((name) => {
  const file = path.join(folder, name), info = fs.lstatSync(file);
  return [name, info.mode, info.mtimeMs, info.isFile() ? fs.readFileSync(file, "utf8") : info.isSymbolicLink() ? fs.readlinkSync(file) : null];
});
/** The files in a folder, without following links. */
const filesIn = (folder) => fs.readdirSync(folder, { withFileTypes: true }).flatMap((item) => { const at = path.join(folder, item.name); return item.isDirectory() ? filesIn(at) : item.isFile() ? [at] : []; });
const fill = (folder, text) => { fs.mkdirSync(path.join(folder, "tree/deep"), { recursive: true }); for (const name of ["f.txt", "tree/a.txt", "tree/deep/b.txt"]) fs.writeFileSync(path.join(folder, name), text); };

const setUp = async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-approved-")));
  home = path.join(root, "home"); own = path.join(home, ".local/share/appmage/app-data", APP); sub = path.join(own, "sub"); outside = path.join(home, "private");
  fill(sub, "the app's text"); fill(outside, SECRET); fs.writeFileSync(path.join(own, "own.txt"), "the app's text");
  fs.mkdirSync(path.join(root, "packed/fresh"), { recursive: true }); fs.writeFileSync(path.join(root, "packed/fresh/x.txt"), "packed");
  await Bun.$`tar -czf ${path.join(own, "a.tar.gz")} -C ${path.join(root, "packed")} fresh`.quiet();
  before = picture(outside); emitted = [];
  tasks = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(root, "jobs.json") });
  tasks.schedulePersist = () => {}; tasks.transferCompletions = new Map();
  const start = tasks.runCopyOrMoveTask.bind(tasks); // with this checkout's helper program
  tasks.runCopyOrMoveTask = (from, to, move, options) => start(from, to, move, { ...options, publish: (a, b, how) => publishEntry(a, b, { ...how, helperPath: process.env.APPMAGE_TEST_FILE_ENTRY_HELPER }) });
  const io = { to: () => ({ emit: (topic, data) => emitted.push([topic, data]) }) };
  const service = new FileManagerService({ io }, {});
  rpc = Object.create(FileManagerRpc.prototype);
  rpc.log = service.log = { info() {}, warn() {}, error() {}, debug() {} };
  rpc.appServer = { io, getService: async () => ({ cutPasted: async () => ({ cleared: false }) }) }; rpc.archiveTool = "tar";
  rpc.socket = Object.assign(new EventEmitter(), { id: "socket-1", send: true });
  const send = rpc.socket.emit.bind(rpc.socket);
  rpc.socket.emit = (topic, data) => { emitted.push([topic, data]); send(topic, data); return true; };
  rpc.getServices = async () => ({ user: { home, username: "tester", uid: process.getuid() }, taskRunner: tasks, fileManager: service });
};
const tearDown = () => { rpc.socket.emit("disconnect"); clearTimeout(tasks.persistTimer); fs.rmSync(root, { recursive: true, force: true }); };
beforeEach(setUp); afterEach(tearDown);

new FileManagerRpc({}, {}); // registers the methods
const methods = getRpcMethods(FileManagerRpc);
/** The call as an installed app makes it: the gate, then `change`, then the method. A task is waited for. */
async function call(name, params, change = () => {}) {
  const metadata = methods.get(name), gate = new PermissionGate({ file: path.join(root, "permissions.json"), dataHome: path.join(home, ".local/share") });
  const identity = { appId: APP, trust: "local", osUser: { home } }, parsed = metadata.schema.parse(params);
  const answer = await gate.authorize(identity, { metadata }, parsed);
  if (!answer.ok) throw Object.assign(new Error(answer.reason), { code: "DENIED" });
  change();
  const result = await withApproved(answer.places, () => rpc[name](parsed, { identity }));
  if (result?.taskId) await tasks.transferCompletions.get(result.taskId);
  const task = result?.taskId && tasks.getTask(result.taskId);
  return task ? { ...result, status: task.status, results: task.metadata?.results } : result;
}
const bytes = Buffer.from("new text"), inSub = (name) => path.join(sub, name);
const verified = { contentBase64: bytes.toString("base64"), expectedSha256: sha(bytes) };
const search = (searchContent) => async (change) => {
  const searchId = `search-${searchContent}`;
  await call("searchFiles", { searchId, query: searchContent ? "text" : "txt", directoryPath: sub, searchContent }, change);
  for (let i = 0; i < 1500 && (await rpc.getSearchStatus({ searchId })).phase === "running"; i += 1) await Bun.sleep(20);
  return rpc.getSearchStatus({ searchId, limit: 10, includeContent: true });
};
const has = (name, text = "the app's text") => () => expect(fs.readFileSync(path.join(own, name), "utf8")).toBe(text);

// method -> its calls: [what, call, what must hold when nothing was swapped]
const CALLS = {
  listDirectory: [["", (change) => call("listDirectory", { directoryPath: sub }, change), (r) => expect(r.files.map((f) => f.name).sort()).toEqual(["f.txt", "tree"])]],
  readFile: [["", (change) => call("readFile", { filePath: inSub("f.txt") }, change), (r) => expect(r.content).toBe("the app's text")]],
  getFileMetadata: [["", (change) => call("getFileMetadata", { filePath: inSub("f.txt") }, change), (r) => expect(r).toMatchObject({ size: 14, isDirectory: false, permissionsString: expect.stringContaining("rw") })]],
  getFreeSpace: [["", (change) => call("getFreeSpace", { directoryPath: sub }, change), (r) => expect(r.totalBytes).toBeGreaterThan(0)]],
  getFileDigest: [["", (change) => call("getFileDigest", { filePath: inSub("f.txt") }, change), (r) => expect(r.sha256).toBe(sha("the app's text"))]],
  searchFiles: [
    ["names", search(false), (r) => expect(r.rows.map((row) => row.path).sort()).toEqual([inSub("f.txt"), inSub("tree/a.txt"), inSub("tree/deep/b.txt")])],
    ["content", search(true), (r) => expect(r.rows.map((row) => row.path).sort()).toEqual([inSub("f.txt"), inSub("tree/a.txt"), inSub("tree/deep/b.txt")])],
  ],
  watchDirectory: [["", async (change) => {
    const result = await call("watchDirectory", { directoryPath: sub }, change); await Bun.sleep(50);
    // one event outside (same content, so nothing changes there) and one in the app's own folder, wherever it is now
    fs.writeFileSync(path.join(outside, "f.txt"), SECRET); before = picture(outside);
    fs.writeFileSync(path.join(fs.existsSync(path.join(own, "away")) ? path.join(own, "away") : sub, "seen.txt"), "x");
    await Bun.sleep(600);
    return { result, events: emitted.map(([, data]) => data?.itemPath) };
  }, (r) => expect(r.events).toContain(inSub("seen.txt")), (r) => expect(r.events || []).not.toContain(inSub("f.txt"))]],
  unwatchDirectory: [["", (change) => call("unwatchDirectory", { directoryPath: sub }, change), (r) => expect(r.success).toBe(true)]],
  createDirectory: [["", (change) => call("createDirectory", { parentPath: sub, name: "made" }, change), () => expect(fs.statSync(inSub("made")).isDirectory()).toBe(true)]],
  createFile: [["", (change) => call("createFile", { parentPath: sub, name: "made" }, change), has("sub/made", "")]],
  renameOrMove: [
    ["from", (change) => call("renameOrMove", { sourcePath: inSub("f.txt"), targetPath: path.join(own, "moved.txt") }, change), has("moved.txt")],
    ["to", (change) => call("renameOrMove", { sourcePath: path.join(own, "own.txt"), targetPath: inSub("moved.txt") }, change), has("sub/moved.txt")],
    ["to, replacing", (change) => call("renameOrMove", { sourcePath: path.join(own, "own.txt"), targetPath: inSub("f.txt"), onConflict: "replace" }, change), has("sub/f.txt")],
  ],
  deletePaths: [["", (change) => call("deletePaths", { paths: [inSub("tree"), inSub("f.txt")] }, change), (r) => { expect(r.status).toBe("completed"); expect(fs.readdirSync(sub)).toEqual([]); }]],
  writeFile: [["", (change) => call("writeFile", { filePath: inSub("f.txt"), content: "new" }, change), has("sub/f.txt", "new")]],
  writeFileVerified: [
    ["replace", (change) => call("writeFileVerified", { filePath: inSub("f.txt"), ...verified }, change), has("sub/f.txt", "new text")],
    ["new", (change) => call("writeFileVerified", { filePath: inSub("more/new.txt"), createOnly: true, ...verified }, change), has("sub/more/new.txt", "new text")],
  ],
  beginUpload: [["", async (change) => {
    const { uploadId } = await call("beginUpload", { filePath: inSub("up.txt") }, change);
    await rpc.appendUpload({ uploadId, index: 0, contentBase64: verified.contentBase64, chunkSha256: verified.expectedSha256 }, { identity: { appId: APP } });
    return rpc.finishUpload({ uploadId }, { identity: { appId: APP } });
  }, (r) => { expect(r.filePath).toBe(inSub("up.txt")); has("sub/up.txt", "new text")(); }]],
  finishUpload: [["", async (change) => {
    const { uploadId } = await call("beginUpload", { filePath: path.join(own, "first.txt") });
    await rpc.appendUpload({ uploadId, index: 0, contentBase64: verified.contentBase64, chunkSha256: verified.expectedSha256 }, { identity: { appId: APP } });
    try { return await call("finishUpload", { uploadId, filePath: inSub("up.txt") }, change); } finally { await rpc.abortUpload({ uploadId }, { identity: { appId: APP } }); }
  }, has("sub/up.txt", "new text")]],
  changePermissions: [["", (change) => call("changePermissions", { filePath: inSub("f.txt"), mode: "600" }, change), () => expect(fs.statSync(inSub("f.txt")).mode & 0o777).toBe(0o600)]],
  compressPaths: [
    ["from", async (change) => {
      const result = await call("compressPaths", { paths: [inSub("tree"), inSub("f.txt")], archivePath: path.join(own, "new.tar.gz"), format: "tar.gz" }, change);
      return { ...result, text: fs.existsSync(path.join(own, "new.tar.gz")) ? await Bun.$`tar -xOzf ${path.join(own, "new.tar.gz")}`.text() : "" };
    }, (r) => { expect(r.status).toBe("completed"); expect(r.text).toBe("the app's text".repeat(3)); }],
    ["to", (change) => call("compressPaths", { paths: [path.join(own, "own.txt")], archivePath: inSub("new.tar.gz"), format: "tar.gz" }, change), (r) => expect(r.status).toBe("completed")],
  ],
  extractArchive: [["", (change) => call("extractArchive", { archivePath: path.join(own, "a.tar.gz"), targetPath: sub }, change), has("sub/fresh/x.txt", "packed")]],
  copyOrMove: [
    ["copy", (change) => call("copyOrMove", { sourcePaths: [inSub("tree")], targetDirectory: own }, change), has("tree/deep/b.txt")],
    ["move into", (change) => call("copyOrMove", { sourcePaths: [path.join(own, "own.txt")], targetDirectory: sub, isMove: true }, change), has("sub/own.txt")],
  ],
  trashPaths: [["", (change) => call("trashPaths", { paths: [inSub("f.txt")] }, change), (r) => { expect(r.success).toBe(true); expect(fs.readFileSync(path.join(home, ".local/share/Trash/files/f.txt"), "utf8")).toBe("the app's text"); }]],
};
// Tried on their own below: restorePaths takes places in the Trash, and validatePickerSelection refuses every app.
const OTHERWISE = ["restorePaths", "validatePickerSelection"];

test("where the release is checked, programs can be confined", () => { if (REQUIRED) expect({ LANDLOCK, SECLUDED }).toEqual({ LANDLOCK: true, SECLUDED: true }); });

test("every file call of the Files service is tried here", () => {
  const named = [...methods].filter(([, metadata]) => metadata.permission !== "system-only" && Object.values(metadata.paths || {}).some((mode) => mode !== "none")).map(([name]) => name);
  expect(named.filter((name) => !OTHERWISE.includes(name)).sort()).toEqual(Object.keys(CALLS).sort());
});

const swapFolder = () => { fs.renameSync(sub, path.join(own, "away")); fs.symlinkSync(outside, sub); };
const swapFile = () => { fs.renameSync(inSub("f.txt"), inSub("away.txt")); fs.symlinkSync(path.join(outside, "f.txt"), inSub("f.txt")); };
const nothingGotOut = (result) => {
  expect(picture(outside)).toEqual(before);
  expect(JSON.stringify([result, emitted])).not.toContain(SECRET);
  expect(JSON.stringify(result)).not.toContain(sha(SECRET));
  const trash = path.join(home, ".local/share/Trash/files"); // nothing from outside was brought in either
  for (const place of [own, trash]) for (const file of fs.existsSync(place) ? filesIn(place) : []) expect([file, fs.readFileSync(file).includes(SECRET)]).toEqual([file, false]);
};
for (const [name, calls] of Object.entries(CALLS)) for (const [what, run, holds, never] of calls) {
  const title = `${name}${what && ` (${what})`}`;
  // (names are searched with fd and contents with rg, which not every test machine has)
  const tool = { "searchFiles (names)": "fd", "searchFiles (content)": "rg" }[title];
  test.skipIf(!REQUIRED && tool && !Bun.which(tool))(`${title}: works for an installed app in its own folder`, async () => { holds(await run(() => {})); });
  for (const [swapped, swap] of [["the folder", swapFolder], ["the file", swapFile]]) {
    test(`${title}: ${swapped} is swapped for a link after the permission: nothing outside is read or changed`, async () => {
      const result = await run(swap).catch((error) => ({ code: error.code, message: error.message }));
      nothingGotOut(result);
      if (swapped === "the folder") never?.(result);
    });
  }
  // A method may open its places well and use a plain name later. So the swap comes before every step of it, one after the other.
  test(`${title}: the folder or the file is swapped before any step of the call: nothing outside is read or changed`, async () => {
    for (const swap of [swapFolder, swapFile]) for (let step = 1, last = 1; step <= last; step += 1) {
      tearDown(); await setUp();
      let stop = () => 0, swapped = false;
      const result = await run(() => { stop = atEachFileStep((number) => { if (number === step) { swapped = true; try { swap(); } catch { /* the call has moved it away already */ } } }); })
        .catch((error) => ({ code: error.code, message: error.message }));
      const steps = stop();
      if (swapped) last = step + 1; // until a call ends before its turn comes
      try { nothingGotOut(result); } catch (error) { error.message = `${swap.name} before step ${step} of ${steps}: ${error.message}`; throw error; }
    }
  }, 240_000);
}

test("a file's details are shown when it is a pipe named like a video, and when a program about it hangs", async () => {
  await Bun.$`mkfifo ${inSub("pipe.mp4")}`; fs.writeFileSync(path.join(standIn, "ffprobe"), "#!/bin/sh\ntouch \"$0.ran\"\nexec sleep 60\n", { mode: 0o755 }); fs.writeFileSync(inSub("film.mp4"), "x");
  const path0 = process.env.PATH; process.env.PATH = `${standIn}:${path0}`; rpc.toolDeadlineMs = 500;
  try {
    expect(await rpc.getFileMetadata({ filePath: inSub("pipe.mp4") })).toMatchObject({ isDirectory: false });
    expect(fs.existsSync(path.join(standIn, "ffprobe.ran"))).toBe(false);
    const started = Date.now(); expect(await rpc.getFileMetadata({ filePath: inSub("film.mp4") })).toMatchObject({ size: 1 });
    expect(fs.existsSync(path.join(standIn, "ffprobe.ran"))).toBe(true); expect(Date.now() - started).toBeLessThan(5000);
  } finally { process.env.PATH = path0; fs.rmSync(path.join(standIn, "ffprobe")); }
}, 20_000);

test("an app gets the file that the person picked, not the one its name leads to afterwards", async () => {
  const granted = [], real = permissionGate.allowPicked, load = permissionGate.load; let change = () => {};
  permissionGate.allowPicked = async (_app, paths) => { granted.push(...paths); }; permissionGate.load = async () => {};
  rpc.filePicker = async () => { change(); return { paths: [inSub("f.txt")], remember: false }; };
  const pick = () => withApproved(new Map(), () => rpc.pickFiles({ mode: "open-file", multiSelect: false, filters: [], writable: false }, { identity: { appId: APP, trust: "local", osUser: { home } } }));
  try {
    expect((await pick()).path).toBe(inSub("f.txt")); expect(granted.splice(0)).toEqual([inSub("f.txt")]);
    for (const swap of [swapFile, swapFolder]) { change = swap; await expect(pick()).rejects.toMatchObject({ code: "PLACE_CHANGED" }); }
    expect(granted).toEqual([]);
    const ask = (file) => withApproved(new Map(), () => rpc.validatePickerSelection({ mode: "open-file", paths: [file] })).catch((error) => error.code);
    expect([await ask(path.join(outside, "f.txt")), await ask(path.join(outside, "missing"))]).toEqual(["NOT_FOR_APPS", "NOT_FOR_APPS"]);
  } finally { permissionGate.allowPicked = real; permissionGate.load = load; }
});

test("a trashed item goes back only where the app may write", async () => {
  const trash = path.join(home, ".local/share/Trash"); fs.mkdirSync(path.join(trash, "files"), { recursive: true }); fs.mkdirSync(path.join(trash, "info"));
  for (const [name, to] of [["one", path.join(outside, "planted")], ["two", path.join(own, "back")]]) { fs.writeFileSync(path.join(trash, "files", name), "x"); fs.writeFileSync(path.join(trash, "info", `${name}.trashinfo`), `[Trash Info]\nPath=${to}\n`); }
  const identity = { appId: APP, trust: "local", osUser: { home } }, real = permissionGate.authorize;
  const gate = new PermissionGate({ file: path.join(root, "permissions.json"), dataHome: path.join(home, ".local/share") });
  permissionGate.authorize = (...args) => gate.authorize(...args);
  try {
    const places = new Map(["one", "two"].map((name) => { const file = path.join(trash, "files", name); return [file, { target: file, entry: file, entryAllowed: true }]; }));
    const { results } = await withApproved(places, () => rpc.restorePaths({ paths: [...places.keys()] }, { identity }));
    expect(results.map((item) => [item.restored, item.code])).toEqual([[false, "PLACE_NOT_APPROVED"], [true, undefined]]);
  } finally { permissionGate.authorize = real; }
  expect(picture(outside)).toEqual(before);
});

test.skipIf(!LANDLOCK && !REQUIRED)(`a program that walks folders reads and writes only what it was given${LANDLOCK ? "" : " (skipped: this setpriv has no Landlock)"}`, async () => {
  const { confinedTool } = await import("../src/server/helpers/confined-tool.js"), { OpenPlaces } = await import("../src/server/helpers/open-places.js");
  const places = new OpenPlaces();
  fs.symlinkSync(outside, inSub("tree/out"));
  try {
    const { at } = await places.folder(sub);
    const start = (script, options) => { const { command, args, stdio } = confinedTool("sh", ["-c", script, "sh", at], options, true); return spawnSync(command, args, { stdio: ["ignore", "pipe", "pipe", ...stdio], encoding: "utf8" }); };
    expect(start('cat "$1/f.txt"', { read: [at] })).toMatchObject({ status: 0, stdout: "the app's text" });
    expect(start('cat "$1/tree/out/f.txt"', { read: [at] })).toMatchObject({ status: 1, stdout: "" });
    expect(start('ls "$1/tree/deep"', { list: [at] })).toMatchObject({ status: 0, stdout: "b.txt\n" });
    expect(start('cat "$1/f.txt"', { list: [at] })).toMatchObject({ status: 1, stdout: "" });
    expect(start('echo new > "$1/f.txt"', { read: [at] }).status).not.toBe(0);
    expect(start('echo new > "$1/f.txt"', { write: [at] }).status).toBe(0);
    expect(start('echo new > "$1/tree/out/f.txt"', { write: [at] }).status).not.toBe(0);
  } finally { await places.close(); }
  has("sub/f.txt", "new\n")();
  expect(picture(outside)).toEqual(before);
});

test.skipIf(LANDLOCK)("where a program cannot be confined it does not start", async () => {
  const { confinedTool } = await import("../src/server/helpers/confined-tool.js"), started = path.join(root, "started");
  const { command, args } = confinedTool("touch", [started], {}, true);
  expect(spawnSync(command, args, { env: { PATH: oldPath } }).status).not.toBe(0); expect(fs.existsSync(started)).toBe(false);
  expect(spawnSync("touch", [started], { env: { PATH: oldPath } }).status).toBe(0);
});

// Whatever unpacks sets the modes and times of folders by name, at the very end. This stand-in waits there for the swap.
test.skipIf(!SECLUDED && !REQUIRED)(`a program that unpacks changes no mode and no time outside${SECLUDED ? "" : " (skipped: this bwrap cannot take open folders)"}`, async () => {
  const { confinedTool, secludedTool } = await import("../src/server/helpers/confined-tool.js"), { OpenPlaces } = await import("../src/server/helpers/open-places.js");
  const places = new OpenPlaces(), hidden = inSub("tree/deep"), script = 'touch "$2/ready"; while [ ! -e "$2/go" ]; do sleep 0.05; done; chmod 700 "$2/tree/deep"; touch -d 2001-01-01 "$2/tree/deep"; cat "$1"; echo made > "$2/made"';
  try {
    const archive = await places.file(path.join(own, "own.txt")), { at } = await places.folder(sub);
    const run = async (holder) => {
      const { command, args, stdio } = holder("sh", ["-c", script, "sh", archive.at, at], { files: [archive.at], write: [at] }, true);
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe", ...stdio] }); let text = ""; child.stdout.on("data", (chunk) => { text += chunk; });
      while (!fs.existsSync(inSub("ready"))) { if (child.exitCode !== null) break; await Bun.sleep(20); }
      fs.renameSync(hidden, path.join(own, "deep-away")); fs.symlinkSync(outside, hidden); fs.writeFileSync(inSub("go"), "");
      await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("close", resolve)));
      return text;
    };
    expect(await run(secludedTool)).toBe("the app's text"); has("sub/made", "made\n")(); // it worked, in its own folder
    expect(picture(outside)).toEqual(before);
    if (LANDLOCK || REQUIRED) { // the reason for a world of its own
      fs.unlinkSync(hidden); fs.renameSync(path.join(own, "deep-away"), hidden); fs.unlinkSync(inSub("ready")); fs.unlinkSync(inSub("go"));
      const mode = () => fs.statSync(outside).mode; fs.chmodSync(outside, 0o755); await run(confinedTool); expect(mode() & 0o777).toBe(0o700);
    }
  } finally { await places.close(); }
});
