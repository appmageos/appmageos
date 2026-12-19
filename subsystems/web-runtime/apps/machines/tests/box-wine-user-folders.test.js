// Files a Windows program saves to Documents, Downloads, Pictures, Music or
// Videos must land in the person's real (encrypted) home folder, not in the
// Box volume. The folder script runs here against a temporary prefix; inside
// a Box the same command runs through podman exec.
import { test, expect } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WineBox } from "../src/server/services/machines/boxes/WineBox.js";

const run = promisify(execFile);

async function fixture() {
  const prefix = await mkdtemp(path.join(os.tmpdir(), "wine-folders-"));
  const users = path.join(prefix, "drive_c/users/box");
  await mkdir(users, { recursive: true });
  const wine = Object.create(WineBox.prototype);
  wine.manager = { log: { info() {} } };
  wine.execute = (_box, _prefix, args) => run(args[0], args.slice(1));
  return { prefix, users, wine, done: () => rm(prefix, { recursive: true, force: true }) };
}

test("granted home folders replace Wine's own Documents and Downloads", async () => {
  const { prefix, users, wine, done } = await fixture();
  try {
    await mkdir(path.join(users, "Documents"));            // empty folder made by wineboot
    await run("ln", ["-s", "/home/box", path.join(users, "Downloads")]); // Wine's default link
    const box = { id: "b", shares: [{ id: "Documents", mode: "rw" }, { id: "Downloads", mode: "rw" }, { id: "Projects", mode: "rw" }] };
    expect(await wine.mapUserFolders(box, prefix)).toEqual([]);
    expect(await readlink(path.join(users, "Documents"))).toBe("/files/Documents");
    expect(await readlink(path.join(users, "Downloads"))).toBe("/files/Downloads");
    await expect(stat(path.join(users, "Projects"))).rejects.toThrow();
  } finally { await done(); }
});

test("a Wine folder that already holds saved files is kept, not replaced", async () => {
  const { prefix, users, wine, done } = await fixture();
  try {
    await mkdir(path.join(users, "Pictures"));
    await writeFile(path.join(users, "Pictures/drawing.bmp"), "saved before 0.3");
    const kept = await wine.mapUserFolders({ id: "b", shares: [{ id: "Pictures", mode: "rw" }] }, prefix);
    expect(kept).toEqual(["Pictures"]);
    expect((await stat(path.join(users, "Pictures/drawing.bmp"))).isFile()).toBe(true);
  } finally { await done(); }
});

test("revoking a folder gives Wine an empty folder back instead of a dangling link", async () => {
  const { prefix, users, wine, done } = await fixture();
  try {
    await wine.mapUserFolders({ id: "b", shares: [{ id: "Music", mode: "rw" }] }, prefix);
    expect(await readlink(path.join(users, "Music"))).toBe("/files/Music");
    await wine.mapUserFolders({ id: "b", shares: [] }, prefix);
    expect((await stat(path.join(users, "Music"))).isDirectory()).toBe(true);
    await expect(readlink(path.join(users, "Music"))).rejects.toThrow();
  } finally { await done(); }
});

test("launch-time drive mapping includes the user folders", async () => {
  const calls = [];
  const wine = Object.create(WineBox.prototype);
  wine.manager = { log: { info() {} } };
  wine.execute = async (_box, _prefix, args) => { calls.push(args); return { stdout: "" }; };
  await wine.mapDrives({ id: "b", shares: [{ id: "Documents", mode: "rw" }] }, "/home/box/prefixes/x");
  expect(calls.some(args => args[0] === "sh" && args.includes("Documents=/files/Documents"))).toBe(true);
});
