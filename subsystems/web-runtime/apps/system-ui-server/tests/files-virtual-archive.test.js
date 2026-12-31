import { test, expect, setDefaultTimeout } from "bun:test";

// Each test builds and reads real archives through child processes: slow on a loaded machine.
setDefaultTimeout(30_000);
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, symlink, chmod, rename, lstat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { VirtualArchiveStore, findArchiveSegment, normalizeMemberName } from "../src/server/helpers/virtual-archive.js";
import FileManagerService from "../src/server/services/FileManagerService.js";

// Virtual archive browsing/preview with the REAL libarchive helper and real archives; nothing here is mocked
const HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-archive-entry.py", import.meta.url));

async function area(limits = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-varchive-"));
  const cache = path.join(root, "cache");
  const store = new VirtualArchiveStore({ cacheRoot: cache, helperPath: HELPER, ...limits });
  return { root, cache, store, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const python = (code, input, ...args) => execFileSync("python3", ["-I", "-c", code, ...args], { encoding: "utf8", input });

function zipOf(target, members) {
  python(`
import sys, json, zipfile
target = sys.argv[1]
with zipfile.ZipFile(target, "w") as z:
    for name, data in json.load(sys.stdin):
        z.writestr(name, data)
`, JSON.stringify(members), target);
}

test("listing is structured and exact for spaced, dashed, quoted, unicode and nested names, with implied folders", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "a.zip");
    zipOf(archive, [["a b.txt", "1"], ["-dash.txt", "22"], ["it's \"q\".txt", "333"], ["ünï/日本.txt", "4444"], ["deep/er/file.bin", "5"]]);
    const { children } = await a.store.listDirectory(archive, "");
    expect(children.map(c => c.name)).toEqual(["-dash.txt", "a b.txt", "deep", "it's \"q\".txt", "ünï"].sort((x, y) => x.localeCompare(y)));
    expect(children.find(c => c.name === "a b.txt")).toMatchObject({ size: 1, isDir: false, type: "file" });
    expect(children.find(c => c.name === "deep")).toMatchObject({ isDir: true });
    expect((await a.store.listDirectory(archive, "deep/er")).children.map(c => c.name)).toEqual(["file.bin"]);
    expect((await a.store.listDirectory(archive, "ünï")).children.map(c => c.name)).toEqual(["日本.txt"]);
    await expect(a.store.listDirectory(archive, "missing")).rejects.toMatchObject({ code: "ENTRY_NOT_FOUND" });
    expect(await readFile(await a.store.extract(archive, "a b.txt"), "utf8")).toBe("1");
    expect(await readFile(await a.store.extract(archive, "ünï/日本.txt"), "utf8")).toBe("4444");
    expect(await readFile(await a.store.extract(archive, "-dash.txt"), "utf8")).toBe("22");
  } finally { await a.cleanup(); }
});

test("names that cannot be represented safely are counted and never listed or readable", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "hostile.zip");
    zipOf(archive, [["ok.txt", "ok"], ["../escape.txt", "x"], ["/abs.txt", "x"], ["a/../../b.txt", "x"], ["dup.txt", "one"], ["dup.txt", "two"]]);
    const { children, unsupportedEntries } = await a.store.listDirectory(archive, "");
    expect(unsupportedEntries).toBeGreaterThanOrEqual(3);
    expect(children.map(c => c.name).sort()).toEqual(["dup.txt", "ok.txt"]);
    await expect(a.store.extract(archive, "../escape.txt")).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(a.store.extract(archive, "/abs.txt")).rejects.toMatchObject({ code: "INVALID_PATH" });
    await expect(a.store.extract(archive, "dup.txt")).rejects.toMatchObject({ code: "ENTRY_AMBIGUOUS" });
    expect(await readFile(await a.store.extract(archive, "ok.txt"), "utf8")).toBe("ok");
    // a backslash name (kept verbatim by tar) is not representable either
    const src = path.join(a.root, "bs"); await mkdir(src);
    await writeFile(path.join(src, "back\\slash.txt"), "x");
    const tarred = path.join(a.root, "bs.tar");
    execFileSync("tar", ["-cf", tarred, "-C", src, "."]);
    const bs = await a.store.listDirectory(tarred, "");
    expect(bs.unsupportedEntries).toBe(1);
    expect(bs.children).toEqual([]);
    expect(normalizeMemberName("./x//y/")).toBeNull();
    expect(normalizeMemberName("./x/y/")).toBe("x/y");
  } finally { await a.cleanup(); }
});

