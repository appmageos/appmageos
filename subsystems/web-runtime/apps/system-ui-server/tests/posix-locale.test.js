// LANG must be a real C locale. With the UI code "en" as LANG, setlocale() failed and
// speech-dispatcher refused to start, so the Orca screen reader stayed silent (found live 2026-12-06).
import test from "node:test";
import assert from "node:assert/strict";
import { posixLocaleFor, languageCodeOf, FALLBACK_LOCALE } from "../src/server/helpers/os-config/PosixLocale.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";

const AVAILABLE = ["C", "C.utf8", "POSIX", "en_US.utf8", "ta_IN.utf8"];

test("a short language code becomes a locale this machine has", () => {
  assert.equal(posixLocaleFor("en", AVAILABLE), "en_US.UTF-8");
  assert.equal(posixLocaleFor("ta", AVAILABLE), "ta_IN.UTF-8");
  assert.equal(posixLocaleFor("es", AVAILABLE), FALLBACK_LOCALE, "Spanish is not generated here");
  assert.equal(posixLocaleFor("klingon", AVAILABLE), FALLBACK_LOCALE);
  assert.equal(posixLocaleFor("en", null), FALLBACK_LOCALE, "unknown machine: only the fallback is trusted");
});

test("a full locale is kept when the machine has it", () => {
  assert.equal(posixLocaleFor("ta_IN.UTF-8", AVAILABLE), "ta_IN.UTF-8");
  assert.equal(posixLocaleFor("en_US.UTF-8", null), "en_US.UTF-8");
  assert.equal(posixLocaleFor("hi_IN.UTF-8", AVAILABLE), FALLBACK_LOCALE);
});

test("LANGUAGE keeps the person's language, so translations still follow it", () => {
  assert.equal(languageCodeOf("es"), "es");
  assert.equal(languageCodeOf("en_US.UTF-8"), "en_US");
});

test("the session environment never gets a bare code as LANG", () => {
  const env = OSConfigurationService.prototype.getNativeEnvironmentForUser.call({
    getSettingsForUserCached: (name) => (name === "locale" ? { language: "en" } : {}),
    _availableLocales: () => AVAILABLE,
  }, { username: "me" });
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.LC_MESSAGES, "en_US.UTF-8");
  assert.equal(env.LANGUAGE, "en");
});

test("a session left with LANG=en is repaired once at startup; a right one is left alone", async () => {
  const { mkdtemp, mkdir, writeFile, readFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { default: NativePreferences } = await import("../src/server/helpers/os-config/NativePreferences.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "locale-"));
  await mkdir(path.join(home, ".config", "environment.d"), { recursive: true });
  const file = path.join(home, ".config", "environment.d", "10-locale.conf");
  await writeFile(file, "LANG=en\nLANGUAGE=en\nLC_MESSAGES=en\n");
  const commands = [];
  const service = {
    identity: { requireCurrentUser: () => ({ username: "me", home }) },
    _availableLocales: () => AVAILABLE,
    getSettingsForUserCached: (name) => (name === "locale" ? { language: "en" } : {}),
    chownToUser() {},
    log: { warn() {}, error() {} },
    appServer: { getService: async () => ({ runUserCommand: async (cmd) => { commands.push(cmd); return { success: true }; } }) },
  };
  service.getNativeEnvironmentForUser = (user) => OSConfigurationService.prototype.getNativeEnvironmentForUser.call(service, user);
  const prefs = new NativePreferences(service);
  assert.equal(await prefs.repairLocale(), true);
  assert.equal(await readFile(file, "utf8"), "LANG=en_US.UTF-8\nLANGUAGE=en\nLC_MESSAGES=en_US.UTF-8\n");
  assert.deepEqual(commands[0].slice(0, 4), ["systemctl", "--user", "set-environment", "LANG=en_US.UTF-8"]);
  const ran = commands.length;
  assert.equal(await prefs.repairLocale(), false, "already right: nothing is rewritten");
  assert.equal(commands.length, ran);
});
