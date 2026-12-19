// The desktop style (Mac, Windows, Ubuntu look) can be switched by the name people use,
// the way Settings > Appearance does it, and is read back.
import test from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { matchStyle } from "../src/server/helpers/os-config/DesktopStyle.js";

// What each theme looks like is its own data (looksLike, flagship, default), as in the bundled JSONs.
const THEMES = [
  { id: "orion", name: "Orion", osPreset: "orion", looksLike: ["appmage", "default"], flagship: true, default: true },
  { id: "yaru-ubuntu", name: "Yaru", osPreset: "ubuntu", looksLike: ["ubuntu", "gnome"], flagship: true },
  { id: "cupertino-silk", name: "Silk", osPreset: "cupertino", looksLike: ["mac", "macos", "apple"], flagship: true, inStore: true },
  { id: "aero", name: "Crystal", osPreset: "redmond", looksLike: ["windows", "glass"] },
  { id: "redmond-mica", name: "Slate", osPreset: "chromeos", looksLike: ["windows", "microsoft"], flagship: true },
];
const DATA = { "yaru-ubuntu": { id: "yaru-ubuntu", gtkThemeLight: "Yaru", iconTheme: "Yaru", tokens: { dark: { "--os-accent-default": "#e95420" } } } };

function fake(appearance, themes = THEMES) {
  const store = { appearance: { ...appearance } };
  return {
    _styleFields: OSConfigurationService.prototype._styleFields,
    store, identity: { requireCurrentUser: () => ({ username: "u" }) },
    appServer: { getService: async () => ({ listThemes: async () => themes, getTheme: async (id) => DATA[id] }) },
    getSettings: async (name) => store[name],
    saveSettings: async (name, settings) => { store[name] = settings; },
    updateSettingsStrict: async function (n, fn) { const next = await fn(structuredClone((await this.getSettings(n)) || {})); if (next) await this.saveSettings(n, next); return next || (await this.getSettings(n)); }, // Setters read-modify-write under the group's lock
  };
}
const set = (self, style) => OSConfigurationService.prototype.setDesktopStyle.call(self, style);

test("names people use find the style", () => {
  assert.equal(matchStyle(THEMES, "make it look like ubuntu").id, "yaru-ubuntu");
  assert.equal(matchStyle(THEMES, "mac").id, "cupertino-silk");
  assert.equal(matchStyle(THEMES, "Windows style").id, "redmond-mica");
  assert.equal(matchStyle(THEMES, "Orion").id, "orion");
  assert.equal(matchStyle(THEMES, "the default AppMage look").id, "orion");
  assert.equal(matchStyle(THEMES, "Crystal").id, "aero", "a theme's own name beats the flagship of its look");
  assert.equal(matchStyle(THEMES, "banana"), null);
});

test("an installed style is applied like Settings does and read back", async () => {
  const self = fake({ theme: "dark", themeId: "orion", accent: "#8b5cf6", uiFontSize: 14 });
  const out = await set(self, "ubuntu");
  assert.deepEqual([out.ok, out.verified, out.changed, out.observed.style, out.observed.looksLike], [true, true, true, "yaru-ubuntu", "ubuntu"]);
  const saved = self.store.appearance;
  assert.deepEqual([saved.themeId, saved.accent, saved.gtkThemeLight, saved.iconTheme, saved.uiFontSize, saved.theme], ["yaru-ubuntu", "#e95420", "Yaru", "Yaru", 14, "dark"]);
});

test("an App Center style is not claimed: it says to install it first", async () => {
  const self = fake({ themeId: "orion" });
  const out = await set(self, "mac");
  assert.deepEqual([out.ok, out.code, out.style], [false, "NOT_INSTALLED", "cupertino-silk"]);
  assert.equal(self.store.appearance.themeId, "orion");
  assert.equal(out.install.params.apply, true, "one approved step installs and switches");
});

test("a save that didn't stick is not reported as done", async () => {
  const self = fake({ themeId: "orion" });
  self.saveSettings = async () => {};
  const out = await set(self, "ubuntu");
  assert.deepEqual([out.ok, out.verified], [false, false]);
});

test("an unknown style lists the ones there are", async () => {
  const out = await set(fake({}), "banana");
  assert.equal(out.code, "UNKNOWN_STYLE");
  assert.ok(out.styles.some((s) => s.id === "yaru-ubuntu" && s.looksLike === "ubuntu" && s.installed));
});

// Installing a style and switching to it is one approved step, through the same switch
// Settings uses (a voice turn had one call too few for switch -> install -> switch).
test("installing a theme with apply switches to it through setDesktopStyle, read back", async () => {
  const { default: AppCenterService } = await import("../src/server/services/AppCenterService.js");
  const switched = [];
  const svc = Object.create(AppCenterService.prototype);
  svc.providers.get("appmage").browse = async (id) => [{ id, name: "Synthwave Neon", contentType: "theme", runtimeId: "synthwave", installed: true }];
  svc.appServer = { getService: async (name) => name === "OSConfigurationService"
    ? { setDesktopStyle: async (style) => { switched.push(style); return { ok: true, verified: true, observed: { style } }; } } : null };
  const out = await svc.providers.get("appmage").applyContentExtension("theme.synthwave");
  assert.deepEqual([switched, out.verified, out.observed.style], [["synthwave"], true, "synthwave"]);
  svc.appServer = { getService: async () => ({ setDesktopStyle: async () => ({ ok: false, code: "VERIFICATION_FAILED", error: "did not stick" }) }) };
  await assert.rejects(svc.providers.get("appmage").applyContentExtension("theme.synthwave"), /did not stick/u, "a switch that did not stick is an error");
});

// The panel icon colour comes with the style, like the accent.
test("switching style drops the last icon colour so the style's own panel icon colour shows", async () => {
  const self = fake({ theme: "dark", themeId: "orion", accent: "#7c3aed", iconAccent: "#C084FC" });
  await set(self, "ubuntu");
  assert.equal(self.store.appearance.accent, "#e95420");
  assert.equal("iconAccent" in self.store.appearance, false, "Ubuntu's white panel icons, not the last style's purple");
});
