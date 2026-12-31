import { test, expect } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, lstat, readlink, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { transferEntries } from "../src/server/helpers/background-file-transfer.js";
import { publishEntry, verifyEntries } from "../src/server/helpers/file-entry-publication.js";

// A real second filesystem: tmpfs under /dev/shm versus the temporary directory's disk. No simulated EXDEV here.
const HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
const publish = (source, destination, options) => publishEntry(source, destination, { ...options, helperPath: HELPER });
const verify = (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath: HELPER });

async function twoDevices() {
  const first = await mkdtemp(path.join(os.tmpdir(), "appmage-device-a-"));
  let second = null;
  try { second = await mkdtemp(path.join("/dev/shm", "appmage-device-b-")); } catch { /* no second filesystem here */ }
  const differ = second && (await stat(first)).dev !== (await stat(second)).dev;
  return { first, second: differ ? second : null, cleanup: async () => { await rm(first, { recursive: true, force: true }); if (second) await rm(second, { recursive: true, force: true }); } };
}

test("a folder moves across two real filesystems with exact content, links and a removed source", async () => {
  const d = await twoDevices();
  try {
    if (!d.second) { process.stderr.write("SKIPPED: this host has no second filesystem at /dev/shm; the cross-device proof must run where one exists\n"); return; }
    const tree = path.join(d.first, "tree");
    await mkdir(path.join(tree, "sub", "deep"), { recursive: true });
    await writeFile(path.join(tree, "a.txt"), "alpha"); await writeFile(path.join(tree, "sub", "deep", "b.bin"), Buffer.from([9, 8, 7, 0, 255]));
    await symlink("a.txt", path.join(tree, "link"));
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: d.second, move: true, publish, verify });
    expect(results[0]).toMatchObject({ state: "moved", code: null });
    expect(await readFile(path.join(d.second, "tree", "a.txt"), "utf8")).toBe("alpha");
    expect([...await readFile(path.join(d.second, "tree", "sub", "deep", "b.bin"))]).toEqual([9, 8, 7, 0, 255]);
    expect(await readlink(path.join(d.second, "tree", "link"))).toBe("a.txt");
    await expect(lstat(tree)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(d.second)).filter(name => name.startsWith(".appmage-transfer-"))).toEqual([]);
  } finally { await d.cleanup(); }
});

test("a cross-filesystem copy refuses an existing folder and a file moves both ways without replacing", async () => {
  const d = await twoDevices();
  try {
    if (!d.second) { process.stderr.write("SKIPPED: no second filesystem\n"); return; }
    await mkdir(path.join(d.first, "dir")); await writeFile(path.join(d.first, "dir", "x"), "x");
    await mkdir(path.join(d.second, "dir")); await writeFile(path.join(d.second, "dir", "keep"), "keep");
    const refused = await transferEntries({ sources: [path.join(d.first, "dir")], destinationDirectory: d.second, publish });
    expect(refused.results[0]).toMatchObject({ state: "failed", code: "TARGET_EXISTS" });
    expect(await readFile(path.join(d.second, "dir", "keep"), "utf8")).toBe("keep");
    expect(await readdir(d.second)).toEqual(["dir"]);
    await writeFile(path.join(d.first, "f.txt"), "f");
    expect((await transferEntries({ sources: [path.join(d.first, "f.txt")], destinationDirectory: d.second, move: true, publish, verify })).results[0].state).toBe("moved");
    await expect(stat(path.join(d.first, "f.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await transferEntries({ sources: [path.join(d.second, "f.txt")], destinationDirectory: d.first, move: true, publish, verify })).results[0].state).toBe("moved");
    expect(await readFile(path.join(d.first, "f.txt"), "utf8")).toBe("f");
  } finally { await d.cleanup(); }
});