test("a symlink or hardlink member is refused, never followed to the file it points at (the old extractor served it)", async () => {
  const a = await area();
  try {
    const secret = path.join(a.root, "secret.txt");
    await writeFile(secret, "TOP SECRET");
    const src = path.join(a.root, "src"); await mkdir(src);
    await symlink(secret, path.join(src, "link.txt"));
    await writeFile(path.join(src, "real.txt"), "real");
    execFileSync("ln", [path.join(src, "real.txt"), path.join(src, "hard.txt")]);
    const archive = path.join(a.root, "links.tar");
    execFileSync("tar", ["-cf", archive, "-C", src, "link.txt", "real.txt", "hard.txt"]);
    const listed = (await a.store.listDirectory(archive, "")).children;
    expect(listed.find(c => c.name === "link.txt").type).toBe("symlink");
    await expect(a.store.extract(archive, "link.txt")).rejects.toMatchObject({ code: "ENTRY_NOT_REGULAR" });
    await expect(a.store.extract(archive, "hard.txt")).rejects.toMatchObject({ code: "ENTRY_NOT_REGULAR" });
    const real = await a.store.extract(archive, "real.txt");
    expect((await lstat(real)).isSymbolicLink()).toBe(false);
    expect(await readFile(real, "utf8")).toBe("real");
    // nothing in the private cache is a link
    for (const folder of await readdir(a.cache)) for (const file of await readdir(path.join(a.cache, folder))) expect((await lstat(path.join(a.cache, folder, file))).isSymbolicLink()).toBe(false);
  } finally { await a.cleanup(); }
});

test("the cache is private, derived from identity, and a loose or foreign root fails closed", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "p.zip"); zipOf(archive, [["f.txt", "x"]]);
    const file = await a.store.extract(archive, "f.txt");
    expect(file.startsWith(await a.store.rootRealpath())).toBe(true);
    const rootInfo = await stat(a.cache);
    expect(rootInfo.mode & 0o777).toBe(0o700);
    expect(path.basename(file)).toBe("member.txt");                       // never a member-derived name
    // a group-writable pre-existing root is tightened, not trusted
    await chmod(a.cache, 0o777);
    await a.store.ensureRoot();
    expect((await stat(a.cache)).mode & 0o777).toBe(0o700);
    // a symlinked root is refused
    const victim = path.join(a.root, "victim"); await mkdir(victim);
    const linked = path.join(a.root, "linked-cache"); await symlink(victim, linked);
    const bad = new VirtualArchiveStore({ cacheRoot: linked, helperPath: HELPER });
    await expect(bad.extract(archive, "f.txt")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect(await readdir(victim)).toEqual([]);
    // a root owned by someone else is refused
    const foreign = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: HELPER, uid: (process.getuid() + 1) });
    await expect(foreign.extract(archive, "f.txt")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
  } finally { await a.cleanup(); }
});

test("a replaced archive is never served from the older cache entry", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "r.zip");
    zipOf(archive, [["same.txt", "OLD CONTENT"]]);
    const first = await a.store.extract(archive, "same.txt");
    expect(await readFile(first, "utf8")).toBe("OLD CONTENT");
    // replace with a different archive of the same name and the same member name, even keeping the size and mtime shape
    const next = path.join(a.root, "r.next.zip");
    zipOf(next, [["same.txt", "NEW CONTENT"]]);
    await rename(next, archive);
    const second = await a.store.extract(archive, "same.txt");
    expect(await readFile(second, "utf8")).toBe("NEW CONTENT");
    expect(second).not.toBe(first);
    expect((await a.store.statEntry(archive, "same.txt")).size).toBe("NEW CONTENT".length);
  } finally { await a.cleanup(); }
});

test("a read against a listing whose archive changed is refused by the helper and retried once against the new listing", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "c.zip");
    zipOf(archive, [["m.txt", "before"]]);
    const listing = await a.store.listing(archive);
    const entry = listing.entries.get("m.txt");
    const replacement = path.join(a.root, "c.next.zip");
    zipOf(replacement, [["pad.txt", "padding"], ["m.txt", "after"]]);
    await rename(replacement, archive);
    // direct helper call with the old identity: refused, nothing written
    const out = path.join(a.root, "stale.out");
    let result;
    try { execFileSync("python3", ["-I", HELPER, "read", archive, "--index", String(entry.index), "--name-b64", entry.nameB64, "--out", out, "--max-bytes", "1000", "--expect", listing.key]); } catch (error) { result = JSON.parse(error.stdout.toString()); }
    expect(result).toMatchObject({ success: false, code: "ARCHIVE_CHANGED" });
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
    // through the store the stale listing is dropped and the current member is served
    expect(await readFile(await a.store.extract(archive, "m.txt"), "utf8")).toBe("after");
  } finally { await a.cleanup(); }
});

test("concurrent reads of one member share one extraction and leave no staging files", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "k.zip"); zipOf(archive, [["big.txt", "x".repeat(200_000)]]);
    const results = await Promise.all(Array.from({ length: 12 }, () => a.store.extract(archive, "big.txt")));
    expect(new Set(results).size).toBe(1);
    expect((await stat(results[0])).size).toBe(200_000);
    for (const folder of await readdir(a.cache)) expect((await readdir(path.join(a.cache, folder))).filter(name => name.startsWith(".stage-"))).toEqual([]);
  } finally { await a.cleanup(); }
});

