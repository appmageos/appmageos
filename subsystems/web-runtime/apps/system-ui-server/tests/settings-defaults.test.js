// A settings group file keeps only what someone chose, so a changed default reaches everyone who
// never chose; files written before that (every default frozen in) get the declared default
// changes once. Spec: project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md,
// "What a group file keeps". Found 2026-12-16 on a test laptop: desktop-behavior rememberWorkspace
// stayed true in the stored file after its default became false, so apps still jumped to their
// last workspace.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";

const OLD_BEHAVIOR = { openInTabs: true, snapToGrid: true, snapGrid: "medium", rememberSize: true, rememberPosition: true, rememberWorkspace: true, reopenAppsOnLogin: false };
const NEW_BEHAVIOR = { ...OLD_BEHAVIOR, rememberPosition: false, rememberWorkspace: false };
const user = { username: "u", uid: 1000 };

async function service(defaults = { "desktop-behavior": NEW_BEHAVIOR }) {
  const dir = await mkdtemp(path.join(tmpdir(), "settings-defaults-"));
  const systemConfigDir = path.join(dir, "defaults");
  const configDir = path.join(dir, "config");
  await mkdir(systemConfigDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  for (const [name, value] of Object.entries(defaults)) await writeFile(path.join(systemConfigDir, `${name}.json`), JSON.stringify(value));
  const self = Object.create(OSConfigurationService.prototype);
  Object.assign(self, {
    dir, systemConfigDir, configDir, settingsCache: new Map(), log: { info() {}, warn() {}, error() {}, debug() {} },
    identity: { requireCurrentUser: () => user },
    getCurrentUserConfigDir: () => configDir, chownToUser() {}, watchSettingsFile() {}, announceSettings() {}, ownRevisions: new Map(), applySettings: async () => ({ outcome: {} }),
    getGreeterSettings: async () => ({ theme: "light" }), saveGreeterSettings: async () => {},
  });
  return self;
}
const file = (self, name) => path.join(self.configDir, `${name}.json`);
const stored = async (self, name) => JSON.parse(await readFile(file(self, name), "utf8"));
const exists = async (p) => readFile(p).then(() => true, () => false);
const history = (self, entries) => writeFile(path.join(self.configDir, "settings-history.json"), JSON.stringify({ version: 1, entries }));

test("a 0.2 file that froze the old defaults gets the new default once started", async () => {
  const self = await service();
  try {
    await writeFile(file(self, "desktop-behavior"), JSON.stringify({ ...OLD_BEHAVIOR, snapGrid: "fine" }));
    await self.applyChangedDefaults(user);
    const behavior = await self.getSettings("desktop-behavior", user);
    assert.equal(behavior.rememberWorkspace, false);
    assert.equal(behavior.rememberPosition, false);
    assert.equal(behavior.snapGrid, "fine", "a key the person chose stays");
    const raw = await stored(self, "desktop-behavior");
    assert.equal(Object.hasOwn(raw, "rememberWorkspace"), false, "the frozen old default is dropped from the file");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("a person's own choice of the old value survives, and the pass runs only once", async () => {
  const self = await service();
  try {
    await writeFile(file(self, "desktop-behavior"), JSON.stringify(OLD_BEHAVIOR));
    await history(self, [
      { id: "a", at: "2026-11-01T00:00:00.000Z", by: "you", group: "desktop-behavior", changes: [{ key: "rememberWorkspace", from: false, to: true }] },
      // The old whole-file first save: every default "set" at once is not a choice.
      { id: "b", at: "2026-10-01T00:00:00.000Z", by: "you", group: "desktop-behavior", changes: [{ key: "rememberPosition", unset: true, to: true }, { key: "openInTabs", unset: true, to: true }] },
    ]);
    const first = await self.applyChangedDefaults(user);
    assert.deepEqual(first.dropped, ["desktop-behavior.rememberPosition"]);
    let behavior = await self.getSettings("desktop-behavior", user);
    assert.equal(behavior.rememberWorkspace, true, "set by the person: kept");
    assert.equal(behavior.rememberPosition, false, "only ever written by the whole-file save: the new default");

    // Later the person picks the old value for position too, and the history forgets both choices.
    await self.saveSettings("desktop-behavior", { ...behavior, rememberPosition: true }, user);
    await history(self, []);
    const again = await self.applyChangedDefaults(user);
    assert.deepEqual(again, { applied: [], dropped: [] });
    behavior = await self.getSettings("desktop-behavior", user);
    assert.equal(behavior.rememberWorkspace, true);
    assert.equal(behavior.rememberPosition, true);
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("a user with no file is marked done and just reads the new defaults", async () => {
  const self = await service();
  try {
    const result = await self.applyChangedDefaults(user);
    assert.deepEqual(result.dropped, []);
    assert.equal(result.applied.length > 0, true);
    assert.equal(await exists(file(self, "desktop-behavior")), false);
    assert.equal((await self.getSettings("desktop-behavior", user)).rememberWorkspace, false);
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("going forward: reading does not write the defaults, and a save keeps only what was chosen", async () => {
  const self = await service({ "desktop-behavior": OLD_BEHAVIOR });
  try {
    const read = await self.getSettings("desktop-behavior", user);
    assert.equal(read.rememberWorkspace, true);
    assert.equal(await exists(file(self, "desktop-behavior")), false, "a read leaves no file");

    // Settings saves the whole group with one key changed.
    await self.saveSettings("desktop-behavior", { ...read, snapGrid: "fine" }, user);
    assert.deepEqual(await stored(self, "desktop-behavior"), { snapGrid: "fine" });

    // A later release changes a default: it reaches this user, who never chose it.
    await writeFile(path.join(self.systemConfigDir, "desktop-behavior.json"), JSON.stringify(NEW_BEHAVIOR));
    const after = await self.getSettings("desktop-behavior", user);
    assert.equal(after.rememberWorkspace, false);
    assert.equal(after.snapGrid, "fine");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("a key set to a non-default value and then back stays the person's choice; undo works on the lean file", async () => {
  const self = await service();
  try {
    const read = await self.getSettings("desktop-behavior", user);
    await self.saveSettings("desktop-behavior", { ...read, rememberWorkspace: true }, user);
    assert.deepEqual(await stored(self, "desktop-behavior"), { rememberWorkspace: true });
    await self.saveSettings("desktop-behavior", { ...read, rememberWorkspace: false }, user);
    assert.deepEqual(await stored(self, "desktop-behavior"), { rememberWorkspace: false }, "kept: the person chose it");

    const fresh = await service();
    try {
      const base = await fresh.getSettings("desktop-behavior", user);
      await fresh.saveSettings("desktop-behavior", { ...base, snapGrid: "coarse" }, user);
      const hist = JSON.parse(await readFile(path.join(fresh.configDir, "settings-history.json"), "utf8"));
      assert.deepEqual(hist.entries[0].changes.map((c) => c.key), ["snapGrid"], "the first save records only the key that changed, not every default");
      const undone = await fresh.undoSettingsChange({}, user);
      assert.equal(undone.ok, true);
      assert.equal((await fresh.getSettings("desktop-behavior", user)).snapGrid, "medium");
    } finally { await rm(fresh.dir, { recursive: true, force: true }); }
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("updateSettingsStrict reads back the group with defaults applied", async () => {
  const self = await service();
  try {
    const out = await self.updateSettingsStrict("desktop-behavior", (s) => ({ ...s, snapGrid: "fine" }), user);
    assert.equal(out.snapGrid, "fine");
    assert.equal(out.rememberWorkspace, false);
    assert.deepEqual(await stored(self, "desktop-behavior"), { snapGrid: "fine" });
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("Print Queue is in the launcher, also for someone whose stored list copied the old default", async () => {
  const shipped = JSON.parse(await readFile(new URL("../src/server/defaults/launcher-apps.json", import.meta.url), "utf8"));
  assert.equal(shipped.hidden.includes("org.appmage.PrintQueue"), false);
  assert.equal(shipped.hidden.includes("org.appmage.OpenWith"), true);
  const self = await service({ "launcher-apps": shipped });
  try {
    await writeFile(file(self, "launcher-apps"), JSON.stringify({ hidden: ["org.appmage.PrintQueue", ...shipped.hidden, "org.appmage.Chess"] }));
    await self.applyChangedDefaults(user);
    assert.deepEqual((await self.getSettings("launcher-apps", user)).hidden, [...shipped.hidden, "org.appmage.Chess"], "the person's own hidden app stays hidden");
    // Hidden by the person afterwards: it stays hidden at the next start.
    await self.saveSettings("launcher-apps", { hidden: ["org.appmage.PrintQueue"] }, user);
    await self.applyChangedDefaults(user);
    assert.deepEqual((await self.getSettings("launcher-apps", user)).hidden, ["org.appmage.PrintQueue"]);
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});
