import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, lstat, readFile, readdir, chmod, symlink, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const lib = await import(fileURLToPath(new URL("../../../../../scripts/test/files-virtual-cache-lib.mjs", import.meta.url)));

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-vcache-"));
  const cacheRoot = path.join(root, "cache"); await mkdir(cacheRoot, { mode: 0o700 });
  const archive = path.join(root, "a.tar.gz"); await writeFile(archive, "archive bytes");
  const info = await stat(archive, { bigint: true });
  return { root, cacheRoot, archive, info, uid: process.getuid(), cleanup: () => rm(root, { recursive: true, force: true }) };
}
async function plant(folder, bytes, { mode = 0o700, memberMode = 0o600 } = {}) {
  await mkdir(folder, { mode }); await chmod(folder, mode);
  await writeFile(path.join(folder, "member.txt"), bytes, { mode: memberMode }); await chmod(path.join(folder, "member.txt"), memberMode);
}
const recording = () => {
  const touched = [];
  const wrap = (name, real) => async (target, ...rest) => { touched.push(String(target)); return real(target, ...rest); };
  return { touched, io: { lstat: wrap("lstat", lstat), readdir: wrap("readdir", readdir), readFile: wrap("readFile", readFile), rm: wrap("rm", rm) } };
};

test("an unrelated cache folder with identical bytes is never listed, read or removed", async () => {
  const f = await fixture();
  try {
    const bytes = Buffer.from("same fixture bytes\n");
    const ownFolder = lib.cacheFolderFor(f.cacheRoot, f.archive, f.info, 0);
    const otherFolder = path.join(f.cacheRoot, "f".repeat(32));         // somebody else's preview with the same content
    await plant(ownFolder, bytes);
    await plant(otherFolder, bytes);
    const spy = recording();
    const seen = await lib.inspectFixtureCache({ cacheRoot: f.cacheRoot, archivePath: f.archive, archiveInfo: f.info, index: 0, uid: f.uid, expected: bytes, io: spy.io });
    expect(seen).toMatchObject({ exists: true, folder: ownFolder });
    expect(spy.touched.every(target => target === ownFolder || target.startsWith(ownFolder + path.sep))).toBe(true);
    expect(spy.touched.some(target => target.includes("f".repeat(32)))).toBe(false);
    const removeSpy = recording();
    expect(await lib.removeFixtureCache({ cacheRoot: f.cacheRoot, archivePath: f.archive, archiveInfo: f.info, index: 0, uid: f.uid, expected: bytes, io: removeSpy.io })).toBe(true);
    expect(removeSpy.touched.every(target => target === ownFolder || target.startsWith(ownFolder + path.sep))).toBe(true);
    await expect(lstat(ownFolder)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(otherFolder, "member.txt"))).toEqual(bytes);          // untouched
  } finally { await f.cleanup(); }
});

test("a different archive identity or entry index derives a different folder, so replacement never matches the old one", async () => {
  const f = await fixture();
  try {
    const one = lib.cacheFolderFor(f.cacheRoot, f.archive, f.info, 0);
    expect(lib.cacheFolderFor(f.cacheRoot, f.archive, f.info, 1)).not.toBe(one);
    await writeFile(f.archive, "different, longer archive bytes");
    const replaced = await stat(f.archive, { bigint: true });
    expect(lib.cacheFolderFor(f.cacheRoot, f.archive, replaced, 0)).not.toBe(one);
    expect(path.basename(one)).toMatch(/^[0-9a-f]{32}$/u);
  } finally { await f.cleanup(); }
});

test("absence is only ENOENT; wrong owner, mode, type, extra members or different bytes are errors, not 'missing'", async () => {
  const f = await fixture();
  try {
    const args = { cacheRoot: f.cacheRoot, archivePath: f.archive, archiveInfo: f.info, index: 0, uid: f.uid, expected: Buffer.from("x") };
    expect(await lib.inspectFixtureCache(args)).toMatchObject({ exists: false });
    const folder = lib.cacheFolderFor(f.cacheRoot, f.archive, f.info, 0);
    await plant(folder, "x", { mode: 0o755 });
    await expect(lib.inspectFixtureCache(args)).rejects.toMatchObject({ code: "FIXTURE_CACHE_UNEXPECTED" });
    await rm(folder, { recursive: true });
    await plant(folder, "x", { memberMode: 0o644 });
    await expect(lib.inspectFixtureCache(args)).rejects.toMatchObject({ code: "FIXTURE_CACHE_UNEXPECTED" });
    await rm(folder, { recursive: true });
    await plant(folder, "y");
    await expect(lib.inspectFixtureCache(args)).rejects.toMatchObject({ code: "FIXTURE_CACHE_UNEXPECTED" });
    await writeFile(path.join(folder, "extra"), "e");
    await expect(lib.inspectFixtureCache({ ...args, expected: Buffer.from("y") })).rejects.toMatchObject({ code: "FIXTURE_CACHE_UNEXPECTED" });
    await rm(folder, { recursive: true });
    await symlink(f.root, folder);
    await expect(lib.inspectFixtureCache(args)).rejects.toMatchObject({ code: "FIXTURE_CACHE_UNEXPECTED" });
    expect(await readdir(f.root)).toContain("cache");
    // a cache root that cannot be read is not silently "no folders"
    const denied = { ...args, io: { lstat: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, readdir, readFile, rm } };
    await expect(lib.inspectFixtureCache(denied)).rejects.toMatchObject({ code: "EACCES" });
  } finally { await f.cleanup(); }
});