test("size, entry and time bounds fail explicitly and clean up", async () => {
  const a = await area({ maxMemberBytes: 10, maxEntries: 3 });
  try {
    const archive = path.join(a.root, "b.zip");
    zipOf(archive, [["small.txt", "tiny"], ["huge.txt", "x".repeat(100)], ["c.txt", "c"], ["d.txt", "d"], ["e.txt", "e"]]);
    // more entries than the cap: refused outright, never served as a partial membership
    await expect(a.store.listing(archive)).rejects.toMatchObject({ code: "TOO_MANY_ENTRIES" });
    await expect(a.store.extract(archive, "small.txt")).rejects.toMatchObject({ code: "TOO_MANY_ENTRIES" });
    const roomy = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: HELPER, maxMemberBytes: 10 });
    expect((await roomy.listing(archive)).truncated).toBe(false);
    await expect(roomy.extract(archive, "huge.txt")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(await readFile(await roomy.extract(archive, "small.txt"), "utf8")).toBe("tiny");
    // a helper that never answers is killed at the deadline
    const hang = path.join(a.root, "hang.py");
    await writeFile(hang, "import time\ntime.sleep(60)\n");
    const slow = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: hang, listDeadlineMs: 200 });
    const started = Date.now();
    await expect(slow.listing(archive)).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    expect(Date.now() - started).toBeLessThan(5000);
  } finally { await a.cleanup(); }
});

test("a non-archive, missing or unsupported path is reported, and findArchiveSegment is async and exact", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "s.zip"); zipOf(archive, [["d/f.txt", "x"]]);
    expect(await findArchiveSegment(path.join(archive, "d", "f.txt"))).toEqual({ archivePath: archive, virtualPath: "d/f.txt" });
    expect(await findArchiveSegment(archive)).toEqual({ archivePath: archive, virtualPath: "" });
    expect(await findArchiveSegment(path.join(a.root, "nowhere", "x"))).toBeNull();
    await writeFile(path.join(a.root, "plain.txt"), "t");
    expect(await findArchiveSegment(path.join(a.root, "plain.txt"))).toBeNull();
    await expect(a.store.listing(path.join(a.root, "plain.txt"))).rejects.toMatchObject({ code: "ARCHIVE_UNSUPPORTED" });
    await expect(a.store.listing(path.join(a.root, "gone.zip"))).rejects.toMatchObject({ code: "ARCHIVE_NOT_FOUND" });
    await writeFile(path.join(a.root, "bad.zip"), "this is not a zip at all");
    await expect(a.store.listing(path.join(a.root, "bad.zip"))).rejects.toMatchObject({ code: expect.stringMatching(/ARCHIVE_(UNSUPPORTED|CORRUPT)/u) });
  } finally { await a.cleanup(); }
});

test("FileManagerService delegates to the store and keeps no shared /tmp cache or synchronous file access in the virtual layer", async () => {
  const a = await area();
  try {
    const service = Object.create(FileManagerService.prototype);
    service.virtualArchives = a.store;
    const archive = path.join(a.root, "svc.zip"); zipOf(archive, [["d/x.txt", "svc"]]);
    expect(await service.findArchiveSegment(path.join(archive, "d"))).toEqual({ archivePath: archive, virtualPath: "d" });
    expect((await service.listArchiveDirectory(archive, "d")).map(entry => entry.name)).toEqual(["x.txt"]);
    expect(await service.statArchiveEntry(archive, "d")).toMatchObject({ isDir: true });
    expect(await readFile(await service.extractVirtualFile(archive, "d/x.txt"), "utf8")).toBe("svc");
    const source = await readFile(fileURLToPath(new URL("../src/server/services/FileManagerService.js", import.meta.url)), "utf8");
    const layer = source.slice(source.indexOf("// --- Virtual Archive Filesystem Layer"), source.indexOf("function moveError("));
    expect(layer).not.toMatch(/existsSync|statSync|mkdirSync|readdirSync|execSync|\bexec\(|bsdtar|\/tmp\//u);
    expect(source).not.toContain("appmage-archive-cache");
    const module = await readFile(fileURLToPath(new URL("../src/server/helpers/virtual-archive.js", import.meta.url)), "utf8");
    expect(module).not.toMatch(/existsSync|statSync|mkdirSync|readdirSync|execSync|\bexec\(|shell:\s*true/u);
  } finally { await a.cleanup(); }
});

// ---- review fixes: process lifecycle, cache trust, resource bounds, schema ----
import { existsSync } from "node:fs";

async function stubHelper(root, name, body) {
  const file = path.join(root, `${name}.py`);
  await writeFile(file, `import os, sys, time, json
REAL = ${JSON.stringify(HELPER)}
def real():
    os.execv(sys.executable, [sys.executable, "-I", REAL] + sys.argv[1:])
${body}
`);
  return file;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function pidOf(file) { for (let i = 0; i < 100; i++) { try { const text = await readFile(file, "utf8"); if (text.trim()) return Number(text); } catch { /* not yet */ } await new Promise(r => setTimeout(r, 20)); } throw new Error("no pid"); }
const stagingIn = async cache => { const found = []; for (const folder of await readdir(cache).catch(() => [])) for (const f of await readdir(path.join(cache, folder)).catch(() => [])) if (f.startsWith(".stage-")) found.push(path.join(cache, folder, f)); return found; };

test("a deadline or output overflow rejects only after the helper is confirmed dead, and staging is removed then", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "t.zip"); zipOf(archive, [["f.txt", "data"]]);
    const writer = await stubHelper(a.root, "writer", `
if sys.argv[1] == "list": real()
open(__file__ + ".pid", "w").write(str(os.getpid()))
out = sys.argv[sys.argv.index("--out") + 1]
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, b"partial")
time.sleep(60)
`);
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: writer, readDeadlineMs: 300 });
    await expect(store.extract(archive, "f.txt")).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    const pid = await pidOf(writer + ".pid");
    expect(alive(pid)).toBe(false);                              // rejection came after the confirmed exit
    expect(await stagingIn(a.cache)).toEqual([]);                // and only then was the staging file removed
    const noisy = await stubHelper(a.root, "noisy", `
if sys.argv[1] == "list": real()
open(__file__ + ".pid", "w").write(str(os.getpid()))
sys.stdout.write("x" * 200000); sys.stdout.flush()
time.sleep(60)
`);
    const flooded = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: noisy, readDeadlineMs: 20000 });
    await expect(flooded.extract(archive, "f.txt")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(alive(await pidOf(noisy + ".pid"))).toBe(false);
  } finally { await a.cleanup(); }
});

