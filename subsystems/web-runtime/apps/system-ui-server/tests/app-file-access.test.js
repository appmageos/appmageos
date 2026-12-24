// 2026-12-06, "Picker + folder grants": an installed app reaches (1) exactly the files
// the person picked in the system picker, (2) folders it declared as files.read:<folder> /
// files.readwrite:<folder> once granted, and (3) its own data folder. Everything else is refused,
// a link out of a granted or picked folder is refused, and taking a grant back works at once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, symlink, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PermissionGate, permissionGate } from "../src/server/permissions/PermissionGate.js";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import { appDataFolder as installedDataFolder } from "../src/server/creations/AppPackages.js";
import { appDataFolder } from "../src/server/permissions/PermissionGate.js";

const METHODS = {
  "FileManagerRpc.readFile": { metadata: { permission: "files.read" } },
  "FileManagerRpc.listDirectory": { metadata: { permission: "files.read" } },
  "FileManagerRpc.writeFile": { metadata: { permission: "files.readwrite" } },
  "ClipboardRpc.writeImage": { metadata: { permission: "clipboard.write" } },
};
const APP = "local.me.Viewer";

async function world(t, { permissions = ["file-picker"], prompter = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-file-access-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dataHome = path.join(home, ".local", "share");
  for (const dir of ["Documents", "Pictures", "Music"]) await mkdir(path.join(home, dir), { recursive: true });
  await writeFile(path.join(home, "Documents", "picked.txt"), "picked");
  await writeFile(path.join(home, "Documents", "next-to-it.txt"), "not picked");
  await writeFile(path.join(home, "Documents", "secret.txt"), "secret");
  await writeFile(path.join(home, "Pictures", "cat.png"), "cat");
  await symlink(path.join(home, "Documents"), path.join(home, "Pictures", "docs-link"));
  const file = path.join(root, "app-permissions.json");
  const make = async () => {
    const gate = new PermissionGate({ file, dataHome });
    gate.attach({ resolveMethod: (m) => METHODS[m], prompter });
    await gate.load();
    return gate;
  };
  const gate = await make();
  await gate.install({ appId: APP, name: "Viewer", trust: "local", permissions });
  const identity = { userId: "unix:1000", appId: APP, trust: "local", osUser: { home } };
  const ask = (g, method, params) => g.authorize(identity, METHODS[method], params);
  return { root, home, dataHome, file, gate, make, identity, ask, at: (...p) => path.join(home, ...p) };
}

test("a file picked in the system picker works, and only that file", async (t) => {
  const w = await world(t);
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Documents", "picked.txt") })).ok, false, "nothing before the pick");
  assert.equal(await w.gate.allowPicked(APP, [w.at("Documents", "picked.txt")]), true);

  const ok = await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Documents", "picked.txt") });
  assert.deepEqual([ok.ok, ok.reason], [true, "picked"]);
  for (const params of [
    { filePath: w.at("Documents", "next-to-it.txt") },           // the file next to it
    { directoryPath: w.at("Documents") },                          // its folder
    { filePath: w.at("Documents", "picked.txt", "..", "secret.txt") },
  ]) {
    const method = params.directoryPath ? "FileManagerRpc.listDirectory" : "FileManagerRpc.readFile";
    assert.equal((await w.ask(w.gate, method, params)).ok, false, JSON.stringify(params));
  }
  // Picked to open is read only; a save location (or writable pick) may be written.
  assert.equal((await w.ask(w.gate, "FileManagerRpc.writeFile", { filePath: w.at("Documents", "picked.txt"), content: "x" })).ok, false);
  await w.gate.allowPicked(APP, [w.at("Documents", "picked.txt")], { writable: true });
  assert.equal((await w.ask(w.gate, "FileManagerRpc.writeFile", { filePath: w.at("Documents", "picked.txt"), content: "x" })).ok, true);
  // A file named in a non-files call (the clipboard's image) is covered by the pick too.
  assert.equal(w.gate.decide(w.identity, METHODS["ClipboardRpc.writeImage"], { imagePath: w.at("Documents", "picked.txt") }).reason, "NOT_GRANTED");
  assert.equal(w.gate.decide(w.identity, METHODS["ClipboardRpc.writeImage"], { imagePath: w.at("Documents", "secret.txt") }).reason, "FILE_NOT_GRANTED");
  // Picks belong to the app they were made for.
  const other = { ...w.identity, appId: "local.me.Other" };
  assert.equal((await w.gate.authorize(other, METHODS["FileManagerRpc.readFile"], { filePath: w.at("Documents", "picked.txt") })).ok, false);
});

test("an ungranted folder is refused, also through a link or a relative path", async (t) => {
  const w = await world(t, { permissions: ["file-picker", "files.read:Pictures"], prompter: async () => "always" });
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Pictures", "cat.png") })).ok, true);
  const refused = await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Documents", "secret.txt") });
  assert.deepEqual([refused.ok, refused.reason], [false, "OUT_OF_SCOPE"]);
  // Pictures/docs-link -> Documents: lexically inside Pictures, really in Documents.
  const linked = await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Pictures", "docs-link", "secret.txt") });
  assert.deepEqual([linked.ok, linked.reason], [false, "LINK_LEAVES_GRANT"]);
  const relative = await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: "Pictures/cat.png" });
  assert.deepEqual([relative.ok, relative.reason], [false, "PATH_NOT_ABSOLUTE"]);
  // A picked folder cannot be left through a link either.
  await w.gate.allowPicked(APP, [w.at("Pictures")], { folder: true });
  await w.gate.revoke(APP, "files.read:Pictures");
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Pictures", "cat.png") })).reason, "picked");
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Pictures", "docs-link", "secret.txt") })).ok, false);
});

