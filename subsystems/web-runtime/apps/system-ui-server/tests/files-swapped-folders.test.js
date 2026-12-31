// A folder that is swapped for a link while a file call works leads nowhere: nothing outside is made, changed, read or deleted.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { transferControls, transferEntries } from "../src/server/helpers/background-file-transfer.js";
import { publishEntry, verifyEntries } from "../src/server/helpers/file-entry-publication.js";
import { removeTree } from "../src/server/helpers/open-places.js";
import { PermissionGate } from "../src/server/permissions/PermissionGate.js";

const HELPER = path.resolve(import.meta.dir, "../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py");
const publish = (source, destination, options) => publishEntry(source, destination, { ...options, helperPath: HELPER });
const verify = (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath: HELPER });
const APP = "com.example.notes";
let root, own, outside, src, dst, before;

/** Everything below a folder with its content, permissions and links. */
const picture = (folder) => fs.readdirSync(folder, { recursive: true }).sort().map((name) => {
  const file = path.join(folder, name), info = fs.lstatSync(file);
  return [name, info.mode, info.isFile() ? fs.readFileSync(file, "utf8") : info.isSymbolicLink() ? fs.readlinkSync(file) : null];
});
/** The folder is moved away and a link to the outside folder takes its place. */
const swap = (folder, to = outside) => { fs.renameSync(folder, path.join(own, `away-${fs.readdirSync(own).length}`)); fs.symlinkSync(to, folder); };
/** Runs `change(count)` at every step of a copy. */
const atEachStep = (change) => { let count = 0; return { ...transferControls(), checkpoint: async () => { change(count += 1); } }; };
const stage = () => fs.readdirSync(dst).find((name) => name.startsWith(".appmage-transfer-"));

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "appmage-swap-")));
  own = path.join(root, "home/.local/share/appmage/app-data", APP); outside = path.join(root, "home/private");
  src = path.join(own, "src"); dst = path.join(own, "dst");
  await mkdir(path.join(src, "tree/sub"), { recursive: true }); await mkdir(dst); await mkdir(path.join(outside, "sub"), { recursive: true });
  await writeFile(path.join(src, "tree/a.txt"), "from the app"); await writeFile(path.join(src, "tree/sub/b.txt"), "from the app"); await writeFile(path.join(src, "tree/sub/c.txt"), "from the app");
  await writeFile(path.join(outside, "keep.txt"), "private"); await writeFile(path.join(outside, "sub/keep.txt"), "private");
  fs.chmodSync(path.join(outside, "sub"), 0o750);
  before = picture(outside);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const outsideIsUntouched = () => expect(picture(outside)).toEqual(before);

// (a), (b) and (c) are tried at each step of the copy, so no moment is left out.
const STEPS = 12;
for (const [what, change] of [
  ["the destination folder", () => dst],
  ["the folder the copy is prepared in", () => stage() && path.join(dst, stage())],
  ["a folder inside the prepared copy", () => stage() && path.join(dst, stage(), "sub")],
]) {
  test(`${what} is swapped during a copy: nothing outside changes`, async () => {
    let swapped = 0;
    for (let step = 1; step <= STEPS; step += 1) {
      const { results } = await transferEntries({ sources: [path.join(src, "tree")], destinationDirectory: dst, publish, controls: atEachStep((count) => {
        const folder = count === step && change();
        if (folder && fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) { swap(folder); swapped += 1; }
      }) });
      expect(["copied", "failed"]).toContain(results[0].state);
      outsideIsUntouched();
      fs.rmSync(dst, { recursive: true, force: true }); fs.mkdirSync(dst);
    }
    expect(swapped).toBeGreaterThan(2);
  });
}