test("a writer that cannot be confirmed stopped is STOP_UNCONFIRMED and its staging file is left alone", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "u.zip"); zipOf(archive, [["f.txt", "data"]]);
    // a grandchild keeps the output pipe open after the helper is killed, so the exit of the whole run cannot be confirmed
    const stuck = await stubHelper(a.root, "stuck", `
if sys.argv[1] == "list": real()
import subprocess
out = sys.argv[sys.argv.index("--out") + 1]
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, b"partial")
subprocess.Popen(["sleep", "5"], stdout=sys.stdout)
time.sleep(60)
`);
    // The deadline outlasts the start of Python: ended before it, the helper would have no grandchild yet.
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: stuck, readDeadlineMs: 1500, killWaitMs: 300 });
    await expect(store.extract(archive, "f.txt")).rejects.toMatchObject({ code: "STOP_UNCONFIRMED" });
    expect((await stagingIn(a.cache)).length).toBe(1);           // never removed or published while its writer may still run
    await new Promise(r => setTimeout(r, 5300));
  } finally { await a.cleanup(); }
});

test("only one bounded JSON line with a matching exit status is trusted", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "v.zip"); zipOf(archive, [["f.txt", "data"]]);
    const cases = {
      "success line but failing exit": ["sys.stdout.write(json.dumps({'success': True, 'bytes': 4}) + '\\n')", "sys.exit(1)", "ARCHIVE_HELPER_FAILED"],
      "two result lines": ["sys.stdout.write(json.dumps({'success': True, 'bytes': 4}) + '\\n' + json.dumps({'success': True, 'bytes': 4}) + '\\n')", "sys.exit(0)", "ARCHIVE_HELPER_FAILED"],
      "garbage": ["sys.stdout.write('not json\\n')", "sys.exit(0)", "ARCHIVE_HELPER_FAILED"],
      "failure line with success exit": ["sys.stdout.write(json.dumps({'success': False, 'code': 'X'}) + '\\n')", "sys.exit(0)", "ARCHIVE_HELPER_FAILED"],
      "claimed size differs from the entry": ["sys.stdout.write(json.dumps({'success': True, 'bytes': 99}) + '\\n')", "sys.exit(0)", "ARCHIVE_CORRUPT"]
    };
    for (const [label, [write, exit, code]] of Object.entries(cases)) {
      const stub = await stubHelper(a.root, "case", `
if sys.argv[1] == "list": real()
out = sys.argv[sys.argv.index("--out") + 1]
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600); os.write(fd, b"data"); os.close(fd)
${write}
${exit}
`);
      const store = new VirtualArchiveStore({ cacheRoot: path.join(a.root, `c-${code}-${label.length}`), helperPath: stub });
      await expect(store.extract(archive, "f.txt"), label).rejects.toMatchObject({ code });
      expect(await stagingIn(store.cacheRoot), label).toEqual([]);
    }
  } finally { await a.cleanup(); }
});

