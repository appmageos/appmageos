// Language, formats and keyboard are the person's own: Settings and the
// installer's region page save them per user; the system locale and keymap are only the greeter's
// and new users' defaults, set at install time. Nothing writes them system-wide at runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import KeyboardLayout from "../src/server/helpers/os-config/KeyboardLayout.js";

const HELPERS = new URL("../src/server/helpers/os-config/", import.meta.url);

test("no settings helper changes the system locale or keymap at runtime", async () => {
  for (const name of (await readdir(HELPERS)).filter(n => n.endsWith(".js") && !n.includes("transpiled"))) {
    const source = await readFile(new URL(name, HELPERS), "utf8");
    assert.doesNotMatch(source, /localectl set-|set-x11-keymap|set-keymap|set-locale|locale1\.SetLocale|SetVConsoleKeyboard|SetX11Keyboard/u, name);
    assert.doesNotMatch(source, /writeFile[^;\n]*["'`]\/etc\//u, `${name} writes nothing under /etc`);
  }
});

test("the keyboard Settings shows is the person's own, else the system default", async () => {
  const registry = { list: async () => [{ code: "in", name: "Indian", variants: [] }] };
  const own = new KeyboardLayout({ getSettings: async name => (name === "keyboard-layout" ? { layout: "in" } : {}) }, { registry });
  assert.equal((await own.getKeyboardState()).layout, "in");
  const fallback = new KeyboardLayout({ getSettings: async () => ({}) }, { registry });
  fallback.systemKeyboard = async () => ({ layout: "de", variant: "nodeadkeys" });
  assert.equal((await fallback.getKeyboardState()).layout, "de", "unset: the system's (the greeter's) default");
  assert.equal((await fallback.getKeyboardState()).variant, "nodeadkeys");
  assert.ok((await own.getKeyboardState()).layoutsList.length > 0);
});

test("a person who never chose a language gets the one chosen at install; the login screen reads the same (TASK-897)", async (t) => {
  const { default: OSConfigurationService } = await import("../src/server/services/OSConfigurationService.js");
  const { systemLanguageFrom } = await import("../src/server/helpers/os-config/PosixLocale.js");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const os = await import("node:os"); const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "locale-conf-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const conf = path.join(dir, "locale.conf");
  await writeFile(conf, "LANG=es_ES.UTF-8\nLC_TIME=es_MX.UTF-8\n");
  const fake = { systemLocaleConf: conf, appServer: { getService: async () => { throw new Error("no bus here"); } }, log: { warn() {} } };
  const read = (settings, own) => OSConfigurationService.prototype.withSystemTimeSettings.call(fake, settings, own);
  assert.equal((await read({ language: "en" }, {})).language, "es", "the shipped default 'en' is not a choice");
  assert.equal((await read({ language: "en" }, { language: "en" })).language, "en", "a chosen language is kept");
  assert.equal((await read({ language: "ta" }, { language: "ta" })).formats, "es_MX.UTF-8");
  assert.equal(systemLanguageFrom("LANG=C.UTF-8\n"), "");
  assert.equal(systemLanguageFrom('LANG="hi_IN.UTF-8"\n'), "hi");
  assert.equal(systemLanguageFrom(""), "");
});