test("a granted folder works (asked once), read only unless readwrite; the app's own folder always works", async (t) => {
  let asked = 0;
  const w = await world(t, { permissions: ["files.read:Pictures"], prompter: async () => { asked += 1; return "always"; } });
  const first = await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Pictures", "cat.png") });
  const again = await w.ask(w.gate, "FileManagerRpc.listDirectory", { directoryPath: w.at("Pictures") });
  assert.deepEqual([first.ok, again.ok, again.reason, asked], [true, true, "granted", 1]);
  assert.equal((await w.ask(w.gate, "FileManagerRpc.writeFile", { filePath: w.at("Pictures", "cat.png"), content: "x" })).ok, false);
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: w.at("Music") })).ok, false);

  // Its own data folder: no grant, no prompt, read and write; another app's is refused.
  const own = path.join(w.dataHome, "appmage", "app-data", APP);
  assert.equal(appDataFolder(APP, w.dataHome), installedDataFolder(w.dataHome, APP), "the folder AppPackages creates at install");
  assert.equal(appDataFolder(APP, w.dataHome), own);
  assert.throws(() => appDataFolder("../escape", w.dataHome), { code: "INVALID_APP_ID" });
  await mkdir(own, { recursive: true });
  const write = await w.ask(w.gate, "FileManagerRpc.writeFile", { filePath: path.join(own, "notes.json"), content: "{}" });
  assert.deepEqual([write.ok, write.reason, asked], [true, "own-data", 1]);
  const neighbour = path.join(w.dataHome, "appmage", "app-data", "local.me.Other", "notes.json");
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: neighbour })).ok, false);
});

test("taking access back works from the next call: picks, remembered picks and folder grants", async (t) => {
  const w = await world(t, { permissions: ["file-picker", "files.read:Pictures"], prompter: async () => "always" });
  const picked = w.at("Documents", "picked.txt");
  const cat = w.at("Pictures", "cat.png");
  await w.gate.allowPicked(APP, [picked], { remember: true });
  assert.equal((await w.ask(w.gate, "FileManagerRpc.readFile", { filePath: cat })).ok, true);
  assert.deepEqual(w.gate.describe(APP).files, [{ path: picked, folder: false, writable: false, remembered: true }]);

  // Remembered: still there for a new session (a new gate reading the same store).
  const later = await w.make();
  assert.equal((await w.ask(later, "FileManagerRpc.readFile", { filePath: picked })).ok, true);
  await later.forgetPicked(APP, picked);
  assert.equal((await w.ask(later, "FileManagerRpc.readFile", { filePath: picked })).ok, false);
  assert.deepEqual(JSON.parse(await readFile(w.file, "utf8")).apps[APP].picked, []);

  // A session pick is not written down, and forgetting all of them drops it.
  await later.allowPicked(APP, [picked]);
  assert.deepEqual(JSON.parse(await readFile(w.file, "utf8")).apps[APP].picked, []);
  await later.forgetPicked(APP);
  assert.equal((await w.ask(later, "FileManagerRpc.readFile", { filePath: picked })).ok, false);

  // A folder grant revoked: refused at once (it asks again at the next use).
  await later.revoke(APP, "files.read:Pictures");
  const gone = later.decide(w.identity, METHODS["FileManagerRpc.readFile"], { filePath: cat });
  assert.equal(gone.ok, false);
  // Uninstalling forgets everything picked.
  await later.allowPicked(APP, [picked]);
  await later.remove(APP);
  assert.equal(later.describe(APP), null);
  assert.equal(await later.allowPicked(APP, [picked]), false, "not an installed app: nothing recorded");
});