test("cache folders and files are verified: a planted symlink folder is refused, planted or loose files are replaced by name", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "w.zip"); zipOf(archive, [["f.txt", "REAL"]]);
    const secret = path.join(a.root, "secret.txt"); await writeFile(secret, "SECRET");
    const listing = await a.store.listing(archive);
    const { directory, file } = a.store.cachePathFor(archive, listing, listing.entries.get("f.txt"));
    await a.store.ensureRoot();
    // 1. the entry's cache folder is a symlink to a victim folder
    const victim = path.join(a.root, "victim"); await mkdir(victim);
    await symlink(victim, directory);
    await expect(a.store.extract(archive, "f.txt")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect(await readdir(victim)).toEqual([]);
    await rm(directory);
    // 2. the cached member is a symlink to a secret: never served, replaced by a real private extraction
    await mkdir(directory, { mode: 0o700 });
    await symlink(secret, file);
    const served = await a.store.extract(archive, "f.txt");
    expect(await readFile(served, "utf8")).toBe("REAL");
    expect((await lstat(served)).isSymbolicLink()).toBe(false);
    expect(await readFile(secret, "utf8")).toBe("SECRET");
    // 3. a cached member of the right size but group/other readable is not trusted
    await chmod(served, 0o644);
    expect((await stat(await a.store.extract(archive, "f.txt"))).mode & 0o777).toBe(0o600);
    // 4. a cached member of the wrong size is re-extracted
    await writeFile(served, "tampered and longer");
    await chmod(served, 0o600);
    expect(await readFile(await a.store.extract(archive, "f.txt"), "utf8")).toBe("REAL");
    // 5. a cache folder that is loose (group readable) is refused
    await chmod(directory, 0o755);
    await expect(a.store.extract(archive, "f.txt")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
  } finally { await a.cleanup(); }
});

test("the byte budget is reserved before work, active reads are never pruned and an unmeetable budget is explicit", async () => {
  const a = await area({ maxCacheBytes: 150 });
  try {
    const archive = path.join(a.root, "x.zip");
    zipOf(archive, [["a.bin", "a".repeat(100)], ["b.bin", "b".repeat(100)], ["big.bin", "c".repeat(400)]]);
    const first = await a.store.extract(archive, "a.bin");
    expect((await stat(first)).size).toBe(100);
    // the second read needs room: the inactive first folder is pruned, not an active one
    const second = await a.store.extract(archive, "b.bin");
    expect(existsSync(first)).toBe(false);
    expect((await stat(second)).size).toBe(100);
    await expect(a.store.extract(archive, "big.bin")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_FULL" });
    // two reads started together cannot both be promised the last bytes: one succeeds, the other is explicit
    await rm(a.cache, { recursive: true, force: true });
    const settled = await Promise.allSettled([a.store.extract(archive, "a.bin"), a.store.extract(archive, "b.bin")]);
    expect(settled.filter(item => item.status === "fulfilled").length).toBe(1);
    expect(settled.find(item => item.status === "rejected").reason.code).toBe("ARCHIVE_CACHE_FULL");
    // the successful file was not removed by the failed neighbour
    const ok = settled.find(item => item.status === "fulfilled").value;
    expect((await stat(ok)).size).toBe(100);
    expect(a.store.reserved).toBe(0);
    expect(a.store.activeFolders.size).toBe(0);
  } finally { await a.cleanup(); }
});

test("helper concurrency and the listing cache are bounded", async () => {
  const a = await area({ maxHelpers: 2, maxListings: 2 });
  try {
    const log = path.join(a.root, "concurrency.log");
    const marks = path.join(a.root, "marks"); await mkdir(marks);
    const counting = await stubHelper(a.root, "counting", `
mark = os.path.join(${JSON.stringify(marks)}, str(os.getpid()))
open(mark, "w").close()
time.sleep(0.25)
open(${JSON.stringify(log)}, "a").write(str(len(os.listdir(${JSON.stringify(marks)}))) + "\\n")
os.unlink(mark)
real()
`);
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: counting, maxHelpers: 2, maxListings: 2 });
    const archives = [];
    for (let i = 0; i < 6; i++) { const f = path.join(a.root, `n${i}.zip`); zipOf(f, [["f.txt", String(i)]]); archives.push(f); }
    await Promise.all(archives.map(f => store.listing(f)));
    const peak = Math.max(...(await readFile(log, "utf8")).trim().split("\n").map(Number));
    expect(peak).toBeLessThanOrEqual(2);
    expect(store.listings.size).toBe(2);
    expect(store.helperSlots).toBe(0);
  } finally { await a.cleanup(); }
});

