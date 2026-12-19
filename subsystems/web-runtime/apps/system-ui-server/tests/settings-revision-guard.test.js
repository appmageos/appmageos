// Box 4. Spec: project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md,
// "Saving settings and concurrent writers" (points 1-5). A guarded save never silently drops another
// writer's change: it merges disjoint keys and fails with SETTINGS_CONFLICT on the same key.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { mergeSettingsByKey, settingsRevision } from "../src/server/helpers/settings-revision.js";

let dir, service, events;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "settings-rev-"));
  events = [];
  const appServer = { io: { emit: (event, payload) => events.push({ event, payload }), to: () => ({ emit() {} }) }, getService: async () => ({}) };
  service = new OSConfigurationService(appServer, { systemConfigDir: path.join(dir, "defaults") });
  service.identity = { requireCurrentUser: () => ({ username: "rev-test", home: dir }) };
  service.getCurrentUserConfigDir = () => dir;
  service.chownToUser = () => {};
  service.watchSettingsFile = () => {};
  service.contextManager = { get: () => null };
  service.getGreeterSettings = async () => null; // greeter theme sync writes /var/lib/appmage
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const stored = async (name) => JSON.parse(await fs.readFile(path.join(dir, `${name}.json`), "utf8"));

test("1. a group has a revision; a save changes it and SETTINGS_CHANGED carries it", async () => {
  expect((await service.getSettingsWithRevision("dock")).revision).toBe("none");
  expect(await service.saveSettings("dock", { size: 48 })).toBe(true); // legacy save is unchanged
  const read = await service.getSettingsWithRevision("dock");
  expect(read).toEqual({ settings: { size: 48 }, revision: settingsRevision(await fs.readFile(path.join(dir, "dock.json"), "utf8")) });
  expect(events.at(-1)).toEqual({ event: "SETTINGS_CHANGED", payload: { name: "dock", settings: { size: 48 }, revision: read.revision } });
});

test("2. a guarded save with the current revision writes and returns the new revision", async () => {
  await service.saveSettings("dock", { size: 48, autohide: false });
  const read = await service.getSettingsWithRevision("dock");
  const result = await service.saveSettings("dock", { size: 64, autohide: false }, undefined, { expectedRevision: read.revision, base: read.settings });
  expect(result.ok).toBe(true);
  expect(result.merged).toBe(false);
  expect(result.settings).toEqual({ size: 64, autohide: false });
  expect(result.revision).toBe((await service.getSettingsWithRevision("dock")).revision);
});

test("3. another writer's change to a different key survives a stale guarded save (no lost update)", async () => {
  await service.saveSettings("appearance", { theme: "light", accent: "#111111", fontSize: 14 });
  const page = await service.getSettingsWithRevision("appearance"); // a Settings page opens
  await service.saveSettings("appearance", { ...page.settings, theme: "dark" }); // the Assistant switches to dark
  const mine = { ...page.settings, accent: "#ff0000" }; // the page changes only the accent
  const result = await service.saveSettings("appearance", mine, undefined, { expectedRevision: page.revision, base: page.settings });
  expect(result).toMatchObject({ ok: true, merged: true });
  expect(await stored("appearance")).toEqual({ theme: "dark", accent: "#ff0000", fontSize: 14 });
});

test("4. the same key changed by both writers is a SETTINGS_CONFLICT and nothing is written", async () => {
  await service.saveSettings("appearance", { theme: "light", accent: "#111111" });
  const page = await service.getSettingsWithRevision("appearance");
  await service.saveSettings("appearance", { ...page.settings, accent: "#00ff00" });
  const error = await service.saveSettings("appearance", { ...page.settings, accent: "#ff0000" }, undefined, { expectedRevision: page.revision, base: page.settings }).catch((e) => e);
  expect(error.code).toBe("SETTINGS_CONFLICT");
  expect(error.keys).toEqual(["accent"]);
  expect(await stored("appearance")).toEqual({ theme: "light", accent: "#00ff00" });
});

test("5. a stale revision without base is a conflict, not an overwrite", async () => {
  await service.saveSettings("dock", { size: 48 });
  const { revision } = await service.getSettingsWithRevision("dock");
  await service.saveSettings("dock", { size: 32 });
  const error = await service.saveSettings("dock", { size: 64 }, undefined, { expectedRevision: revision }).catch((e) => e);
  expect(error.code).toBe("SETTINGS_CONFLICT");
  expect(await stored("dock")).toEqual({ size: 32 });
});

test("6. setters read-modify-write under the group lock; an update that keeps the group writes nothing", async () => {
  await service.saveSettings("counter", { n: 0, other: "kept" });
  await Promise.all(Array.from({ length: 8 }, () => service.updateSettingsStrict("counter", async (s) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    return { ...s, n: s.n + 1 };
  })));
  expect(await stored("counter")).toEqual({ n: 8, other: "kept" });
  const { revision } = await service.getSettingsWithRevision("counter");
  expect(await service.updateSettingsStrict("counter", () => null)).toEqual({ n: 8, other: "kept" });
  expect((await service.getSettingsWithRevision("counter")).revision).toBe(revision);
});

test("7. setAppearanceTheme keeps a concurrent guarded save of another key", async () => {
  service.appServer.getService = async () => ({ setColorScheme: async () => ({ ok: true }) });
  await service.saveSettings("appearance", { theme: "light", accent: "#111111" });
  const page = await service.getSettingsWithRevision("appearance");
  await Promise.all([
    service.setAppearanceTheme("dark").catch(() => null),
    service.saveSettings("appearance", { ...page.settings, accent: "#ff0000" }, undefined, { expectedRevision: page.revision, base: page.settings }),
  ]);
  expect(await stored("appearance")).toEqual({ theme: "dark", accent: "#ff0000" });
});

test("merge: deletions and agreeing changes are not conflicts", () => {
  expect(mergeSettingsByKey({ a: 1, b: 2 }, { a: 1 }, { a: 5, b: 2 })).toEqual({ merged: { a: 5 }, conflicts: [] });
  expect(mergeSettingsByKey({ a: 1 }, { a: 2 }, { a: 2, c: 3 })).toEqual({ merged: { a: 2, c: 3 }, conflicts: [] });
  expect(mergeSettingsByKey({ a: { x: 1 } }, { a: { x: 2 } }, { a: { x: 3 } }).conflicts).toEqual(["a"]);
});
