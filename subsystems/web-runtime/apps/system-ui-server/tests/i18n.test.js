import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  lintFile,
  extractKeysFromContent,
  syncLanguageFiles,
  SUPPORTED_LANGUAGES,
  createBackup,
  rollbackBackup,
  fixPhysicalCssInFile
} from "../../../../../scripts/i18n-tool.js";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["document", "localStorage"], after);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_DIR = path.join(__dirname, "fixtures/i18n");

test("i18n-tool: lintFile detects untranslated strings, attributes and physical CSS", (t) => {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const sampleFile = path.join(FIXTURES_DIR, "SampleComponent.js");
  fs.writeFileSync(
    sampleFile,
    `
    export class SampleComponent {
      render() {
        return \`
          <div style="margin-left: 12px; padding-right: 8px;">
            <button title="Click to submit" aria-label="Submit Form">Save Changes</button>
            <input placeholder="Enter your name" />
            <span>\${this.t("Already Translated")}</span>
          </div>
        \`;
      }
    }
    `,
    "utf8"
  );

  const res = lintFile(sampleFile);
  assert.ok(res.issues.length >= 4, `Expected at least 4 issues, got ${res.issues.length}`);

  const tagIssue = res.issues.find(i => i.type === "UNTRANSLATED_TAG_TEXT");
  assert.ok(tagIssue, "Should flag untranslated tag text");
  assert.equal(tagIssue.text, "Save Changes");

  const attrIssue = res.issues.find(i => i.type === "UNTRANSLATED_ATTRIBUTE" && i.text === "Enter your name");
  assert.ok(attrIssue, "Should flag untranslated placeholder attribute");

  const cssIssue = res.issues.find(i => i.type === "PHYSICAL_CSS_PROPERTY" && i.snippet === "margin-left");
  assert.ok(cssIssue, "Should flag physical CSS property margin-left");

  fs.rmSync(sampleFile, { force: true });
});

test("i18n-tool: extractKeysFromContent extracts all translation keys accurately", () => {
  const code = `
    const a = this.t("Cancel");
    const b = tx.t("Save & Exit");
    const c = appClient.tx.t("Delete Profile {{name}}");
    const dynamic = this.t(\`Dynamic \${foo}\`);
  `;

  const keys = extractKeysFromContent(code);
  assert.ok(keys.has("Cancel"));
  assert.ok(keys.has("Save & Exit"));
  assert.ok(keys.has("Delete Profile {{name}}"));
  assert.ok(!keys.has("Dynamic ${foo}"), "Should not extract dynamic template expressions as static keys");
});

// A JS string's escapes are not part of the key: t("Use \"Extract Here\"") asks for Use "Extract Here".
// Read raw, three Files messages were reported missing and eight dictionary keys never matched.
test("i18n-tool: extractKeysFromContent unescapes JS string literals", () => {
  const keys = extractKeysFromContent(String.raw`this.t("Moved \"{name}\" to the Trash"); t('It\'s here'); t(ok ? "A \"b\"" : 'C');`);
  assert.ok(keys.has('Moved "{name}" to the Trash'));
  assert.ok(keys.has("It's here"));
  assert.ok(keys.has('A "b"') && keys.has("C"));
  assert.ok(![...keys].some((k) => k.includes("\\")));
});

test("i18n-tool: fixPhysicalCssInFile converts physical CSS to logical properties without breaking syntax", () => {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const sampleCssFile = path.join(FIXTURES_DIR, "CssComponent.js");
  fs.writeFileSync(
    sampleCssFile,
    `
    export const styles = \`
      .item { margin-left: 10px; margin-right: 15px; padding-left: 4px; padding-right: 6px; text-align: left; float: right; }
    \`;
    `,
    "utf8"
  );

  const res = fixPhysicalCssInFile(sampleCssFile, { dryRun: false });
  assert.equal(res.changed, true);
  assert.equal(res.changeCount, 6);

  const updated = fs.readFileSync(sampleCssFile, "utf8");
  assert.ok(updated.includes("margin-inline-start: 10px"));
  assert.ok(updated.includes("margin-inline-end: 15px"));
  assert.ok(updated.includes("padding-inline-start: 4px"));
  assert.ok(updated.includes("padding-inline-end: 6px"));
  assert.ok(updated.includes("text-align: start"));
  assert.ok(updated.includes("float: inline-end"));

  fs.rmSync(sampleCssFile, { force: true });
});

test("i18n-tool: backup and rollback mechanism restores files safely", () => {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const testFile = path.join(FIXTURES_DIR, "RollbackTest.js");
  fs.writeFileSync(testFile, 'log.info("Original");', "utf8");

  // Create backup
  const backup = createBackup([testFile]);
  assert.ok(backup.backupId);

  // Modify file
  fs.writeFileSync(testFile, 'log.info("Corrupted");', "utf8");
  assert.equal(fs.readFileSync(testFile, "utf8"), 'log.info("Corrupted");');

  // Rollback
  const rollbackRes = rollbackBackup(backup.backupId);
  assert.equal(rollbackRes.restoredCount, 1);
  assert.equal(fs.readFileSync(testFile, "utf8"), 'log.info("Original");');

  fs.rmSync(testFile, { force: true });
});