test("malformed helper results, unknown sizes and file/folder collisions are explicit", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "m.zip"); zipOf(archive, [["f.txt", "x"]]);
    const emit = async (name, entries, extra = "") => stubHelper(a.root, name, `
if sys.argv[1] != "list": real()
identity = {"dev": "1", "ino": "2", "size": "3", "mtimeNs": "4", "ctimeNs": "5"}
entries = ${entries}
sys.stdout.write(json.dumps({"success": True, "identity": identity, "entries": entries, "truncated": False${extra}}) + "\\n")
`);
    const entry = (over = {}) => ({ index: 0, nameB64: "Zi50eHQ=", name: "f.txt", validUtf8: true, type: "file", size: 1, mtime: 1, encrypted: false, nameBytes: 5, nameTooLong: false, ...over });
    for (const [label, entries] of Object.entries({
      "negative size": [entry({ size: -5 })],
      "fractional size": [entry({ size: 1.5 })],
      "unknown type": [entry({ type: "device" })],
      "non-sequential index": [entry({ index: 7 })],
      "missing fields": [{ index: 0, name: "f.txt" }]
    })) {
      const stub = await emit(`bad-${label.length}`, JSON.stringify(entries).replace(/true/g, "True").replace(/false/g, "False"));
      const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: stub });
      await expect(store.listing(archive), label).rejects.toMatchObject({ code: "ARCHIVE_HELPER_FAILED" });
    }
    // an undeclared size is reported as unknown, and is still readable under the byte bound
    const unknown = await emit("unknown-size", JSON.stringify([entry({ size: null })]).replace(/null/g, "None").replace(/true/g, "True").replace(/false/g, "False"));
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: unknown });
    const { children } = await store.listDirectory(archive, "");
    expect(children[0]).toMatchObject({ name: "f.txt", sizeUnknown: true, size: 0 });
    // a member that is also a folder prefix is a collision, never a navigable folder
    const clash = path.join(a.root, "clash.zip");
    zipOf(clash, [["a", "file"], ["a/b.txt", "inside"], ["ok.txt", "ok"]]);
    const real = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: HELPER });
    const listed = await real.listDirectory(clash, "");
    expect(listed.collisions).toBe(1);
    expect(listed.children.find(c => c.name === "a")).toMatchObject({ ambiguous: true });
    await expect(real.listDirectory(clash, "a")).rejects.toMatchObject({ code: "ENTRY_AMBIGUOUS" });
    await expect(real.extract(clash, "a/b.txt")).rejects.toMatchObject({ code: "ENTRY_AMBIGUOUS" });
    await expect(real.statEntry(clash, "a/b.txt")).rejects.toMatchObject({ code: "ENTRY_AMBIGUOUS" });
    expect(await readFile(await real.extract(clash, "ok.txt"), "utf8")).toBe("ok");
  } finally { await a.cleanup(); }
});

// ---- second review: directory close normalisation, unconfirmed writers, cache scan trust ----
import { opendir as realOpendir } from "node:fs/promises";

test("the cache scan tolerates a Dir.close that returns nothing or ERR_DIR_CLOSED, and propagates a real close failure", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "d.zip"); zipOf(archive, [["f.txt", "x"], ["g.txt", "y"]]);
    const wrap = close => async target => {
      const real = await realOpendir(target);
      return { [Symbol.asyncIterator]: () => real[Symbol.asyncIterator](), close: () => { real.close().catch(() => {}); return close(); } };
    };
    const quiet = new VirtualArchiveStore({ cacheRoot: path.join(a.root, "c1"), helperPath: HELPER, opendir: target => wrap(() => undefined)(target) });
    expect(await readFile(await quiet.extract(archive, "f.txt"), "utf8")).toBe("x");
    expect(await readFile(await quiet.extract(archive, "g.txt"), "utf8")).toBe("y");        // second read scans a real folder
    const closed = new VirtualArchiveStore({ cacheRoot: path.join(a.root, "c2"), helperPath: HELPER, opendir: target => wrap(() => Promise.reject(Object.assign(new Error("closed"), { code: "ERR_DIR_CLOSED" })))(target) });
    expect(await readFile(await closed.extract(archive, "f.txt"), "utf8")).toBe("x");
    expect(await readFile(await closed.extract(archive, "g.txt"), "utf8")).toBe("y");
    const failing = new VirtualArchiveStore({ cacheRoot: path.join(a.root, "c3"), helperPath: HELPER, opendir: target => wrap(() => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })))(target) });
    await expect(failing.extract(archive, "f.txt")).rejects.toMatchObject({ code: "EIO" });
    expect(failing.reserved).toBe(0);
    expect(failing.activeFolders.size).toBe(0);
  } finally { await a.cleanup(); }
});