test("a folder is swapped while the prepared copy is cleaned up: nothing outside is deleted", async () => {
  for (const name of ["rm", "unlink", "rmdir", "readdir"]) {
    const real = fs.promises[name]; let done = false;
    fs.promises[name] = async (...args) => {
      const prepared = stage() && path.join(dst, stage(), "sub");
      if (!done && prepared && fs.lstatSync(prepared, { throwIfNoEntry: false })?.isDirectory()) { done = true; swap(prepared); }
      return real(...args);
    };
    try {
      let steps = 0;
      const controls = { ...transferControls(), checkpoint: async () => { if ((steps += 1) > 9) throw Object.assign(new Error("stop"), { code: "CANCELLED" }); } };
      const { results } = await transferEntries({ sources: [path.join(src, "tree")], destinationDirectory: dst, publish, controls });
      expect(results[0].state).toBe("cancelled");
    } finally { fs.promises[name] = real; }
    outsideIsUntouched();
    fs.rmSync(dst, { recursive: true, force: true }); fs.mkdirSync(dst);
  }
});

// ---- between the permission gate and the work ------------------------------------------------------------------------

const withApproved = await import("../src/server/permissions/ApprovedPlaces.js").then((module) => module.withApprovedPlaces, () => (_places, run) => run());
/** Asks the gate about a call of an installed app, changes something, then does the work the way the router does. */
async function afterTheGate({ params, paths, permission = "files.readwrite" }, change, work) {
  const home = path.join(root, "home"), gate = new PermissionGate({ file: path.join(root, "permissions.json"), dataHome: path.join(home, ".local/share") });
  const answer = await gate.authorize({ appId: APP, trust: "local", osUser: { home } }, { metadata: { permission, paths } }, params);
  expect(answer).toMatchObject({ ok: true, reason: "own-data" });
  change();
  return withApproved(answer.places, work);
}
const copyCall = () => ({ params: { sourcePaths: [path.join(src, "tree")], targetDirectory: dst }, paths: { "sourcePaths[]": "read-tree", targetDirectory: "write" } });
const copy = () => transferEntries({ sources: [path.join(src, "tree")], destinationDirectory: dst, publish }).catch((error) => ({ error }));

test("the destination is swapped after the permission was given: nothing is copied there", async () => {
  const { error } = await afterTheGate(copyCall(), () => swap(dst), copy);
  outsideIsUntouched();
  expect(error?.code).toBe("DESTINATION_MISSING");
});

test("the source's folder is swapped after the permission was given: nothing outside is copied", async () => {
  await mkdir(path.join(outside, "tree")); await writeFile(path.join(outside, "tree/secret.txt"), "private"); before = picture(outside);
  const { results } = await afterTheGate(copyCall(), () => swap(src), copy);
  outsideIsUntouched();
  expect(results[0].state).toBe("failed");
  expect(fs.readdirSync(dst)).toEqual([]);
});

test("a file the gate was not asked about is refused for an installed app", async () => {
  const { results } = await afterTheGate(copyCall(), () => {}, () => transferEntries({ sources: [path.join(outside, "keep.txt")], destinationDirectory: dst, publish }));
  expect(results[0]).toMatchObject({ state: "failed", code: "PLACE_NOT_APPROVED" });
});

test("a link is moved and copied as the link; an ordinary copy still works through a folder that is a link", async () => {
  await writeFile(path.join(own, "real.txt"), "text"); fs.symlinkSync("../real.txt", path.join(src, "link")); fs.symlinkSync(dst, path.join(own, "short"));
  const { results } = await transferEntries({ sources: [path.join(src, "link"), path.join(src, "tree")], destinationDirectory: path.join(own, "short"), publish });
  expect(results.map((item) => item.state)).toEqual(["copied", "copied"]);
  expect(results[1].target).toBe(path.join(own, "short/tree"));
  expect(fs.readlinkSync(path.join(dst, "link"))).toBe("../real.txt");
  expect(await readFile(path.join(dst, "tree/sub/b.txt"), "utf8")).toBe("from the app");
});

