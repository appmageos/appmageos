// A Box's shared folders are the ones that were allowed, also after a restart of the computer, which can give a
// file system another device number (Btrfs always gets one anew).
import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const real = { ...fsp };
let seen = null; // what stat reports instead, by path
const { mkdir, mkdtemp, rename, rm } = real;
mock.module("node:fs/promises", () => ({ ...real, default: real, stat: async (at, options) => {
  const info = await real.stat(at, options), other = options?.bigint && seen?.(String(at));
  return other ? new Proxy(info, { get: (target, key) => key in other ? other[key] : typeof target[key] === "function" ? target[key].bind(target) : target[key] }) : info;
} }));
const { default: MachinesService } = await import("../src/server/services/MachinesService.js");

/** The value that 0.3.0 stored. */
const formerly = async (root, device, birth) => {
  const info = await real.stat(root, { bigint: true });
  return createHash("sha256").update(JSON.stringify([root, String(device), String(info.ino), String(birth ?? info.birthtimeNs)])).digest("hex");
};

async function withBox(run) {
  const home = await real.realpath(await mkdtemp(path.join(tmpdir(), "box-folders-")));
  const project = path.join(home, "work/demo");
  const service = new MachinesService({ getService: name => name === "ProjectWorkspaceService"
    ? { store: { dataRoot: path.join(home, "work") }, listWorkspaces: () => ({ projects: [{ kind: "managed", id: "demo", projectRoot: project }] }) }
    : { refreshUserDirectories: () => ({ home, desktop: path.join(home, "Desktop"), documents: path.join(home, "Documents"), music: path.join(home, "Music") }) } }, { baseDir: home });
  const manager = service.boxManager, started = [];
  manager.displaySocket = async () => "/fixture/wayland-0";
  manager.armIdleCheck = () => {};
  manager.runtime = { preflight() {}, inspect() {}, create() {}, replaceStopped() {}, start(box) { started.push(box); } };
  try {
    for (const folder of ["Documents", "Music", "work/demo"]) await mkdir(path.join(home, folder), { recursive: true });
    const { id } = await manager.action("create", { profile: "ubuntu", name: "demo", project: "demo", folders: [{ id: "Documents", mode: "rw" }, { id: "Music", mode: "ro" }] });
    const stored = async () => (await manager.find(id)).box;
    const store = async fields => manager.saveBox(await manager.find(id), fields);
    await run({ home, project, manager, started, id, stored, store, start: () => manager.action("start", { name: id }) });
  } finally { seen = null; await rm(home, { recursive: true, force: true }); }
}

test("a Box starts when the file system has another device number than when its folders were allowed", () => withBox(async ({ started, start, stored }) => {
  const before = await stored();
  for (const dev of [46n, 49n, 66306n]) { seen = () => ({ dev }); await start(); }
  expect(started.length).toBe(3);
  expect(started.at(-1).shares.map(item => [item.id, item.mode, item.device])).toEqual([["Documents", "rw", "66306"], ["Music", "ro", "66306"]]);
  expect(await stored()).toEqual(before); // nothing to write anew
}));

test("a Box from 0.3.0 starts, and its folders are stored once in the new form", () => withBox(async ({ home, project, started, start, stored, store, manager }) => {
  const now = await stored();
  // Btrfs, a high number of such a file system, an NVMe partition, a mapped (encrypted) drive
  for (const device of [49, 1048576 + 7, 66306, 64768]) {
    await store({ folders: await Promise.all(now.folders.map(async item => ({ ...item, fingerprint: await formerly(path.join(home, item.id), device) }))),
      project: { id: "demo", fingerprint: await formerly(project, device) } });
    expect((await stored()).folders).not.toEqual(now.folders);
    await start();
    expect(await stored()).toEqual(now);
  }
  expect(started.length).toBe(4);
  const save = manager.saveBox; let saved = 0;
  manager.saveBox = function (...args) { saved++; return save.apply(this, args); };
  await start(); expect(saved).toBe(0);
}));

test("a folder that took the place of an allowed one is refused, whatever form was stored, until it is allowed again", () => withBox(async ({ home, started, start, stored, store, manager, id }) => {
  const now = await stored(), documents = path.join(home, "Documents");
  const old = { ...now.folders[0], fingerprint: await formerly(documents, 49) };
  const { ino } = await real.stat(documents, { bigint: true });
  await rename(documents, documents + "-old"); await mkdir(documents);
  for (const folder of [now.folders[0], old]) for (const same of [null, { ino }]) { // also when it has the inode number of the first
    seen = at => at === documents ? same : null;
    await store({ folders: [folder, now.folders[1]] });
    await expect(start()).rejects.toThrow("Folder changed since access was granted: Documents. Remove it from the Box's shared folders, apply, then add it again.");
    expect((await stored()).folders[0]).toEqual(folder);
  }
  expect(started.length).toBe(0);
  seen = null;
  // what the message says: remove it, apply, add it again
  await manager.action("configure", { name: id, folders: [{ id: "Music", mode: "ro" }] });
  await manager.action("configure", { name: id, folders: [{ id: "Music", mode: "ro" }, { id: "Documents", mode: "rw" }] });
  await start(); expect(started.length).toBe(1);
}));

test("without birth times the path and the inode number alone are not enough: another device number asks to allow the folder again", () => withBox(async ({ home, started, start, store, manager, id }) => {
  const music = path.join(home, "Music");
  const on = dev => { seen = at => at === music ? { birthtimeNs: 0n, dev } : null; };
  const again = async () => { for (const folders of [[], [{ id: "Music", mode: "ro" }]]) await manager.action("configure", { name: id, folders }); };
  on(49n); await again(); await start(); await start(); expect(started.length).toBe(2);
  on(46n); await expect(start()).rejects.toThrow("Folder changed since access was granted: Music");
  await again(); await start(); expect(started.length).toBe(3);
  await store({ folders: [{ id: "Music", mode: "ro", fingerprint: await formerly(music, 49, 0n) }] });
  await expect(start()).rejects.toThrow("Folder changed"); // one from 0.3.0 neither
}));