test("an unconfirmed writer keeps its slot, reservation and folder until it really exits, and recovery is complete afterwards", async () => {
  const a = await area({ maxCacheBytes: 1000 });
  try {
    const archive = path.join(a.root, "z.zip"); zipOf(archive, [["f.txt", "data"], ["g.txt", "more"]]);
    const stuck = await stubHelper(a.root, "stuck2", `
if sys.argv[1] == "list": real()
if "--index" in sys.argv and sys.argv[sys.argv.index("--index") + 1] == "1": real()
import subprocess
out = sys.argv[sys.argv.index("--out") + 1]
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, b"par")
subprocess.Popen(["sleep", "5"], stdout=sys.stdout)
time.sleep(60)
`);
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: stuck, readDeadlineMs: 1500, killWaitMs: 300, maxHelpers: 1, slotWaitMs: 400 });
    await expect(store.extract(archive, "f.txt")).rejects.toMatchObject({ code: "STOP_UNCONFIRMED" });
    // while the orphan may still write: slot, bytes and folder are held, staging is protected
    expect(store.helperSlots).toBe(1);
    expect(store.reserved).toBe(4);
    expect(store.activeFolders.size).toBe(1);
    expect((await stagingIn(a.cache)).length).toBe(1);
    await expect(store.extract(archive, "g.txt")).rejects.toMatchObject({ code: "HELPER_BUSY" });   // work fails explicitly, no extra helper
    expect((await stagingIn(a.cache)).length).toBe(1);
    // after the real exit everything is released and the same store works again.
    // Wait for the orphan's actual exit rather than a fixed sleep, and give the
    // final real extraction a normal deadline: the short one exists only to stop
    // the stuck helper. It still has to outlast the start of Python, or the helper is
    // ended before it has made its orphan.
    // The slot is free at the exit; the reservation and the folder follow once the staging file is removed.
    for (const started = Date.now(); (store.helperSlots !== 0 || store.activeFolders.size !== 0) && Date.now() - started < 15000;) {
      await new Promise(r => setTimeout(r, 50));
    }
    store.limits.readDeadlineMs = 20000;
    expect(store.helperSlots).toBe(0);
    expect(store.reserved).toBe(0);
    expect(store.activeFolders.size).toBe(0);
    expect(await stagingIn(a.cache)).toEqual([]);
    expect(await readFile(await store.extract(archive, "g.txt"), "utf8")).toBe("more");
  } finally { await a.cleanup(); }
});

