// Settings › Language & Region: the regional formats (locale.formats, the same
// choice as the installer's "Formats") are shown and changed here; a suggestion is never saved as
// a choice, and changing the language no longer wipes the rest of the group.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

const page = {
  querySelector: (s) => (s === "#desktop-language-select" ? { value: "en" } : null),
  documentElement: { setAttribute() {} },
};
ownGlobals({
  window: { dispatchEvent: () => true },
  document: page,
  localStorage: { getItem: () => null, setItem() {} },
  CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
});
const { default: LanguagePanel } = await import("../src/client/components/panels/LanguagePanel.js");

function shellWith(locale) {
  const calls = [];
  const shell = {
    t: (k, p) => (p ? k.replace(/\{(\w+)\}/g, (_, n) => p[n]) : k),
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "OSConfigurationRpc.getSettings") return locale;
      if (method === "OSConfigurationRpc.getKeyboardState") return { layout: "us", layoutsList: [{ code: "us", name: "English (US)" }] };
      if (method === "SystemRpc.listFormatLocales") return { locales: ["en_US.UTF-8", "en_IN.UTF-8", "en_GB.UTF-8"] };
      if (method === "SystemRpc.listTimezones") return [{ zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata" }];
      if (method === "OSConfigurationRpc.setSetting") return { ok: true };
      return null;
    },
  };
  return { shell, calls };
}

test("the panel shows the formats: what is set, else the language in the time zone's country", async () => {
  const { shell } = shellWith({ language: "en", timezone: "Asia/Kolkata" });
  const container = { innerHTML: "" };
  const panel = new LanguagePanel();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /id="formats-picker-host"/);
  assert.match(container.innerHTML, /name="formats" value="en_IN.UTF-8"/, "derived from Asia/Kolkata");
  assert.match(container.innerHTML, />Suggested</);
  const set = shellWith({ language: "en", timezone: "Asia/Kolkata", formats: "en_GB.UTF-8" });
  const other = { innerHTML: "" };
  await new LanguagePanel().render(set.shell, other);
  assert.match(other.innerHTML, /name="formats" value="en_GB.UTF-8"/, "a choice already made is shown as it is");
  assert.doesNotMatch(other.innerHTML, />Suggested</);
});

test("save writes the formats only when the person picked them, one key at a time", async () => {
  const { shell, calls } = shellWith({ language: "en", timezone: "Asia/Kolkata" });
  const panel = new LanguagePanel();
  await panel.render(shell, { innerHTML: "" });
  await panel.save(shell);
  const sets = calls.filter(([m]) => m === "OSConfigurationRpc.setSetting").map(([, p]) => p);
  assert.deepEqual(sets, [], "neither the suggestion nor the unchanged language is saved");
  assert.ok(!calls.some(([m, p]) => m === "OSConfigurationRpc.saveSettings" && p?.name === "locale"), "no whole-group save that drops the clock, world clocks and formats");
  panel.formatsState.value = "en_IN.UTF-8"; panel.formatsState.chosen = true;
  calls.length = 0;
  await panel.save(shell);
  assert.ok(calls.some(([m, p]) => m === "OSConfigurationRpc.setSetting" && p.key === "formats" && p.value === "en_IN.UTF-8"));
});

test("a language that was not saved is said, not shown as changed", async () => {
  for (const answer of [{ ok: false, error: "raw" }, new Error("raw")]) {
    const { shell } = shellWith({ language: "en", timezone: "Asia/Kolkata" });
    const read = shell.rpc, shown = [];
    shell.rpc = async (method, params) => { if (method !== "OSConfigurationRpc.setSetting") return read(method, params); if (answer instanceof Error) throw answer; return answer; };
    shell.appClient = { tx: { setLanguage: async (code) => { shown.push(code); }, getCurrentLanguage: () => "en" } };
    const panel = Object.assign(new LanguagePanel(), { shell: Object.assign(shell, { log: { warn() {} } }) });
    await panel.render(shell, { innerHTML: "" });
    const query = page.querySelector;
    page.querySelector = (s) => (s === "#desktop-language-select" ? { value: "ta" } : null);
    try { await assert.rejects(panel.save(shell), { message: "The language could not be saved. Try again." }); } finally { page.querySelector = query; }
    assert.deepEqual([shown, panel.savedLanguage], [[], "en"]);
  }
});
