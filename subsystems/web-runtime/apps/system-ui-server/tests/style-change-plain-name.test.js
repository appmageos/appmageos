// 2026-12-10 showcase: "make it look like Windows" showed "Desktop style: Orion → Slate" in the
// action strip. Viewers heard Windows; the strip names a style by the system it looks like.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { styleLabel } from "../src/server/helpers/os-config/DesktopStyle.js";
import { historyNote } from "../src/server/helpers/settings-history.js";
import OSConfigurationServiceModule from "../src/server/services/OSConfigurationService.js";
import { allThemeManifests } from "./helpers/theme-manifests.js";

const OSConfigurationService = OSConfigurationServiceModule?.default || OSConfigurationServiceModule;

test("a style that looks like a system is named for it; others keep their name", async () => {
  const themes = allThemeManifests().map(({ theme }) => theme);
  const label = Object.fromEntries(themes.map((t) => [t.id, styleLabel(t)]));
  assert.equal(label["redmond-mica"], "Windows");
  assert.equal(label["cupertino-silk"], "Mac");
  assert.equal(label["yaru-ubuntu"], "Ubuntu");
  assert.equal(label.orion, "Orion");
  assert.equal(label.synthwave, "Synthwave");
});

test("regression: the recorded style change the strip shows reads Orion → Windows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "style-name-"));
  const themes = [{ id: "orion", name: "Orion", looksLike: ["appmage", "default"] }, { id: "redmond-mica", name: "Slate", looksLike: ["windows", "microsoft"] }];
  const emitted = [];
  const fake = {
    appServer: { getService: async () => ({ listThemes: async () => themes }), io: { emit: (topic, data) => emitted.push({ topic, data }) } },
    _settingsHistoryPath: () => path.join(dir, "settings-history.json"),
    chownToUser() {}, log: { warn() {}, info() {}, debug() {}, error() {} },
  };
  await historyNote.run({ by: "assistant" }, () => OSConfigurationService.prototype._recordSettingsChange.call(fake, "appearance", { themeId: "orion" }, { themeId: "redmond-mica" }, "tester"));
  const change = emitted.find((e) => e.topic === "assistant:settings-change")?.data?.changes?.[0];
  assert.deepEqual([change?.label, change?.fromName, change?.toName], ["Desktop style", "Orion", "Windows"]);
});