test("the budget scan accounts exact members only, never removes unknown or planted folders, and reports them", async () => {
  const a = await area({ maxCacheBytes: 150 });
  try {
    const archive = path.join(a.root, "s.zip"); zipOf(archive, [["a.bin", "a".repeat(100)], ["b.bin", "b".repeat(100)]]);
    await a.store.ensureRoot();
    const keep = path.join(a.cache, "keep-me"); await mkdir(keep);
    await writeFile(path.join(keep, "user-file"), "precious");
    await expect(a.store.extract(archive, "a.bin")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect(await readFile(path.join(keep, "user-file"), "utf8")).toBe("precious");
    await rm(keep, { recursive: true });
    // a correctly named folder that is group accessible is not ours to account or remove
    const loose = path.join(a.cache, "0".repeat(32)); await mkdir(loose, { mode: 0o755 }); await chmod(loose, 0o755);
    await writeFile(path.join(loose, "member"), "x");
    await expect(a.store.extract(archive, "a.bin")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect(existsSync(path.join(loose, "member"))).toBe(true);
    await rm(loose, { recursive: true });
    // a member that is a link or a folder cannot be accounted, so it is evidence, not an ignorable file
    const odd = path.join(a.cache, "1".repeat(32)); await mkdir(odd, { mode: 0o700 });
    await symlink(path.join(a.root, "s.zip"), path.join(odd, "member"));
    await expect(a.store.extract(archive, "a.bin")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect((await lstat(path.join(odd, "member"))).isSymbolicLink()).toBe(true);
    await rm(odd, { recursive: true });
    const stray = path.join(a.cache, "2".repeat(32)); await mkdir(stray, { mode: 0o700 });
    await writeFile(path.join(stray, "notes.txt"), "user planted");
    await expect(a.store.extract(archive, "a.bin")).rejects.toMatchObject({ code: "ARCHIVE_CACHE_UNSAFE" });
    expect(existsSync(path.join(stray, "notes.txt"))).toBe(true);
    await rm(stray, { recursive: true });
    // with a clean cache the same store works and prunes only its own folders
    expect((await stat(await a.store.extract(archive, "a.bin"))).size).toBe(100);
    expect((await stat(await a.store.extract(archive, "b.bin"))).size).toBe(100);
  } finally { await a.cleanup(); }
});

// ---- getFileDigest reuses the identity-checked cache copy of a virtual member ----
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import { createHash } from "node:crypto";

async function digestRpc(a) {
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.log = { info() {}, warn() {}, error() {} };
  const service = Object.create(FileManagerService.prototype);
  service.virtualArchives = a.store;
  rpc.getServices = async () => ({ user: { home: a.root, username: "tester" }, fileManager: service });
  return rpc;
}
const sha = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

test("getFileDigest of a virtual member equals the source digest, keeps the plain shape and refuses links, folders and oversize members before extraction", async () => {
  const a = await area();
  try {
    const rpc = await digestRpc(a);
    const archive = path.join(a.root, "dg.zip");
    zipOf(archive, [["a b.txt", "digest me"], ["d/inner.txt", "inner"], ["big.bin", "x".repeat(40 * 1024 * 1024)]]);
    expect(await rpc.getFileDigest({ filePath: `${archive}/a b.txt` })).toEqual({ sha256: sha(Buffer.from("digest me")), size: 9 });
    expect(await rpc.getFileDigest({ filePath: `${archive}/d/inner.txt` })).toEqual({ sha256: sha(Buffer.from("inner")), size: 5 });
    await expect(rpc.getFileDigest({ filePath: `${archive}/d` })).rejects.toMatchObject({ code: "FILE_DIGEST_UNAVAILABLE" });
    await expect(rpc.getFileDigest({ filePath: `${archive}/missing.txt` })).rejects.toMatchObject({ code: "ENTRY_NOT_FOUND" });
    // an oversize member is refused from the listing, so nothing of it is ever extracted
    const before = await readdir(a.cache);
    await expect(rpc.getFileDigest({ filePath: `${archive}/big.bin` })).rejects.toMatchObject({ code: "FILE_DIGEST_UNAVAILABLE" });
    expect(await readdir(a.cache)).toEqual(before);
    // a plain file is unchanged
    await writeFile(path.join(a.root, "plain.txt"), "plain");
    expect(await rpc.getFileDigest({ filePath: path.join(a.root, "plain.txt") })).toEqual({ sha256: sha(Buffer.from("plain")), size: 5 });
  } finally { await a.cleanup(); }
});

test("getFileDigest refuses symlink members and follows a replaced archive to its new bytes", async () => {
  const a = await area();
  try {
    const rpc = await digestRpc(a);
    const src = path.join(a.root, "src"); await mkdir(src);
    await writeFile(path.join(a.root, "secret.txt"), "SECRET");
    await symlink(path.join(a.root, "secret.txt"), path.join(src, "link.txt"));
    await writeFile(path.join(src, "real.txt"), "real one");
    const archive = path.join(a.root, "lk.tar");
    execFileSync("tar", ["-cf", archive, "-C", src, "link.txt", "real.txt"]);
    await expect(rpc.getFileDigest({ filePath: `${archive}/link.txt` })).rejects.toMatchObject({ code: "FILE_DIGEST_UNAVAILABLE" });
    expect((await rpc.getFileDigest({ filePath: `${archive}/real.txt` })).sha256).toBe(sha(Buffer.from("real one")));
    await writeFile(path.join(src, "real.txt"), "real two!");
    const next = path.join(a.root, "lk.next.tar");
    execFileSync("tar", ["-cf", next, "-C", src, "real.txt"]);
    await rename(next, archive);
    expect((await rpc.getFileDigest({ filePath: `${archive}/real.txt` })).sha256).toBe(sha(Buffer.from("real two!")));
    // no cache copy of the link ever exists
    for (const folder of await readdir(a.cache)) for (const f of await readdir(path.join(a.cache, folder))) expect((await readFile(path.join(a.cache, folder, f), "utf8")).includes("SECRET")).toBe(false);
  } finally { await a.cleanup(); }
});

test("getFileDigest refuses a member with an undeclared size before any extraction and the cache does not grow", async () => {
  const a = await area();
  try {
    const archive = path.join(a.root, "unk.zip"); zipOf(archive, [["f.txt", "x".repeat(50)]]);
    const marker = path.join(a.root, "read-called");
    // the wrapped helper reports no size for any member; a read would leave a marker (and is never expected to be called)
    const wrapper = path.join(a.root, "nullsize.py");
    await writeFile(wrapper, `import json, subprocess, sys, os
REAL = ${JSON.stringify(HELPER)}
if sys.argv[1] == "list":
    out = subprocess.run([sys.executable, "-I", REAL] + sys.argv[1:], capture_output=True, text=True, close_fds=False).stdout
    data = json.loads(out)
    for entry in data["entries"]: entry["size"] = None
    sys.stdout.write(json.dumps(data) + "\\n")
    sys.exit(0)
open(${JSON.stringify(marker)}, "w").write("read")
os.execv(sys.executable, [sys.executable, "-I", REAL] + sys.argv[1:])
`);
    const store = new VirtualArchiveStore({ cacheRoot: a.cache, helperPath: wrapper });
    const rpc = await digestRpc({ ...a, store });
    await expect(rpc.getFileDigest({ filePath: `${archive}/f.txt` })).rejects.toMatchObject({ code: "FILE_DIGEST_UNAVAILABLE" });
    expect(existsSync(marker)).toBe(false);                      // nothing was read
    expect(await readdir(a.cache).catch(() => [])).toEqual([]);  // and the cache did not grow
  } finally { await a.cleanup(); }
});
