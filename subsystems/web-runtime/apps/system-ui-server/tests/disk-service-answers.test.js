// Settings > Storage and Disks: what was freed is what is gone, and root's refusal keeps its name.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import DiskService from "../src/server/services/DiskService.js";

const service = (services) => Object.assign(Object.create(DiskService.prototype), { log: { warn() {}, info() {} }, appServer: { getService: async (name) => { if (!services[name]) throw new Error(`no ${name}`); return services[name]; } } });

test("emptying the Trash says what it freed; nothing else counts as cleaned", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "trash-")), trash = path.join(home, ".local/share/Trash");
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(trash, "files/folder"), { recursive: true });
  await mkdir(path.join(trash, "info"));
  await writeFile(path.join(trash, "files/folder/film"), Buffer.alloc(2 ** 20, 1));
  await writeFile(path.join(trash, "info/folder.trashinfo"), "x");
  const disk = service({ OSIdentityService: { getCurrentUser: () => ({ home }) } });
  const answer = await disk.cleanStorage({ targets: ["trash"] });
  assert.ok(answer.freedBytes >= 2 ** 20, `freed ${answer.freedBytes}`);
  assert.equal(answer.left, 0);
  assert.deepEqual([await readdir(path.join(trash, "files")), await readdir(path.join(trash, "info"))], [[], []]);
  assert.deepEqual((await disk.cleanStorage({ targets: ["trash"] })).freedBytes, 0);
});

test("why root refused work on a drive comes as a code", async () => {
  const sent = [];
  let reason = "DiskNotEncrypted";
  const disk = service({ Root1ClientService: { run: async (args) => { sent.push(args); throw Object.assign(new Error("raw"), { type: `org.appmage.Root1.Error.${reason}` }); } },
    PlatformCapabilityService: { getDiskInventory: async () => ({ generation: 3, devices: [{ deviceId: "a", kernelName: "vdb" }] }) } });
  const add = () => disk.btrfs({ action: "add", deviceId: "a", inventoryGeneration: 3, confirm: true });
  await assert.rejects(add(), { code: "DISK_NOT_ENCRYPTED" });
  reason = "OperationFailed";
  await assert.rejects(add(), (error) => error.code === undefined);
  assert.equal(sent[0][0], "disk-btrfs");
});

test("a plugged-in drive is closed before it joins the pool, and only the drive that was shown", async () => {
  const sent = [], closed = [];
  const devices = [{ deviceId: "a", kernelName: "vdb", majorMinor: "8:16" }];
  const disk = service({ Root1ClientService: { run: async (args) => { sent.push(JSON.parse(args[1])); return {}; } }, RemovableMediaService: { release: async (name) => { closed.push(name); return { ok: true, closed: true }; } },
    PlatformCapabilityService: { getDiskInventory: async () => ({ generation: 3, devices }), refreshDiskInventory: async () => ({ generation: 4, devices }) } });
  await disk.btrfs({ action: "add", deviceId: "a", inventoryGeneration: 3 });
  assert.deepEqual([closed, sent.at(-1).inventoryGeneration], [["vdb"], 4]);
  await disk.btrfs({ action: "add", deviceId: "a", inventoryGeneration: 2 });
  assert.deepEqual([closed.length, sent.at(-1).inventoryGeneration], [1, 2], "an older list is left for root to refuse");
});