test("FileManagerRpc.pickFiles records exactly the picked, real paths for an installed app", async (t) => {
  const w = await world(t);
  const saved = permissionGate.file;
  Object.defineProperty(permissionGate, "file", { configurable: true, get: () => w.file });
  t.after(() => { delete permissionGate.file; assert.equal(permissionGate.file, saved); });
  await permissionGate.install({ appId: APP, name: "Viewer", trust: "local", permissions: ["file-picker"] });
  t.after(() => permissionGate.remove(APP));

  const requests = [];
  const real = w.at("Documents", "picked.txt");
  let answer = { paths: [real], remember: false }; // the picker answers with real places
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.appServer = { getService: async (name) => (name === "OSIdentityService" ? { requireCurrentUser: () => ({ home: w.home, uid: 1000 }) } : {}) };
  rpc.filePicker = async (request) => { requests.push(request); return answer; };

  const result = await rpc.pickFiles({ mode: "open-file", multiSelect: false, filters: [], writable: false }, { identity: w.identity });
  assert.deepEqual(result, { paths: [real], path: real, remembered: false });
  assert.deepEqual([requests[0].appName, requests[0].offerRemember], ["Viewer", true]);
  assert.deepEqual(permissionGate.describe(APP).files, [{ path: real, folder: false, writable: false, remembered: false }]);
  assert.equal((await permissionGate.authorize(w.identity, METHODS["FileManagerRpc.readFile"], { filePath: real })).ok, true);
  assert.equal((await permissionGate.authorize(w.identity, METHODS["FileManagerRpc.readFile"], { filePath: w.at("Documents", "secret.txt") })).ok, false);

  answer = { paths: [w.at("Pictures", "docs-link", "picked.txt")], remember: false }; // it became a link after the person chose
  await assert.rejects(rpc.pickFiles({ mode: "open-file", multiSelect: false, filters: [], writable: false }, { identity: w.identity }), { code: "PLACE_CHANGED" });
  assert.equal(permissionGate.describe(APP).files.length, 1);

  answer = null; // cancelled: nothing more granted
  assert.equal(await rpc.pickFiles({ mode: "open-file", multiSelect: false, filters: [], writable: false }, { identity: w.identity }), null);
  assert.equal(permissionGate.describe(APP).files.length, 1);

  // A built-in app picks too, but nothing is recorded for it (system callers need no grant).
  answer = { paths: [w.at("Documents", "secret.txt")], remember: true };
  const builtIn = { userId: "unix:1000", appId: "org.appmage.Agent" };
  const own = await rpc.pickFiles({ mode: "open-file", multiSelect: false, filters: [], writable: false }, { identity: builtIn });
  assert.equal(own.remembered, false);
  assert.equal(requests.at(-1).offerRemember, false);
});

const COPY = { metadata: { permission: "files.readwrite", paths: { sourcePath: "read", targetPath: "write" } } };
const LIST = { metadata: { permission: "files.read", paths: { directoryPath: "read" } } };
const READ = { metadata: { permission: "files.read", paths: { filePath: "read" } } };
const WRITE = { metadata: { permission: "files.readwrite", paths: { filePath: "write" } } };

