// A save whose content is under its name while the last sync hit a disk error (AtomicPersistence, error.published): the
// caller finishes its work and says so, instead of telling that nothing was saved.
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APPMAGE_TEST_ENV = "1";
const originalOpen = fs.promises.open;
let failing = null; // the folder whose sync the disk refuses
let writeFails = null; // an error before anything is in place
fs.promises.open = async (place, ...rest) => {
  if (writeFails && String(place).includes(".tmp.")) throw Object.assign(new Error("disk full"), { code: writeFails });
  const handle = await originalOpen(place, ...rest);
  if (failing && path.resolve(String(place)) === failing) handle.sync = async () => { throw Object.assign(new Error("i/o error, fsync"), { code: "EIO" }); };
  return handle;
};
afterAll(() => { fs.promises.open = originalOpen; });

const kit = await import("../../user-session-server/src/runtime-kit/index.js");
const { default: OSConfigurationService } = await import("../src/server/services/OSConfigurationService.js");
const { default: KeyringService } = await import("../src/server/services/KeyringService.js");
const { installPackageFile } = await import("../src/server/creations/AppPackages.js");
const { buildPackage, findMkfs } = await import("../src/server/creations/AppImage.js");
const { fsverityDigestOfFile } = await import("../src/server/creations/FsVerity.js");
const noMkfs = await findMkfs().then(() => false, () => true);
const { FileMachineKey } = await import("../src/server/ai/remote/DeviceChannelTrust.js");
const { OfficeFileService } = await import("../../office/src/server/services/office/OfficeFileService.js");
const { DiskNotConfirmedNotice } = await import("../src/server/desktop/DiskNotConfirmedNotice.js").catch(() => ({}));

let dir;
beforeEach(async () => { failing = null; writeFails = null; dir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "unconfirmed-"))); });
const json = async (...parts) => JSON.parse(await fs.promises.readFile(path.join(dir, ...parts), "utf8"));

test("the error says that the content is in place, only when it is", async () => {
  const at = path.join(dir, "a.json");
  failing = dir;
  await expect(kit.writeJsonAtomic(at, { a: 1 })).rejects.toMatchObject({ code: "EIO", published: true });
  expect(await json("a.json")).toEqual({ a: 1 });
  expect((await fs.promises.readdir(dir))).toEqual(["a.json"]);
  expect(await kit.savedOrInPlace(kit.writeJsonAtomic(at, { a: 2 }))).toBe(false);
  failing = null;
  expect(await kit.savedOrInPlace(kit.writeJsonAtomic(at, { a: 3 }))).toBe(true);
  writeFails = "ENOSPC";
  const error = await kit.savedOrInPlace(kit.writeJsonAtomic(at, { a: 4 })).catch((e) => e);
  expect(error.code).toBe("ENOSPC");
  expect(error.published).toBeUndefined();
  expect(await json("a.json")).toEqual({ a: 3 });
});

test("settings: the change applies, is in the history, and its revision comes back", async () => {
  const events = [];
  const service = new OSConfigurationService({ io: { emit: (event, payload) => events.push({ event, payload }), to: () => ({ emit() {} }) }, getService: async () => ({}) }, { systemConfigDir: path.join(dir, "defaults") });
  service.identity = { requireCurrentUser: () => ({ username: "u", home: dir }) };
  service.getCurrentUserConfigDir = () => dir;
  service.chownToUser = () => {};
  service.watchSettingsFile = () => {};
  service.contextManager = { get: () => null };
  service.getGreeterSettings = async () => null;
  await service.saveSettings("dock", { size: 48 });
  const before = await service.getSettingsWithRevision("dock");
  events.length = 0;
  failing = dir;
  const saved = await service.saveSettings("dock", { size: 64 }, undefined, { expectedRevision: before.revision, base: before.settings });
  expect(saved).toMatchObject({ ok: true, notConfirmed: true, settings: { size: 64 } });
  expect(events.filter((e) => e.event === "SETTINGS_CHANGED").map((e) => e.payload.settings)).toEqual([{ size: 64 }]);
  expect(JSON.stringify((await service.listSettingsChanges()).changes[0])).toContain("64");
  // The page can save again with the revision it got.
  expect(await service.saveSettings("dock", { size: 72 }, undefined, { expectedRevision: saved.revision, base: saved.settings })).toMatchObject({ ok: true, merged: false });
  // Nothing written is still an error, and the setting stays.
  failing = null; writeFails = "ENOSPC";
  await expect(service.saveSettings("dock", { size: 80 })).rejects.toMatchObject({ code: "ENOSPC" });
  expect((await service.getSettings("dock")).size).toBe(72);
});

test("Office: the document is saved and the next save goes through", async () => {
  const service = new OfficeFileService(null), file = path.join(dir, "letter.txt");
  const first = await service.writeFileAtomic(file, "one", "txt");
  failing = dir;
  const old = new Date(Date.now() - 60_000);
  await fs.promises.utimes(file, old, old);
  const second = await service.writeFileAtomic(file, "two", "txt", (await service.stat(file)).mtime);
  expect(first.notConfirmed).toBeUndefined();
  expect(second).toMatchObject({ success: true, notConfirmed: true });
  failing = null;
  expect((await service.writeFileAtomic(file, "three", "txt", second.stat.mtime)).success).toBe(true);
  expect(await fs.promises.readFile(file, "utf8")).toBe("three");
});

