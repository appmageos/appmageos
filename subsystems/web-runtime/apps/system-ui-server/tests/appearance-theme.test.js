// Switching light/dark changes only the theme key of the appearance settings (saved
// whole), applies the GTK colour scheme, and reads the setting back.
import test from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";

function fake(initial) {
  const store = { appearance: { ...initial } };
  const commands = [];
  return {
    store, commands,
    log: { warn() {}, info() {} },
    identity: { requireCurrentUser: () => ({ username: "u" }) },
    appServer: { getService: async () => ({ runUserCommand: async (c) => { commands.push(c); return { success: true }; } }) },
    getSettings: async (name) => store[name],
    saveSettings: async (name, settings) => { store[name] = settings; },
    updateSettingsStrict: async function (n, fn) { const next = await fn(structuredClone((await this.getSettings(n)) || {})); if (next) await this.saveSettings(n, next); return next || (await this.getSettings(n)); }, // Setters read-modify-write under the group's lock
  };
}

test("dark mode: only the theme changes, GTK follows, and the result is confirmed", async () => {
  const self = fake({ theme: "light", accent: "#123456", themeId: "aurora" });
  const out = await OSConfigurationService.prototype.setAppearanceTheme.call(self, "dark");
  assert.deepEqual(self.store.appearance, { theme: "dark", accent: "#123456", themeId: "aurora" });
  assert.deepEqual(self.commands[0], ["gsettings", "set", "org.gnome.desktop.interface", "color-scheme", "prefer-dark"]);
  assert.deepEqual([out.ok, out.verified, out.changed, out.observed.theme], [true, true, true, "dark"]);
});

test("already in that mode: confirmed, nothing saved", async () => {
  const self = fake({ theme: "dark" });
  let saved = false; self.saveSettings = async () => { saved = true; };
  const out = await OSConfigurationService.prototype.setAppearanceTheme.call(self, "dark");
  assert.deepEqual([out.verified, out.changed, saved], [true, false, false]);
});

test("a save that didn't stick is not reported as done", async () => {
  const self = fake({ theme: "light" });
  self.saveSettings = async () => {}; // the write is lost
  const out = await OSConfigurationService.prototype.setAppearanceTheme.call(self, "dark");
  assert.deepEqual([out.ok, out.verified, out.observed.theme], [false, false, "light"]);
});
