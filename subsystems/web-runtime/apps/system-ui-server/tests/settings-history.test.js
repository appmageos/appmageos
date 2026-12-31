// "undo that". Every settings save is recorded with the value before and after and who
// made it; undo puts the values back, reads them back, and is recorded itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { addEntry, diffSettings, undoPatch } from "../src/server/helpers/settings-history.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { asCaller } from "../src/server/helpers/whose-words.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

async function service() {
  const dir = await mkdtemp(path.join(tmpdir(), "settings-history-"));
  const self = Object.create(OSConfigurationService.prototype);
  Object.assign(self, {
    dir, settingsCache: new Map(), log: { info() {}, warn() {}, error() {}, debug() {} },
    identity: { requireCurrentUser: () => ({ username: "u", uid: 1000 }) },
    getCurrentUserConfigDir: () => dir, chownToUser() {}, watchSettingsFile() {}, announceSettings() {}, ownRevisions: new Map(), applySettings: async () => ({ outcome: {} }),
    getGreeterSettings: async () => ({ theme: "light" }), saveGreeterSettings: async () => {},
  });
  return self;
}
const user = { username: "u", uid: 1000 };
const read = async (self, name) => JSON.parse(await readFile(path.join(self.dir, `${name}.json`), "utf8"));

test("a change is recorded with before, after and who; undo puts it back and is recorded", async () => {
  const self = await service();
  try {
    await self.saveSettings("dock", { position: "bottom", size: 48 }, user);
    await self.saveSettings("dock", { position: "left", size: 48 }, user);
    let list = await self.listSettingsChanges({}, user);
    assert.equal(list.changes[0].by, "you");
    assert.deepEqual(list.changes[0].changes, [{ setting: "dock.position", from: '"bottom"', to: '"left"' }]);

    const undo = await self.undoSettingsChange({}, user);
    assert.deepEqual([undo.ok, undo.verified], [true, true]);
    assert.deepEqual(undo.restored, [{ setting: "dock.position", from: "left", to: "bottom" }]);
    assert.equal((await read(self, "dock")).position, "bottom");

    list = await self.listSettingsChanges({}, user);
    assert.equal(list.changes[0].undoOf, list.changes[1].id, "the undo is itself a change");
    assert.equal(list.changes[1].undone, true);
    // redo puts back what the undo took away.
    const redo = await self.undoSettingsChange({ redo: true }, user);
    assert.equal(redo.ok, true);
    assert.equal((await read(self, "dock")).position, "left");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("the Assistant's changes are marked as the Assistant's", async () => {
  const self = await service();
  try {
    await self.saveSettings("dock", { position: "bottom" }, user);
    await elevationNeeds.run({ missing: null }, () => self.saveSettings("dock", { position: "right" }, user));
    const list = await self.listSettingsChanges({ by: "assistant" }, user);
    assert.equal(list.count, 1);
    assert.equal(list.changes[0].changes[0].to, '"right"');
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("what an installed app or an automation changed is not said to be the person's", async () => {
  const self = await service();
  try {
    await asCaller("app", () => self.saveSettings("dock", { position: "right" }, user));
    assert.equal((await self.listSettingsChanges({}, user)).changes[0].by, "app");
    await runAsAgent(() => elevationNeeds.run({ missing: null, threadId: "workflow-1" }, () => self.saveSettings("dock", { position: "left" }, user)), "automation");
    assert.equal((await self.listSettingsChanges({}, user)).changes[0].by, "automation");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("a key changed again since is left alone, and nothing put back is not reported as done", async () => {
  const self = await service();
  try {
    await self.saveSettings("dock", { position: "bottom" }, user);
    await self.saveSettings("dock", { position: "left" }, user);
    const first = (await self.listSettingsChanges({}, user)).changes[0].id;
    // Dragged on later by someone else, after the coalescing window: a different actor.
    await elevationNeeds.run({ missing: null }, () => self.saveSettings("dock", { position: "top" }, user));
    const out = await self.undoSettingsChange({ id: first }, user);
    assert.deepEqual([out.ok, out.code], [false, "NOTHING_RESTORED"]);
    assert.equal(out.skipped[0].reason, "changed again since");
    assert.equal((await read(self, "dock")).position, "top");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("secrets and account groups are never kept", async () => {
  const self = await service();
  try {
    await self.saveSettings("ai-agent", { model: "a", apiKey: "sk-secret-1" }, user);
    await self.saveSettings("ai-agent", { model: "b", apiKey: "sk-secret-2" }, user);
    await self.saveSettings("online_accounts", { accounts: [{ token: "t" }] }, user);
    const raw = await readFile(path.join(self.dir, "settings-history.json"), "utf8");
    assert.doesNotMatch(raw, /sk-secret|apiKey|online_accounts/u);
    assert.match(raw, /"model"/u);
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("a dragged slider is one change, first value to last; nothing changed records nothing", () => {
  let list = addEntry([], { group: "audio", changes: diffSettings({ v: 10 }, { v: 20 }), by: "you", now: 1000 });
  list = addEntry(list, { group: "audio", changes: diffSettings({ v: 20 }, { v: 35 }), by: "you", now: 2000 });
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].changes[0].from, list[0].changes[0].to], [10, 35]);
  list = addEntry(list, { group: "audio", changes: diffSettings({ v: 35 }, { v: 10 }), by: "you", now: 3000 });
  assert.equal(list.length, 0, "dragged back to where it started: no change left");
  assert.deepEqual(diffSettings({ a: 1 }, { a: 1 }), []);
  assert.deepEqual(undoPatch({ changes: [{ key: "k", unset: true, to: 5 }] }, { k: 5, o: 1 }).next, { o: 1 }, "a key that was unset is removed again");
});

test("undo and recent-changes questions find the new methods first", async () => {
  const catalogue = await new AgentCatalogue().load();
  assert.equal(catalogue.find("undo that", { limit: 1, guides: 0 }).entries[0]?.id, "rpc:OSConfigurationRpc.undoSettingsChange");
  assert.equal(catalogue.find("put it back the way it was", { limit: 1, guides: 0 }).entries[0]?.id, "rpc:OSConfigurationRpc.undoSettingsChange");
  assert.equal(catalogue.find("what did you change", { limit: 1, guides: 0 }).entries[0]?.id, "rpc:OSConfigurationRpc.listSettingsChanges");
});

test("regression: undo called twice walks back two changes instead of redoing the first (undo both of those)", async () => {
  const self = await service();
  try {
    await self.saveSettings("desktop-behavior", { snapToGrid: false, rememberSize: true }, user);
    await self.saveSettings("desktop-behavior", { snapToGrid: true, rememberSize: true }, user);
    await elevationNeeds.run({ missing: null }, () => self.saveSettings("desktop-behavior", { snapToGrid: true, rememberSize: false }, user));
    assert.equal((await self.undoSettingsChange({}, user)).ok, true);
    assert.equal((await self.undoSettingsChange({}, user)).ok, true);
    assert.deepEqual(await read(self, "desktop-behavior"), { snapToGrid: false, rememberSize: true });
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("undo count: 2 undoes the latest two changes in one call", async () => {
  const self = await service();
  try {
    await self.saveSettings("desktop-behavior", { snapToGrid: false, rememberSize: true }, user);
    await self.saveSettings("desktop-behavior", { snapToGrid: true, rememberSize: true }, user);
    await elevationNeeds.run({ missing: null }, () => self.saveSettings("desktop-behavior", { snapToGrid: true, rememberSize: false }, user));
    const out = await self.undoSettingsChange({ count: 2 }, user);
    assert.deepEqual([out.ok, out.undone.length], [true, 2]);
    assert.deepEqual(await read(self, "desktop-behavior"), { snapToGrid: false, rememberSize: true });
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

// 2026-12-09 test laptop showcase s04: "like Windows", "now like a Mac", "undo that" left the Mac style on
// screen: themeId (an internal key) was never recorded, only the accent came back, and two style
// changes a few seconds apart in one conversation would have been one change.
test("regression: undo after two desktop style changes puts back the exact previous style", async () => {
  const self = await service();
  const theme = (id, accent) => ({ id, name: id, gtkThemeLight: `${id}-gtk`, gtkThemeDark: `${id}-gtk-dark`, iconTheme: `${id}-icons`, cursorTheme: "Adwaita",
    tokens: { light: { "--os-accent-default": accent }, dark: { "--os-accent-default": accent } } });
  self.systemConfigDir = path.join(self.dir, "system");
  const themes = { orion: theme("orion", "#8b5cf6"), "redmond-mica": theme("redmond-mica", "#60cdff"), "cupertino-silk": theme("cupertino-silk", "#0a84ff") };
  self.appServer = { io: null, getService: async (name) => {
    if (name !== "ThemeService") throw new Error(`no ${name}`);
    return { listThemes: async () => Object.values(themes).map((t) => ({ id: t.id, name: t.id === "redmond-mica" ? "Redmond (Windows)" : t.id === "cupertino-silk" ? "Cupertino (Mac)" : "Orion", default: t.id === "orion" })),
      getTheme: async (id) => structuredClone(themes[id]) };
  } };
  try {
    await self.saveSettings("appearance", { theme: "light", themeId: "orion", accent: "#8b5cf6" }, user);
    const asAssistant = (fn) => elevationNeeds.run({ missing: null, threadId: "t-style" }, fn);
    assert.equal((await asAssistant(() => self.setDesktopStyle("redmond-mica", user))).verified, true);
    assert.equal((await asAssistant(() => self.setDesktopStyle("cupertino-silk", user))).verified, true);
    const undo = await asAssistant(() => self.undoSettingsChange({}, user));
    assert.equal(undo.ok, true, JSON.stringify(undo));
    const after = await read(self, "appearance");
    assert.equal(after.themeId, "redmond-mica", "back to the style before the last change, not the one before that");
    assert.equal(after.accent, "#60cdff");
    assert.equal(after.iconTheme, "redmond-mica-icons");
    assert.equal(after.themeTokens?.id, "redmond-mica");
    // and the undo before it goes back to where the conversation started
    const second = await asAssistant(() => self.undoSettingsChange({}, user));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal((await read(self, "appearance")).themeId, "orion");
  } finally { await rm(self.dir, { recursive: true, force: true }); }
});

test("the person's own slider drags still coalesce; the Assistant's changes never do", () => {
  const now = Date.parse("2026-12-09T10:00:00Z");
  let list = addEntry([], { group: "dock", changes: [{ key: "size", from: 40, to: 44 }], by: "you", now });
  list = addEntry(list, { group: "dock", changes: [{ key: "size", from: 44, to: 48 }], by: "you", now: now + 500 });
  assert.equal(list.length, 1);
  let mine = addEntry([], { group: "dock", changes: [{ key: "size", from: 40, to: 44 }], by: "assistant", thread: "t", now });
  mine = addEntry(mine, { group: "dock", changes: [{ key: "size", from: 44, to: 48 }], by: "assistant", thread: "t", now: now + 500 });
  assert.equal(mine.length, 2);
});