/** A file system whose inode numbers change between two lookups (FAT and exFAT when memory is short, FUSE). */
async function withChangingNumbers(work, type = 0x2011bab0) {
  const { lstat, stat, statfs, open } = fs.promises; let next = 1e6;
  const other = (info) => { info.ino = next += 1; return info; };
  Object.assign(fs.promises, {
    lstat: async (...args) => other(await lstat(...args)), stat: async (...args) => other(await stat(...args)),
    statfs: async (...args) => Object.assign(await statfs(...args), { type }),
    open: async (...args) => { const handle = await open(...args), real = handle.stat.bind(handle); handle.stat = async (...given) => other(await real(...given)); return handle; },
  });
  try { return await work(); } finally { Object.assign(fs.promises, { lstat, stat, statfs, open }); }
}

test("a folder is copied and moved where inode numbers change (FAT, exFAT, FUSE)", async () => {
  fs.chmodSync(path.join(src, "tree/sub"), 0o500);
  try {
    const run = (options) => withChangingNumbers(() => transferEntries({ sources: [path.join(src, "tree")], destinationDirectory: dst, publish, ...options }));
    expect((await run()).results[0]).toMatchObject({ state: "copied" });
    expect(await readFile(path.join(dst, "tree/sub/c.txt"), "utf8")).toBe("from the app");
    expect(fs.statSync(path.join(dst, "tree/sub")).mode & 0o777).toBe(0o500);
    fs.chmodSync(path.join(dst, "tree/sub"), 0o700); fs.rmSync(path.join(dst, "tree"), { recursive: true }); fs.chmodSync(path.join(src, "tree/sub"), 0o700);
    let first = true; // to another disk: copied, then the source is removed
    const across = async (...args) => { if (first) { first = false; throw Object.assign(new Error("other disk"), { code: "EXDEV" }); } return publish(...args); };
    expect((await run({ move: true, publish: across, verify })).results[0]).toMatchObject({ state: "moved", code: null });
    expect(fs.existsSync(path.join(src, "tree"))).toBe(false);
    expect((await run({ sources: [path.join(dst, "tree")], destinationDirectory: src, move: true })).results[0]).toMatchObject({ state: "moved", code: null });
  } finally { for (const at of [src, dst]) if (fs.existsSync(path.join(at, "tree/sub"))) fs.chmodSync(path.join(at, "tree/sub"), 0o700); }
});

test("where inode numbers stay, another folder in the place of the one that was looked at is still noticed", async () => {
  const { results } = await transferEntries({ sources: [path.join(src, "tree")], destinationDirectory: dst, publish, controls: atEachStep((count) => {
    if (count === 2) { fs.renameSync(path.join(src, "tree"), path.join(src, "old")); fs.cpSync(path.join(src, "old"), path.join(src, "tree"), { recursive: true, preserveTimestamps: true }); }
  }) });
  expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_CHANGED" });
});

test("a folder of any depth, with any names in it, can be deleted; a closed one only with force", async () => {
  const top = path.join(own, "deep");
  await mkdir(top);
  let at = top;
  for (let i = 0; i < 1000; i += 1) { at += "/l"; fs.mkdirSync(at); if (i % 100 === 0) fs.symlinkSync(outside, `${at}/link`); }
  fs.mkdirSync(Buffer.concat([Buffer.from(`${top}/`), Buffer.from([0x66, 0xfc, 0x72])])); // "für" as old zip files have it
  fs.writeFileSync(Buffer.concat([Buffer.from(`${top}/`), Buffer.from([0x66, 0xfc, 0x72]), Buffer.from("/"), Buffer.from([0xe4])]), "x");
  const handles = fs.readdirSync("/proc/self/fd").length;
  await removeTree(top);
  expect(fs.existsSync(top)).toBe(false); expect(fs.readdirSync(own)).toEqual(expect.not.arrayContaining(["deep"]));
  expect(fs.readdirSync("/proc/self/fd").length).toBe(handles);
  await mkdir(path.join(top, "closed/in"), { recursive: true }); fs.chmodSync(path.join(top, "closed"), 0o500);
  if (process.getuid()) await expect(removeTree(top)).rejects.toMatchObject({ code: "EACCES" });
  await removeTree(top, { force: true }); expect(fs.existsSync(top)).toBe(false);
  await removeTree(top); // nothing there: no error
  outsideIsUntouched();
});