test.skipIf(noMkfs)("app installation: the permissions are recorded and the older versions stay", async () => {
  const calls = [], verity = { enable: fsverityDigestOfFile, measure: fsverityDigestOfFile, commit: async () => {} };
  const install = async (name) => {
    const folder = path.join(dir, `src-${name}`), manifest = { schemaVersion: 1, id: "local.me.Notes", kind: "web", name, url: "https://notes.example.org/", permissions: ["notifications"] };
    await fs.promises.mkdir(folder);
    await fs.promises.writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
    const { file } = await buildPackage({ folder, out: path.join(dir, "packages"), id: manifest.id, kind: "web", name, version: `${name}.0.0`, manifest });
    return installPackageFile({ home: dir, file, trust: "local", policy: { allowUnsigned: true }, verity,
      gate: { install: async (v) => { calls.push(["install", v.permissions]); return {}; }, update: async (v) => { calls.push(["update", v.permissions]); return {}; } } });
  };
  const probe = await install("1");
  expect(probe.notConfirmed).toBeUndefined();
  const stateFile = (await fs.promises.readdir(dir, { recursive: true })).find((name) => name.endsWith("local.me.Notes/state.json"));
  const root = path.dirname(path.join(dir, stateFile));
  for (const name of ["2", "3", "4", "5"]) await install(name);
  const kept = (await fs.promises.readdir(path.join(root, "versions"))).length;
  failing = root;
  const last = await install("6");
  expect(last.notConfirmed).toBe(true);
  expect(calls).toHaveLength(6);
  expect(calls.at(-1)[0]).toBe("update");
  expect(JSON.parse(await fs.promises.readFile(path.join(root, "state.json"), "utf8")).current).toBe(6);
  expect((await fs.promises.readdir(path.join(root, "versions"))).length).toBe(kept + 1);
});

test("keyring: the password is saved once and reported as saved", async () => {
  const service = Object.create(KeyringService.prototype);
  service.log = { info() {}, warn() {}, error() {}, debug() {} };
  service.registeredKeyrings = []; service.emitKeyringsChanged = () => {};
  const at = path.join(dir, "box.db"), key = Buffer.alloc(32, 7);
  service.registeredKeyrings.push({ path: at, isDefault: true });
  service.databaseKeys = new Map([[at, key]]);
  service.unlockedDatabases = new Map([[at, { version: 1, items: [] }]]);
  failing = dir;
  expect(await service.saveSecret({ path: at, item: { label: "Mail", secret: "x" } })).toEqual({ success: true });
  expect(service.decryptData(await json("box.db"), key).items.map((i) => i.label)).toEqual(["Mail"]);
});

test("keyring: an export says when the disk did not confirm it", async () => {
  const service = Object.create(KeyringService.prototype), homedir = os.homedir, at = path.join(dir, "box.db");
  service.log = { info() {}, warn() {}, error() {}, debug() {} };
  service.refuseAgent = () => {}; service.validRevealGrant = () => true;
  service.unlockedDatabases = new Map([[at, { version: 1, items: [] }]]);
  os.homedir = () => dir;
  try {
    failing = dir;
    expect(await service.exportDatabase({ path: at, destination: path.join(dir, "copy.json"), passphrase: "correct horse battery" })).toMatchObject({ ok: true, notConfirmed: true });
  } finally { os.homedir = homedir; }
});

test("machine key: usable when only the confirmation is missing, and a failed attempt is forgotten", async () => {
  const key = new FileMachineKey({ file: path.join(dir, "machine-key.json") });
  writeFails = "ENOSPC";
  await expect(key.publicKey()).rejects.toMatchObject({ code: "ENOSPC" });
  writeFails = null; failing = dir;
  const wire = await key.publicKey();
  expect((await json("machine-key.json")).spki).toBe(wire.spki);
  expect((await new FileMachineKey({ file: key.file }).publicKey()).spki).toBe(wire.spki);
});

test("the person is told once, not for every save", async () => {
  const shown = [];
  let now = 0;
  const notice = new DiskNotConfirmedNotice({ notifications: { addNotification: async (n) => { shown.push(n.title); } }, translate: async () => (key) => key, now: () => now }).start();
  failing = dir;
  for (let i = 0; i < 3; i++) await kit.savedOrInPlace(kit.writeJsonAtomic(path.join(dir, "a.json"), { i }));
  await Bun.sleep(5);
  expect(shown).toEqual(["Saved, but the disk did not confirm it"]);
  now = 11 * 60_000;
  await kit.savedOrInPlace(kit.writeJsonAtomic(path.join(dir, "a.json"), {}));
  await Bun.sleep(5);
  expect(shown).toHaveLength(2);
  notice.stop();
  now = 60 * 60_000;
  await kit.savedOrInPlace(kit.writeJsonAtomic(path.join(dir, "a.json"), {}));
  await Bun.sleep(5);
  expect(shown).toHaveLength(2);
});
