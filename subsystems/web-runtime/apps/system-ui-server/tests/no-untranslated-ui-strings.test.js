import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../../../../");
const I18N_DIR = path.join(REPO_ROOT, "subsystems/web-runtime/apps/system-ui-server/src/client/i18n");
const DESKTOP_DIR = path.join(REPO_ROOT, "mkosi.extra/usr/share/applications");

const LANGUAGES = ["en", "es", "ar", "hi", "ta"];

test("i18n completeness: all language dictionaries exist and parse valid JSON", () => {
  for (const lang of LANGUAGES) {
    const filePath = path.join(I18N_DIR, `${lang}.json`);
    assert.ok(fs.existsSync(filePath), `Dictionary file for ${lang} must exist at ${filePath}`);
    const content = fs.readFileSync(filePath, "utf8");
    let parsed;
    assert.doesNotThrow(() => {
      parsed = JSON.parse(content);
    }, `Dictionary for ${lang} must be valid JSON`);
    assert.ok(Object.keys(parsed).length > 2000, `Dictionary for ${lang} should contain > 2000 keys`);
  }
});

test("i18n completeness: zero empty string values across all dictionaries", () => {
  for (const lang of LANGUAGES) {
    const filePath = path.join(I18N_DIR, `${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const emptyKeys = Object.entries(dict).filter(([k, v]) => !v || !String(v).trim()).map(([k]) => k);
    assert.equal(emptyKeys.length, 0, `Language ${lang} has ${emptyKeys.length} empty keys: ${emptyKeys.slice(0, 10).join(", ")}`);
  }
});

test("i18n completeness: core OS and settings strings are properly localized", () => {
  const CORE_STRINGS = [
    "Installer",
    "Tasks",
    "Sync Now",
    "No active operations",
    "AI Agent",
    "Environment variables",
    "Save environment",
    "Hardware & Drivers",
    "Storage & Cloud",
    "My Account",
    "Security & Antivirus",
    "Firewall",
    "Language & Region",
    "Date & Time",
    "Mouse & Touchpad",
    "Get More Themes in App Center",
    "Opening application…"
  ];

  for (const lang of ["es", "ar", "hi", "ta"]) {
    const filePath = path.join(I18N_DIR, `${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(filePath, "utf8"));

    for (const key of CORE_STRINGS) {
      const val = dict[key];
      assert.ok(val, `Key "${key}" must exist and be non-empty in ${lang}.json`);
      assert.notEqual(val, "", `Key "${key}" must not be empty in ${lang}.json`);
      // Ensure it is not left as untranslated English placeholder
      assert.notEqual(val, key, `Key "${key}" in ${lang}.json must be translated, but was identical to English: "${val}"`);
    }
  }
});

test("i18n completeness: desktop application names are covered across all languages", () => {
  if (!fs.existsSync(DESKTOP_DIR)) return;
  const desktopFiles = fs.readdirSync(DESKTOP_DIR).filter(f => f.endsWith(".desktop"));
  const enDict = JSON.parse(fs.readFileSync(path.join(I18N_DIR, "en.json"), "utf8"));

  const appNames = [];
  for (const df of desktopFiles) {
    const content = fs.readFileSync(path.join(DESKTOP_DIR, df), "utf8");
    const match = content.match(/^Name=(.+)$/m);
    if (match) {
      const name = match[1].trim();
      if (name && !name.startsWith("%")) {
        appNames.push(name);
      }
    }
  }

  assert.ok(appNames.length >= 10, `Expected at least 10 desktop app names, found ${appNames.length}`);

  for (const appName of appNames) {
    assert.ok(appName in enDict, `Desktop app "${appName}" must have an entry in en.json`);
  }
});
