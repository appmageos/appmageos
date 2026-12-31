// One user-facing setting is changed as the Settings app saves it and read back; the
// schema and the defaults can't drift apart; the catalogue runs setting:<group>.<key> through it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import { loadSettingsSchema, schemaDrift, checkSettingValue } from "../src/server/helpers/os-config/SettingsSchema.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

function fake(appearance) {
  const store = { appearance: { ...appearance } };
  return { store, identity: { requireCurrentUser: () => ({ username: "u" }) }, _liveSetting: OSConfigurationService.prototype._liveSetting,
    getSettings: async (name) => store[name], saveSettings: async (name, settings) => { store[name] = settings; }, updateSettingsStrict: async function (n, fn) { const next = await fn(structuredClone((await this.getSettings(n)) || {})); if (next) await this.saveSettings(n, next); return next || (await this.getSettings(n)); } };
}
const set = (self, ...args) => OSConfigurationService.prototype.setSetting.call(self, ...args);

test("one key changes, the rest of the group stays, and it is read back", async () => {
  const self = fake({ theme: "dark", accent: "#8b5cf6", uiFontSize: 14 });
  const out = await set(self, "appearance", "uiFontSize", 18);
  assert.deepEqual([out.ok, out.verified, out.changed, out.observed.value, out.previous], [true, true, true, 18, 14]);
  assert.deepEqual(self.store.appearance, { theme: "dark", accent: "#8b5cf6", uiFontSize: 18 });
});

test("values are checked against the schema; internal and unknown keys are refused", async () => {
  const self = fake({ uiFontSize: 14 });
  assert.equal((await set(self, "appearance", "uiFontSize", 99)).code, "INVALID_VALUE");
  assert.equal((await set(self, "appearance", "contrast", "extreme")).code, "INVALID_VALUE");
  const theme = await set(self, "appearance", "theme", "dark");
  assert.equal(theme.code, "NOT_A_USER_SETTING"); assert.match(theme.error, /setAppearanceTheme/u);
  assert.equal((await set(self, "appearance", "nope", 1)).code, "UNKNOWN_SETTING");
  assert.deepEqual(self.store.appearance, { uiFontSize: 14 });
  assert.deepEqual(checkSettingValue({ type: "color" }, "#22C55E"), { value: "#22c55e" });
  assert.deepEqual(checkSettingValue({ type: "boolean" }, "true"), { value: true });
});

test("a save that didn't stick is not reported as done", async () => {
  const self = fake({ reducedMotion: false });
  self.saveSettings = async () => {};
  const out = await set(self, "appearance", "reducedMotion", true);
  assert.deepEqual([out.ok, out.verified], [false, false]);
});

test("every default key is described or internal (no drift)", async () => {
  const schema = await loadSettingsSchema();
  for (const group of Object.keys(schema.groups)) {
    const defaults = JSON.parse(await readFile(new URL(`../src/server/defaults/${group}.json`, import.meta.url), "utf8"));
    assert.deepEqual(schemaDrift(schema, group, defaults), { undescribed: [], missing: [] }, group);
  }
  assert.deepEqual(schemaDrift(schema, "appearance", { brandNewKey: 1 }).undescribed, ["brandNewKey"]);
});

test("do setting:<group>.<key> is one setSetting operation", async () => {
  const registry = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });
  const out = await registry.resolve({ cmd: "do setting:appearance.reducedMotion", args: { value: true } });
  assert.deepEqual(out.ops, [{ tool: "os_rpc_call", args: { method: "OSConfigurationRpc.setSetting", params: { group: "appearance", key: "reducedMotion", value: true } } }]);
});

test("a number setting takes a step from its current value, kept in range", () => {
  const spec = { type: "integer", min: 11, max: 22 };
  assert.deepEqual(checkSettingValue(spec, "+2", 14), { value: 16 });
  assert.deepEqual(checkSettingValue(spec, "-4", 14), { value: 11 });
  assert.deepEqual(checkSettingValue(spec, "+20", 14), { value: 22 });
  assert.match(checkSettingValue(spec, "+2", undefined).error, /current value/u);
});

// 2026-12-09: "switch the system language to Tamil" had no setting to act on (it was internal,
// "needs a new login"); the Assistant only answered in Tamil. Every window redraws live instead.
test("the interface language is a setting: the shipped languages, named in any of their words", async () => {
  const schema = await loadSettingsSchema();
  const spec = schema.groups.locale.settings.language;
  assert.ok(spec, "locale.language is a user-facing setting");
  assert.equal(schema.groups.locale.internal.language, undefined);
  const { readdir } = await import("node:fs/promises");
  const shipped = (await readdir(new URL("../src/client/i18n/", import.meta.url))).filter((f) => /^[a-z]{2}\.json$/u.test(f)).map((f) => f.slice(0, 2)).sort();
  assert.deepEqual([...spec.values].sort(), shipped, "one value per shipped dictionary");
  assert.deepEqual(checkSettingValue(spec, "Tamil"), { value: "ta" });
  assert.deepEqual(checkSettingValue(spec, "english"), { value: "en" });
  assert.deepEqual(checkSettingValue(spec, "العربية"), { value: "ar" });
  assert.match(checkSettingValue(spec, "Klingon").error, /expects one of/u);
  const store = { locale: { language: "en_US.UTF-8", use24h: false } };
  const self = { identity: { requireCurrentUser: () => ({ username: "u" }) }, _liveSetting: OSConfigurationService.prototype._liveSetting,
    getSettings: async (name) => store[name], saveSettings: async (name, settings) => { store[name] = settings; }, updateSettingsStrict: async function (n, fn) { const next = await fn(structuredClone((await this.getSettings(n)) || {})); if (next) await this.saveSettings(n, next); return next || (await this.getSettings(n)); } };
  const out = await set(self, "locale", "language", "Tamil");
  assert.deepEqual([out.ok, out.changed, out.observed.value], [true, true, "ta"]);
  assert.deepEqual(store.locale, { language: "ta", use24h: false }, "the clock setting is kept");
  const back = await set(self, "locale", "language", "en");
  assert.deepEqual([back.ok, store.locale.language], [true, "en"]);
});