test("i18n-tool: supported languages contain en, es, ar (RTL), ta, and hi", () => {
  const codes = SUPPORTED_LANGUAGES.map(l => l.code);
  assert.deepEqual(codes, ["en", "es", "ar", "ta", "hi"]);

  const arabic = SUPPORTED_LANGUAGES.find(l => l.code === "ar");
  assert.equal(arabic.dir, "rtl", "Arabic must be configured as RTL");

  const english = SUPPORTED_LANGUAGES.find(l => l.code === "en");
  assert.equal(english.dir, "ltr", "English must be configured as LTR");

  const tamil = SUPPORTED_LANGUAGES.find(l => l.code === "ta");
  assert.equal(tamil.dir, "ltr", "Tamil must be configured as LTR");

  const hindi = SUPPORTED_LANGUAGES.find(l => l.code === "hi");
  assert.equal(hindi.dir, "ltr", "Hindi must be configured as LTR");
});

test("TranslationManager: direction switching, dictionary merging, fallback and placeholder substitution", async () => {
  const { TranslationManager } = await import("../src/client/core/TranslationManager.js");

  // Mock DOM document and localStorage
  const mockAttrs = {};
  const globalDoc = globalThis.document;
  const globalStorage = globalThis.localStorage;

  globalThis.document = {
    documentElement: {
      setAttribute: (k, v) => { mockAttrs[k] = v; },
      getAttribute: (k) => mockAttrs[k]
    },
    addEventListener: () => {}
  };

  const store = {};
  globalThis.localStorage = {
    getItem: (k) => store[k] || null,
    setItem: (k, v) => { store[k] = v; }
  };

  const firedEvents = [];
  const mockAppClient = {
    Logger: class { info() {} warn() {} error() {} },
    events: {
      fireLocal: (evt) => firedEvents.push(evt),
      local: {
        on: () => {},
        emit: (evt, payload) => firedEvents.push({ evt, payload })
      }
    },
    config: {}
  };

  const tx = new TranslationManager(mockAppClient);
  await tx.initialize();

  // Test language & direction setting
  await tx.setLanguage("ar");
  assert.equal(mockAttrs.lang, "ar");
  assert.equal(mockAttrs.dir, "rtl", "Setting Arabic must set document dir to rtl");

  await tx.setLanguage("es");
  assert.equal(mockAttrs.lang, "es");
  assert.equal(mockAttrs.dir, "ltr", "Setting Spanish must set document dir to ltr");

  await tx.setLanguage("ta");
  assert.equal(mockAttrs.lang, "ta");
  assert.equal(mockAttrs.dir, "ltr", "Setting Tamil must set document dir to ltr");

  await tx.setLanguage("hi");
  assert.equal(mockAttrs.lang, "hi");
  assert.equal(mockAttrs.dir, "ltr", "Setting Hindi must set document dir to ltr");

  // Test dictionary merging
  tx.mergeLanguageDictionary({
    "Settings": "Configuración",
    "Welcome {{user}}": "Bienvenido {{user}}"
  }, "es");

  tx.mergeLanguageDictionary({
    "Settings": "الإعدادات",
    "Welcome {{user}}": "أهلاً بك {{user}}"
  }, "ar");

  tx.mergeLanguageDictionary({
    "Settings": "அமைப்புகள்",
    "Welcome {{user}}": "வரவேற்கிறோம் {{user}}"
  }, "ta");

  tx.mergeLanguageDictionary({
    "Settings": "सेटिंग्स",
    "Welcome {{user}}": "स्वागत है {{user}}"
  }, "hi");

  // In Spanish
  await tx.setLanguage("es");
  assert.equal(tx.t("Settings"), "Configuración");
  assert.equal(tx.t("Welcome {{user}}", { user: "Alex" }), "Bienvenido Alex");

  // In Arabic (RTL)
  await tx.setLanguage("ar");
  assert.equal(tx.t("Settings"), "الإعدادات");
  assert.equal(tx.t("Welcome {{user}}", { user: "Alex" }), "أهلاً بك Alex");

  // In Tamil
  await tx.setLanguage("ta");
  assert.equal(tx.t("Settings"), "அமைப்புகள்");
  assert.equal(tx.t("Welcome {{user}}", { user: "Alex" }), "வரவேற்கிறோம் Alex");

  // In Hindi
  await tx.setLanguage("hi");
  assert.equal(tx.t("Settings"), "सेटिंग्स");
  assert.equal(tx.t("Welcome {{user}}", { user: "Alex" }), "स्वागत है Alex");

  // Fallback test
  assert.equal(tx.t("Nonexistent String"), "Nonexistent String");

  // Cleanup globals
  globalThis.document = globalDoc;
  globalThis.localStorage = globalStorage;
});