test("no file permission covers secrets, other apps' files or what runs by itself", async (t) => {
  const w = await world(t, { permissions: ["files.read", "files.readwrite", "file-picker"] });
  await w.gate.grant(APP, "files.read");
  await w.gate.grant(APP, "files.readwrite");
  const ask = (descriptor, params) => w.gate.authorize(w.identity, descriptor, params);
  assert.equal((await ask(WRITE, { filePath: w.at("Documents", "new.txt") })).ok, true, "an unscoped grant works for ordinary files");
  assert.equal((await ask(LIST, { directoryPath: w.home })).ok, true, "listing the home folder names no secret's content");
  const places = [[".ssh", "id_ed25519"], [".ssh", "config"], [".bashrc"], [".profile"], [".zshrc"], [".config", "autostart", "x.desktop"], [".config", "systemd", "user", "x.service"],
    [".local", "share", "applications", "x.desktop"], [".local", "share", "appmage", "apps", "local.me.Other", "state.json"], [".local", "share", "appmage", "app-data", "local.me.Other", "notes.json"],
    [".local", "share", "appmage", "app-permissions.json"]];
  for (const place of places) {
    for (const descriptor of [READ, WRITE]) {
      const decision = await ask(descriptor, { filePath: w.at(...place) });
      assert.deepEqual([decision.ok, decision.reason], [false, "PROTECTED_PLACE"], `${place.join("/")} ${descriptor.metadata.permission}`);
    }
  }
  // Picking a protected file does not open it either.
  await w.gate.allowPicked(APP, [w.at(".ssh", "id_ed25519")], { writable: true });
  assert.equal((await ask(READ, { filePath: w.at(".ssh", "id_ed25519") })).ok, false);
  // The app's own data folder stays its own.
  const own = appDataFolder(APP, w.dataHome);
  await mkdir(own, { recursive: true });
  assert.equal((await ask(WRITE, { filePath: path.join(own, "notes.json") })).ok, true);
  // A folder that holds protected places is not written or handed over as a whole.
  assert.equal((await ask(COPY, { sourcePath: w.at("Documents"), targetPath: w.home })).reason, "PROTECTED_PLACE");
  assert.equal((await ask({ metadata: { permission: "files.read" } }, { sourcePath: w.home })).reason, "PROTECTED_PLACE", "an input without a declared use counts as the whole folder");
});

test("protected places are refused by their real path too", async (t) => {
  const w = await world(t, { permissions: ["files.read"] });
  await w.gate.grant(APP, "files.read");
  await mkdir(w.at(".ssh"));
  await writeFile(w.at(".ssh", "id_ed25519"), "x");
  await symlink(w.at(".ssh"), w.at("Documents", "notes"));
  assert.equal((await w.gate.authorize(w.identity, READ, { filePath: w.at("Documents", "notes", "id_ed25519") })).ok, false, "a link to a protected place");
  // The protected place itself is a link to an ordinary folder.
  await mkdir(w.at("Documents", "gnupg"));
  await writeFile(w.at("Documents", "gnupg", "key"), "x");
  await symlink(w.at("Documents", "gnupg"), w.at(".gnupg"));
  assert.equal((await w.gate.authorize(w.identity, READ, { filePath: w.at("Documents", "gnupg", "key") })).ok, false, "where a protected link points");
  assert.equal((await w.gate.authorize(w.identity, READ, { filePath: w.at("Documents", "picked.txt") })).ok, true);
});

test("a second folder the app declared is asked for; one it did not declare is refused", async (t) => {
  const asked = [];
  const w = await world(t, { permissions: ["files.read:Pictures", "files.read:Music"], prompter: async (request) => { asked.push(request.permission); return "always"; } });
  await w.gate.grant(APP, "files.read:Pictures");
  await writeFile(w.at("Music", "a.txt"), "a");
  const ask = (...p) => w.gate.authorize(w.identity, READ, { filePath: w.at(...p) });
  assert.equal((await ask("Pictures", "cat.png")).ok, true);
  assert.equal(asked.length, 0);
  assert.equal((await ask("Music", "a.txt")).ok, true);
  assert.equal(asked.length, 1);
  assert.deepEqual([(await ask("Documents", "picked.txt")).reason, asked.length], ["OUT_OF_SCOPE", 1]);
});
