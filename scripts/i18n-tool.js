#!/usr/bin/env node
const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");
/**
 * scripts/i18n-tool.js - AppMageOS Internationalization & Localization CLI Tool
 *
 * Provides safe, automated, and repeatable tools for:
 *   --lint         Lint client files for untranslated strings, attributes, and non-logical CSS
 *   --extract      Extract all translation keys and sync per-language JSON files
 *   --check-keys   Audit translation dictionary completeness and missing keys
 *   --fix-css      Safely convert physical directional CSS to logical properties
 *   --rollback     Restore modified files from the latest (or specified) backup
 *   --stats        Output translation coverage and RTL readiness statistics
 *   --check        Coverage gate: fails on any missing translation or new hardcoded text
 *   --update-baseline  Lower the lint baseline after fixing files (never raises it)
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const CLIENT_DIR = path.join(ROOT_DIR, "subsystems/web-runtime/apps/system-ui-server/src/client");
const SEARCH_PROVIDERS_DIR = path.join(CLIENT_DIR, "../server/search/providers");
const I18N_DIR = path.join(CLIENT_DIR, "i18n");
const BACKUPS_ROOT = path.join(ROOT_DIR, ".runtime/i18n-backups");

export const SUPPORTED_LANGUAGES = [
  { code: "en", name: "English", dir: "ltr" },
  { code: "es", name: "Español", dir: "ltr" },
  { code: "ar", name: "العربية", dir: "rtl" },
  { code: "ta", name: "தமிழ்", dir: "ltr" },
  { code: "hi", name: "हिन्दी", dir: "ltr" }
];

/**
 * Recursively retrieves all relevant client-side JS files
 */
export function getClientFiles(targetDir = CLIENT_DIR) {
  const fileList = [];
  function walk(current) {
    if (!fs.existsSync(current)) return;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", ".git", "i18n", "assets", "vendor", "smoke-tests"].includes(entry.name)) {
          walk(fullPath);
        }
      } else if (entry.isFile() && entry.name.endsWith(".js") && !entry.name.endsWith(".original.js") && !entry.name.endsWith(".test.js")) {
        fileList.push(fullPath);
      }
    }
  }
  walk(targetDir);
  if (targetDir === CLIENT_DIR) {
    // App-local components use the same translation helpers/dictionaries.
    // Do not scan node_modules, server code or tests as client source.
    const appsRoot = path.join(ROOT_DIR, "subsystems/web-runtime/apps");
    for (const entry of fs.readdirSync(appsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== "system-ui-server") walk(path.join(appsRoot, entry.name, "src/client"));
    }
    const packagesRoot = path.join(ROOT_DIR, "subsystems/web-runtime/packages");
    if (fs.existsSync(packagesRoot)) for (const entry of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(packagesRoot, entry.name, "src/client"));
    }
  }
  return fileList.sort();
}

/**
 * Creates a timestamped backup snapshot of files
 */
export function createBackup(filesToBackup) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(BACKUPS_ROOT, timestamp);
  fs.mkdirSync(backupDir, { recursive: true });

  const manifest = {
    timestamp,
    createdAt: new Date().toISOString(),
    files: []
  };

  for (const filePath of filesToBackup) {
    if (!fs.existsSync(filePath)) continue;
    const relPath = path.relative(ROOT_DIR, filePath);
    const destPath = path.join(backupDir, relPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(filePath, destPath);
    manifest.files.push(relPath);
  }

  fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { backupId: timestamp, backupDir, count: manifest.files.length };
}

/**
 * Restores files from a backup snapshot
 */
export function rollbackBackup(backupId = null) {
  if (!fs.existsSync(BACKUPS_ROOT)) {
    throw new Error("No backup directory found at .runtime/i18n-backups");
  }

  let targetBackupDir;
  if (backupId) {
    targetBackupDir = path.join(BACKUPS_ROOT, backupId);
  } else {
    // Pick the most recent backup directory
    const entries = fs.readdirSync(BACKUPS_ROOT).filter(e => fs.statSync(path.join(BACKUPS_ROOT, e)).isDirectory());
    if (entries.length === 0) {
      throw new Error("No backups available to restore.");
    }
    entries.sort();
    targetBackupDir = path.join(BACKUPS_ROOT, entries[entries.length - 1]);
  }

  const manifestPath = path.join(targetBackupDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Backup manifest missing in ${targetBackupDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  let restoredCount = 0;

  for (const relPath of manifest.files) {
    const srcPath = path.join(targetBackupDir, relPath);
    const destPath = path.join(ROOT_DIR, relPath);
    if (fs.existsSync(srcPath)) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
      restoredCount++;
    }
  }

  return { backupId: manifest.timestamp, restoredCount, files: manifest.files };
}

/**
 * Linting checks
 */
export function lintFile(filePath, { syntax = true } = {}) {
  const content = fs.readFileSync(filePath, "utf8");
  const relPath = path.relative(ROOT_DIR, filePath);
  const issues = [];
  const lines = content.split("\n");

  // 0. Node.js JavaScript syntax check (a process per file: skipped for counts)
  if (syntax) try {
    execSync(`node --check "${filePath}"`, { stdio: "pipe" });
  } catch (err) {
    const errorMsg = err.stderr ? err.stderr.toString().split("\n")[0] : err.message;
    issues.push({
      type: "SYNTAX_ERROR",
      file: relPath,
      line: 1,
      snippet: errorMsg,
      text: errorMsg,
      severity: "error"
    });
  }

  // 0b. Unmanaged socket factory call check (prevents connection storms)
  if (content.includes("window.io?.()") || content.includes("window.io()")) {
    issues.push({
      type: "UNMANAGED_SOCKET_CALL",
      file: relPath,
      line: 1,
      snippet: "Direct invocation of window.io() creates unmanaged duplicate WebSocket connections",
      text: "Use this.socket or window.appClient?.socket instead of calling window.io()",
      severity: "error"
    });
  }

  // 0c. Unsafe this.t scope check
  if (content.includes("this.t(")) {
    const extendsComp = /extends\s+(?:DesktopComponentBase|ComponentBase|PlatformManager|OsSettingsShell|OsSettingsShellOriginal|OsAppShellBase|LayoutEngine)/.test(content) ||
                        content.includes("class TranslationManager");
    const hasTMethod = /\b(?:async\s+)?t\s*\(/.test(content);
    if (!extendsComp && !hasTMethod) {
      issues.push({
        type: "UNSAFE_THIS_T_SCOPE",
        file: relPath,
        line: 1,
        snippet: "Calls this.t() in class/module lacking DesktopComponentBase inheritance or t() definition",
        text: "Add t(key, replacements) method or pass shell/appClient explicitly",
        severity: "error"
      });
    }
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    const line = lines[lineIdx];

    // Skip comments
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.includes("i18n-ignore")) {
      continue;
    }

    // 1. Untranslated text in common HTML tags within template strings
    // Matches tags like <button>Text</button>, <span>Text</span>, etc.
    const tagMatch = line.match(/<([a-z1-6]+)(?:\s+[^>]*?)?>([^<${}]+)<\/\1>/gi);
    if (tagMatch) {
      for (const m of tagMatch) {
        if (m.includes("data-i18n")) continue;
        const text = m.replace(/<[^>]+>/g, "").trim();
        // Check if string contains real words (at least 2 consecutive alphabetic characters)
        const hasAlphaWord = /[A-Za-z]{2,}/.test(text);
        const isExcluded = text.startsWith("bi bi-") || text === "&times;" || /^\d+\s*(?:px|rem|em|%|AM|PM)$/i.test(text) || text.includes("i18n-ignore");
        if (text.length > 1 && hasAlphaWord && !isExcluded) {
          issues.push({
            type: "UNTRANSLATED_TAG_TEXT",
            file: relPath,
            line: lineNum,
            snippet: m,
            text,
            severity: "warning"
          });
        }
      }
    }

    // 2. Untranslated attributes (placeholder, title, aria-label) with static string literals
    const attrMatch = line.match(/\b(placeholder|title|aria-label)=["']([^"'${}]+)["']/gi);
    if (attrMatch) {
      for (const m of attrMatch) {
        const attrName = m.split("=")[0].toLowerCase();
        if (line.includes(`data-i18n-${attrName}`) || line.includes("data-i18n")) continue;
        const val = m.replace(/^(placeholder|title|aria-label)=["']|["']$/gi, "").trim();
        const isUrlOrPath = val.startsWith("http") || val.startsWith("/") || val.startsWith("~") || val.includes(".online") || val.includes(".local") || val.includes(".db") || val.includes("@") || val.includes(":");
        if (val.length > 1 && !val.startsWith("bi bi-") && !/^[\d\s.,:;!?/\-]+$/.test(val) && !isUrlOrPath) {
          issues.push({
            type: "UNTRANSLATED_ATTRIBUTE",
            file: relPath,
            line: lineNum,
            snippet: m,
            text: val,
            severity: "warning"
          });
        }
      }
    }

    // 2b. English assigned from JavaScript (el.textContent = "Save", setAttribute("title", "…")).
    // Wrap it: el.textContent = this.t("Save") (or window.translationManager?.t(...)).
    const jsAssign = /(?:\.(?:textContent|innerText|title|placeholder|ariaLabel)\s*=\s*|setAttribute\(\s*["'](?:title|aria-label|placeholder)["']\s*,\s*)(["'`])([^"'`$\\{]*[A-Za-z]{2,}[^"'`$\\{]*)\1/g;
    for (const match of line.matchAll(jsAssign)) {
      const val = match[2];
      if (/^[A-Z_]+$/.test(val) || val.startsWith("http")) continue;
      issues.push({ type: "UNTRANSLATED_JS_TEXT", file: relPath, line: lineNum, snippet: match[0], text: val, severity: "warning" });
    }

    // 3. Physical CSS properties that affect RTL
    const cssMatch = line.match(/\b(margin-left|margin-right|padding-left|padding-right|text-align:\s*left|text-align:\s*right|float:\s*left|float:\s*right)\b/gi);
    if (cssMatch) {
      for (const m of cssMatch) {
        issues.push({
          type: "PHYSICAL_CSS_PROPERTY",
          file: relPath,
          line: lineNum,
          snippet: m,
          severity: "info"
        });
      }
    }
  }

  return { file: relPath, issues };
}

/**
 * Extracts all `this.t(...)` or `tx.t(...)` keys from file content
 */
const NAMED_ENTITIES = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: "\u00a0", rarr: "→", larr: "←", hellip: "…", middot: "·", bull: "•", times: "×", copy: "©", mdash: "—", ndash: "–", amp: "&" };
const decodeHtmlEntities = text => text
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/g, (all, name) => NAMED_ENTITIES[name] ?? all);

// A JS string literal's text as the runtime sees it: t("A \"b\"") asks for the key A "b".
// Without this, three Files messages were reported missing although the dictionaries had them.
const unescapeJs = (raw) => raw.replace(/\\(["'`\\])/gu, "$1");

/** "/usr/bin/zsh" and "image/png" are no text for people; "/bin/zsh (Z Shell)" and "Chat / Agent" are. */
const isPath = (value) => value.includes("/") && !/\s/u.test(value);

/** data-i18n="${count} Drives": a value beside fixed words. A whole key from a variable (data-i18n="${label}") is fine. */
export const composedKeys = (content) => [...content.matchAll(/\bdata-i18n(?:-[a-z-]+)?="(?:[^"$]*\p{L}[^"$]*\$\{|\$\{[^}"]*\}[^"$]*\p{L})[^"]*"/gu)].map(match => match[0]);

export function extractKeysFromContent(content) {
  const keys = new Set();
  // Any receiver (this.t, shell.t, localeService.t, this.host.t, a?.t ...) or
  // a bare t(...). Listing receivers missed about 1,000 calls in the app
  // packages, so their keys never reached the dictionaries.
  const tRegex = /(?:^|[^\w$])(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?tr?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let match;
  while ((match = tRegex.exec(content)) !== null) {
    const rawKey = match[2];
    if (rawKey && !rawKey.includes("${") && rawKey.trim().length > 0) {
      keys.add(unescapeJs(rawKey.trim()));
    }
  }
  // t(condition ? "A" : "B"): both branches are keys. The live scan found
  // a dozen of these that never reached the dictionaries.
  const ternaryRegex = /(?:^|[^\w$])(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?tr?\(\s*[^()"'`?]{1,80}\?\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*:\s*(["'])((?:\\.|(?!\3)[^\\])*)\3\s*[,)]/g;
  while ((match = ternaryRegex.exec(content)) !== null) {
    for (const rawKey of [match[2], match[4]]) {
      if (rawKey.trim()) keys.add(unescapeJs(rawKey.trim()));
    }
  }

  // Matches data-i18n="...", data-i18n-placeholder="...", data-i18n-title="...", data-i18n-aria-label="..."
  // Up to the matching quote: data-i18n="Doesn't have" is one key.
  const attrRegex = /\bdata-i18n(?:-[a-z0-9-]+)?=(["'])((?:(?!\1)[^${}])+)\1/g;
  while ((match = attrRegex.exec(content)) !== null) {
    const rawVal = match[2];
    if (rawVal && rawVal.trim().length > 0 && !rawVal.startsWith("bi bi-") && !isPath(rawVal)) {
      // The browser decodes entities: the runtime key for data-i18n="A &amp; B" is "A & B".
      keys.add(decodeHtmlEntities(rawVal.trim()));
    }
  }

  // Office's ribbons: addButton(group, "icon", "Label", "Tooltip", …), createBtn("icon", "Label", "Tooltip", …) and
  // setTabs([...]) translate what they get; about fifty of these were never in the dictionaries.
  for (const [, label, tooltip] of content.matchAll(/\b(?:addButton\(\s*\w+,\s*|createBtn\(\s*)"[^"]*",\s*"((?:\\.|[^"\\])*)"(?:,\s*"((?:\\.|[^"\\])*)")?/g)) {
    for (const text of [label, tooltip]) if (/\p{L}/u.test(text || "")) keys.add(unescapeJs(text.trim()));
  }
  for (const [, list] of content.matchAll(/\bsetTabs\(\[([^\]]*)\]\)/g)) for (const [, text] of list.matchAll(/"([^"]+)"/g)) keys.add(text);

  // Matches static label = "..." in settings panels and components
  const staticLabelRegex = /static\s+label\s*=\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/g;
  while ((match = staticLabelRegex.exec(content)) !== null) {
    const rawVal = match[2];
    if (rawVal && rawVal.trim().length > 0 && !rawVal.includes("${")) {
      keys.add(rawVal.trim());
    }
  }

  // Matches label: "..." in navigation sections and definitions
  // and desc: or help: "..." beside it, which the rows of Settings translate the same way
  const labelPropRegex = /\b(?:label|desc|help)\s*:\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/g;
  while ((match = labelPropRegex.exec(content)) !== null) {
    const rawVal = match[2];
    // Lowercase single tokens ("crop", "reset-adjustments") are ids, not text.
    if (rawVal && rawVal.trim().length > 0 && !rawVal.includes("${") && !isPath(rawVal.trim()) && !rawVal.startsWith("http") && !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(rawVal.trim())) {
      keys.add(unescapeJs(rawVal.trim()));
    }
  }

  // Matches shortcut labels / maps: key: "Label Title"
  const labelMapRegex = /(?:\w*LABELS|DEFAULT_CATEGORIES|SUBSYSTEM_META)\s*=\s*\{([^}]+)\}/g;
  while ((match = labelMapRegex.exec(content)) !== null) {
    const block = match[1];
    for (const [, , raw] of block.matchAll(/:\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      const val = unescapeJs(raw.trim());
      if (val && !val.startsWith("bi bi-") && !val.startsWith("<") && !val.startsWith("KEY_") && !isPath(val) && !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(val)) {
        keys.add(val);
      }
    }
  }

  return keys;
}

/**
 * Extracts keys from all client files
 */
export function extractAllKeys(files) {
  const allKeys = new Set();
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    const fileKeys = extractKeysFromContent(content);
    for (const k of fileKeys) {
      allKeys.add(k);
    }
  }

  // The names of the search sources, written on the server and translated by Settings > Launcher & Search and the launcher.
  for (const file of fs.readdirSync(SEARCH_PROVIDERS_DIR).filter(name => name.endsWith(".js"))) {
    for (const [, , label] of fs.readFileSync(path.join(SEARCH_PROVIDERS_DIR, file), "utf8").matchAll(/static\s+label\s*=\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      allKeys.add(unescapeJs(label.trim()));
    }
  }

  // Ingest all .desktop application names, comments, and generic names
  const desktopDir = path.join(ROOT_DIR, "mkosi.extra/usr/share/applications");
  if (fs.existsSync(desktopDir)) {
    const desktopFiles = fs.readdirSync(desktopDir).filter(f => f.endsWith(".desktop"));
    for (const df of desktopFiles) {
      const dContent = fs.readFileSync(path.join(desktopDir, df), "utf8");
      const lines = dContent.split("\n");
      for (const line of lines) {
        const match = line.match(/^(?:Name|Comment|GenericName)=(.+)$/);
        if (match) {
          const val = match[1].trim();
          if (val && !val.startsWith("%") && !val.includes("/")) {
            allKeys.add(val);
          }
        }
      }
    }
  }

  return Array.from(allKeys).sort();
}

/**
 * Reads an existing language dictionary or creates an empty one
 */
export function loadLanguageDictionary(langCode) {
  const langPath = path.join(I18N_DIR, `${langCode}.json`);
  if (fs.existsSync(langPath)) {
    try {
      return JSON.parse(fs.readFileSync(langPath, "utf8"));
    } catch (e) {
      printError(`[i18n-tool] Failed to parse ${langPath}, initializing fresh.`);
      return {};
    }
  }
  return {};
}

/**
 * Saves a language dictionary as formatted JSON
 */
export function saveLanguageDictionary(langCode, dict) {
  fs.mkdirSync(I18N_DIR, { recursive: true });
  const langPath = path.join(I18N_DIR, `${langCode}.json`);
  // Sort dictionary keys alphabetically for clean diffs
  const sorted = {};
  for (const k of Object.keys(dict).sort()) {
    sorted[k] = dict[k];
  }
  fs.writeFileSync(langPath, JSON.stringify(sorted, null, 2) + "\n", "utf8");
  return langPath;
}

/**
 * Synchronizes extracted keys across all supported language files
 */
export function syncLanguageFiles(extractedKeys, seedTranslations = {}) {
  const results = {};
  for (const lang of SUPPORTED_LANGUAGES) {
    const currentDict = loadLanguageDictionary(lang.code);
    const newDict = { ...currentDict };

    for (const key of extractedKeys) {
      if (lang.code === "en") {
        if (!newDict[key]) newDict[key] = key;
      } else {
        if (!newDict[key]) {
          newDict[key] = seedTranslations[lang.code]?.[key] || "";
        }
      }
    }

    const savedPath = saveLanguageDictionary(lang.code, newDict);
    const totalKeys = Object.keys(newDict).length;
    const translatedKeys = Object.values(newDict).filter(v => typeof v === "string" && v.trim().length > 0).length;
    results[lang.code] = {
      path: savedPath,
      totalKeys,
      translatedKeys,
      percent: totalKeys > 0 ? Math.round((translatedKeys / totalKeys) * 100) : 100
    };
  }
  return results;
}

/**
 * Fix physical CSS properties to CSS logical properties in given files
 */
export function fixPhysicalCssInFile(filePath, { dryRun = false } = {}) {
  const content = fs.readFileSync(filePath, "utf8");
  let modified = content;

  // Replacements
  const replacements = [
    [/\bmargin-left\b/g, "margin-inline-start"],
    [/\bmargin-right\b/g, "margin-inline-end"],
    [/\bpadding-left\b/g, "padding-inline-start"],
    [/\bpadding-right\b/g, "padding-inline-end"],
    [/\btext-align:\s*left\b/g, "text-align: start"],
    [/\btext-align:\s*right\b/g, "text-align: end"],
    [/\bfloat:\s*left\b/g, "float: inline-start"],
    [/\bfloat:\s*right\b/g, "float: inline-end"]
  ];

  let changeCount = 0;
  for (const [pattern, replacement] of replacements) {
    const matches = (modified.match(pattern) || []).length;
    if (matches > 0) {
      changeCount += matches;
      modified = modified.replace(pattern, replacement);
    }
  }

  if (changeCount > 0 && !dryRun) {
    fs.writeFileSync(filePath, modified, "utf8");
    // Verify syntax with node --check
    try {
      execSync(`node --check "${filePath}"`, { stdio: "pipe" });
    } catch (err) {
      // Revert if syntax failed
      fs.writeFileSync(filePath, content, "utf8");
      throw new Error(`Syntax check failed after CSS fix in ${filePath}: ${err.message}`);
    }
  }

  return { filePath, changeCount, changed: changeCount > 0 };
}

// ---------------------------------------------------------------------------
// CLI Execution
// ---------------------------------------------------------------------------
// --- Coverage gate ------------------------------------------------------------
// One check that keeps translations at 100%. It fails when:
//   - the five dictionaries do not have exactly the same keys,
//   - a key used in client code is missing or empty in any dictionary,
//   - a translation drops or renames a {placeholder},
//   - a non-English value is just the English text (unless allowlisted as
//     language-neutral in i18n/same-as-english.json),
//   - a translation is half English: English words are left inside it (names,
//     commands and units are listed in i18n/words-kept-in-english.json),
//   - one thing has two words: a term translated against i18n/glossary.json, or
//     the same label ("Attach Files", "Attach files…") translated in two ways,
//   - a translation holds letters of another script,
//   - a file has more hardcoded-text/physical-CSS lint findings than its
//     committed baseline (scripts/i18n-lint-baseline.json). The baseline only
//     goes down: fix a file, then run --update-baseline.
export const LINT_BASELINE_PATH = path.join(ROOT_DIR, "scripts/i18n-lint-baseline.json");
const SAME_AS_ENGLISH_PATH = path.join(I18N_DIR, "same-as-english.json");
const KEPT_WORDS_PATH = path.join(I18N_DIR, "words-kept-in-english.json");
const GLOSSARY_PATH = path.join(I18N_DIR, "glossary.json");
// The letters each language may use next to Latin ones; a letter of another script is a typing or machine error.
const SCRIPTS = { es: "", ar: "\\p{Script=Arabic}", ta: "\\p{Script=Tamil}", hi: "\\p{Script=Devanagari}" };
// English words that never stand in a Spanish text, whatever its own English text says.
const ENGLISH_ONLY = new Set("the and or of for your you with from this that these are is was be been will can cannot not when where which their its into by at it if then than has have".split(" "));
// Not words to translate: markup, placeholders, addresses, paths, file names, options and identifiers.
const NOT_WORDS = /<[^>]*>|&\w+;|\{+\s*\w+\s*\}+|https?:\/\/\S+|[\w.-]+@[\w.-]+|(?:^|(?<=[\s(]))[~/.*][\w./*-]+|--?[a-z][\w-]*|\w+(?:[./_][\w.*-]+)+|\w*\d\w*/gu;

/**
 * The English words left inside a translation, such as "Crear the account". `kept` lists what stays
 * English on purpose: single words, and phrases whose words would otherwise be translated ("Client ID").
 * Arabic, Tamil and Hindi have their own letters, so every other Latin word counts there. Spanish shares
 * them, so there a word counts when its own English text has it too, or when it is only ever English.
 */
/** "{count, plural, one {# word} other {# words}}" -> " # word  # words ": the form names are no words of the text. */
const withoutPluralSyntax = text => text.replace(/\{\w+,\s*plural,((?:[^{}]|\{[^{}]*\})*)\}/gu, (_all, forms) => forms.replace(/(?:=\d+|\w+)\s*\{([^{}]*)\}/gu, " $1 "));

export function englishWordsLeft(text, english, code, kept = { words: new Set(), phrases: [] }) {
  let rest = withoutPluralSyntax(String(text));
  for (const phrase of kept.phrases) rest = rest.split(phrase).join(" ");
  const words = t => t.replace(NOT_WORDS, " ").match(/(?<![\p{L}\p{M}])[A-Za-z]{2,}(?:'[a-z]+)?(?![\p{Script=Latin}])/gu) || [];
  const source = new Set(words(String(english)).map(w => w.toLowerCase()));
  return [...new Set(words(rest))].filter(w => !kept.words.has(w) && !kept.words.has(w.toLowerCase()) && !/^[A-Z]{2,}s?$/u.test(w)
    && (code !== "es" || source.has(w.toLowerCase()) || ENGLISH_ONLY.has(w.toLowerCase())));
}

function loadKeptWords(code) {
  const lists = JSON.parse(fs.readFileSync(KEPT_WORDS_PATH, "utf8"));
  const of = kind => [...(lists[kind]["*"] || []), ...(lists[kind][code] || [])];
  const words = of("words");
  const phrases = of("phrases").sort((a, b) => b.length - a.length);
  return key => ({ words: new Set([...words, ...(lists.texts[key] || [])]), phrases });
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LABEL_TAIL = /(?:\.\.\.|[…:\s])+$/u;
const labelBase = text => String(text).trim().replace(LABEL_TAIL, "");

/** Letters in `text` that belong to neither Latin nor the language's own script, such as a Bengali letter in Hindi. */
export function foreignLetters(text, code) {
  return String(text).match(new RegExp(`(?![\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Common}\\p{Script=Inherited}${SCRIPTS[code]}])[\\p{L}\\p{M}]`, "gu")) || [];
}

/**
 * Where the translations use two words for one thing (i18n/glossary.json, one word per term), and English
 * labels that differ only in capitals or closing dots ("Attach Files", "Attach files…") but are translated
 * differently. `dicts` maps a language code to its dictionary, "en" included.
 */
export function glossaryProblems(dicts, glossary) {
  const problems = [];
  const keys = Object.keys(dicts.en);
  const codes = Object.keys(dicts).filter(code => code !== "en");
  for (const term of glossary.terms) {
    const english = new RegExp(`(?<![\\w])(?:${term.en.map(escapeRegExp).join("|")})s?(?![\\w])`, "iu");
    const texts = keys.filter(key => english.test(key) && !term.except?.[key]);
    for (const code of codes.filter(c => term[c])) {
      const { use, not } = term[code];
      const wrong = new RegExp(not.map(w => `(?<![\\p{L}\\p{M}{])${escapeRegExp(w)}${/^[\p{Script=Latin}\s-]+$/u.test(w) ? "(?![\\p{L}}])" : ""}`).join("|"), "u");
      for (const key of texts) {
        const found = String(dicts[code][key] ?? "").match(wrong);
        if (found) problems.push(`${code}.json says ${JSON.stringify(found[0])} for "${term.en[0]}" in ${JSON.stringify(key)}: the word is ${JSON.stringify(use)} (i18n/glossary.json)`);
      }
    }
  }
  const labels = new Map();
  for (const key of keys) {
    const base = labelBase(key);
    if (!base) continue;
    const id = base[0] + base.slice(1).toLowerCase();
    labels.set(id, [...(labels.get(id) || []), key]);
  }
  for (const same of labels.values()) {
    if (same.length < 2 || same.some(key => glossary.sameLabel[labelBase(key)])) continue;
    for (const code of codes) {
      const values = new Set(same.map(key => labelBase(dicts[code][key] ?? "").toLowerCase()));
      if (values.size > 1) problems.push(`${code}.json translates one label in ${values.size} ways: ${same.map(key => `${JSON.stringify(key)} = ${JSON.stringify(dicts[code][key])}`).join(", ")} (use one, or give the reason in i18n/glossary.json, sameLabel)`);
    }
  }
  return problems;
}

const placeholders = text => (String(text).match(/\{\{?\s*\w+\s*\}?\}/g) || []).map(p => p.replace(/[{}\s]/g, "")).sort().join(",");

export function lintCounts(files) {
  const counts = {};
  for (const file of files) {
    const { file: rel, issues } = lintFile(file, { syntax: false });
    const n = issues.filter(i => i.severity !== "error").length;
    if (n) counts[rel] = n;
  }
  return counts;
}

export function checkCoverage(files = getClientFiles(), { lint = true } = {}) {
  const problems = [];
  const dicts = Object.fromEntries(SUPPORTED_LANGUAGES.map(l => [l.code, loadLanguageDictionary(l.code)]));
  const en = dicts.en;
  const enKeys = Object.keys(en);
  for (const { code } of SUPPORTED_LANGUAGES) {
    if (code === "en") continue;
    const d = dicts[code];
    for (const k of enKeys) if (!(k in d)) problems.push(`${code}.json lacks key ${JSON.stringify(k)}`);
    for (const k of Object.keys(d)) if (!(k in en)) problems.push(`${code}.json has key not in en.json ${JSON.stringify(k)}`);
  }
  for (const k of extractAllKeys(files)) {
    for (const { code } of SUPPORTED_LANGUAGES) {
      if (!dicts[code][k] || !String(dicts[code][k]).trim()) problems.push(`${code}.json has no translation for ${JSON.stringify(k)} (used in client code)`);
    }
  }
  for (const file of files) {
    for (const key of composedKeys(fs.readFileSync(file, "utf8"))) problems.push(`${path.relative(ROOT_DIR, file)}: ${key} puts a key together from a value and words, so no dictionary can have it (use t("... {name}", { name }) and data-i18n-skip)`);
  }
  const neutral = fs.existsSync(SAME_AS_ENGLISH_PATH) ? JSON.parse(fs.readFileSync(SAME_AS_ENGLISH_PATH, "utf8")) : {};
  for (const { code } of SUPPORTED_LANGUAGES) {
    if (code === "en") continue;
    const allowed = new Set([...(neutral["*"] || []), ...(neutral[code] || [])]);
    const keptIn = loadKeptWords(code);
    for (const k of enKeys) {
      const v = dicts[code][k];
      if (typeof v !== "string" || !v) continue;
      if (placeholders(v) !== placeholders(en[k])) problems.push(`${code}.json placeholders differ for ${JSON.stringify(k)}`);
      if (v === en[k] && /[A-Za-z]{3,}/.test(v) && !allowed.has(k)) problems.push(`${code}.json value is the English text for ${JSON.stringify(k)} (translate it, or add it to i18n/same-as-english.json if it is language-neutral)`);
      const foreign = foreignLetters(v, code);
      if (foreign.length) problems.push(`${code}.json has letters of another script (${[...new Set(foreign)].join(" ")}) in ${JSON.stringify(v)}`);
      if (v !== en[k]) {
        const left = englishWordsLeft(v, en[k], code, keptIn(k));
        if (left.length) problems.push(`${code}.json leaves English words (${left.join(", ")}) in ${JSON.stringify(v)} for ${JSON.stringify(k)} (translate them; a name, command or unit goes into i18n/words-kept-in-english.json)`);
      }
    }
  }
  problems.push(...glossaryProblems(dicts, JSON.parse(fs.readFileSync(GLOSSARY_PATH, "utf8"))));
  if (lint) {
    const baseline = fs.existsSync(LINT_BASELINE_PATH) ? JSON.parse(fs.readFileSync(LINT_BASELINE_PATH, "utf8")) : {};
    for (const [file, n] of Object.entries(lintCounts(files))) {
      if (n > (baseline[file] || 0)) problems.push(`${file}: ${n} hardcoded-text/physical-CSS findings, baseline ${baseline[file] || 0} (run --lint on it; translate the new text)`);
    }
  }
  return problems;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] || "--stats";

  const files = getClientFiles();

  if (command === "--check-syntax") {
    print(`[i18n-tool] Validating JavaScript syntax and scope safety across ${files.length} client files...\n`);
    let errors = 0;
    for (const file of files) {
      const res = lintFile(file);
      const errIssues = res.issues.filter(i => i.severity === "error");
      if (errIssues.length > 0) {
        errors += errIssues.length;
        printError(`❌ ${res.file}:`);
        for (const iss of errIssues) {
          printError(`   [${iss.type}] ${iss.snippet || iss.text}`);
        }
      }
    }
    print(`\n------------------------------------------------------------`);
    if (errors > 0) {
      printError(`Syntax/safety check failed: ${errors} errors found.`);
      process.exit(1);
    }
    print(`Syntax/safety check passed: 0 errors across ${files.length} files.`);
    process.exit(0);
  }

  if (command === "--lint") {
    print(`[i18n-tool] Linting ${files.length} client files for syntax, untranslated content, and physical CSS...\n`);
    let totalIssues = 0;
    let totalErrors = 0;
    const results = [];

    for (const file of files) {
      const res = lintFile(file);
      if (res.issues.length > 0) {
        results.push(res);
        totalIssues += res.issues.length;
        totalErrors += res.issues.filter(i => i.severity === "error").length;
      }
    }

    results.sort((a, b) => b.issues.length - a.issues.length);

    for (const r of results.slice(0, 30)) {
      print(`\n📄 ${r.file} (${r.issues.length} issues):`);
      for (const iss of r.issues.slice(0, 5)) {
        print(`  L${iss.line} [${iss.type}] (${iss.severity}) ${iss.snippet || iss.text}`);
      }
      if (r.issues.length > 5) {
        print(`  ... and ${r.issues.length - 5} more issues`);
      }
    }

    print(`\n------------------------------------------------------------`);
    print(`Summary: ${totalIssues} issues (${totalErrors} critical errors) found across ${results.length} files.`);
    if (totalIssues > 0) {
      process.exit(1);
    }
    process.exit(0);
  }

  if (command === "--check") {
    const problems = checkCoverage(files);
    for (const p of problems.slice(0, 60)) print(`  ${p}`);
    if (problems.length > 60) print(`  ... and ${problems.length - 60} more`);
    print(problems.length ? `\n[i18n-tool] FAIL: ${problems.length} translation problems.` : "[i18n-tool] OK: every key is translated in every language, and no file added hardcoded text.");
    process.exit(problems.length ? 1 : 0);
  }

  if (command === "--update-baseline") {
    const counts = lintCounts(files);
    const old = fs.existsSync(LINT_BASELINE_PATH) ? JSON.parse(fs.readFileSync(LINT_BASELINE_PATH, "utf8")) : {};
    const raised = Object.entries(counts).filter(([f, n]) => n > (old[f] || 0));
    if (raised.length && !args.includes("--allow-increase")) {
      for (const [f, n] of raised) printError(`  ${f}: ${old[f] || 0} -> ${n}`);
      printError("[i18n-tool] Refusing to raise the baseline. Translate the new text instead.");
      process.exit(1);
    }
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(LINT_BASELINE_PATH, JSON.stringify(sorted, null, 2) + "\n");
    print(`[i18n-tool] Baseline: ${Object.values(counts).reduce((a, b) => a + b, 0)} findings in ${Object.keys(counts).length} files.`);
    process.exit(0);
  }

  if (command === "--extract") {
    print(`[i18n-tool] Extracting keys from ${files.length} client files...`);
    const keys = extractAllKeys(files);
    print(`[i18n-tool] Found ${keys.length} unique translation keys.`);
    const syncRes = syncLanguageFiles(keys);
    print("\nLanguage file status:");
    console.table(syncRes);
    process.exit(0);
  }

  if (command === "--fix-css") {
    const isDryRun = args.includes("--dry-run");
    print(`[i18n-tool] Converting physical CSS properties to logical properties across ${files.length} files ${isDryRun ? "(DRY RUN)" : ""}...`);

    const filesToChange = [];
    for (const file of files) {
      const res = fixPhysicalCssInFile(file, { dryRun: true });
      if (res.changed) {
        filesToChange.push(file);
      }
    }

    if (filesToChange.length === 0) {
      print("[i18n-tool] No physical CSS properties found. Codebase is clean!");
      process.exit(0);
    }

    print(`[i18n-tool] Found ${filesToChange.length} files requiring CSS logical fixes.`);

    if (!isDryRun) {
      const backup = createBackup(filesToChange);
      print(`[i18n-tool] Created backup ${backup.backupId} (${backup.count} files).`);

      let totalReplacements = 0;
      for (const file of filesToChange) {
        const res = fixPhysicalCssInFile(file, { dryRun: false });
        totalReplacements += res.changeCount;
      }
      print(`[i18n-tool] Successfully converted ${totalReplacements} physical CSS properties across ${filesToChange.length} files.`);
    } else {
      print(`[i18n-tool] Dry run complete. Run without --dry-run to apply changes safely.`);
    }
    process.exit(0);
  }

  if (command === "--rollback") {
    const backupId = args[1] || null;
    print(`[i18n-tool] Rolling back files from backup ${backupId || "(latest)"}...`);
    try {
      const res = rollbackBackup(backupId);
      print(`[i18n-tool] Successfully restored ${res.restoredCount} files from backup ${res.backupId}.`);
    } catch (err) {
      printError(`[i18n-tool] Rollback failed:`, err.message);
      process.exit(1);
    }
    process.exit(0);
  }

  if (command === "--check-keys" || command === "--stats") {
    const keys = extractAllKeys(files);
    print(`[i18n-tool] Codebase contains ${files.length} client JS files and ${keys.length} extracted this.t() keys.\n`);

    const langStats = [];
    for (const lang of SUPPORTED_LANGUAGES) {
      const dict = loadLanguageDictionary(lang.code);
      const total = Object.keys(dict).length;
      const translated = Object.values(dict).filter(v => typeof v === "string" && v.trim().length > 0).length;
      const missing = keys.filter(k => !dict[k] || dict[k].trim().length === 0).length;
      langStats.push({
        code: lang.code,
        name: lang.name,
        direction: lang.dir,
        totalKeys: total,
        translated,
        missing,
        coverage: total > 0 ? `${Math.round((translated / total) * 100)}%` : "0%"
      });
    }

    console.table(langStats);
    process.exit(0);
  }

  print(`Usage: node scripts/i18n-tool.js [command]
Commands:
  --stats        Display translation coverage and RTL readiness statistics (default)
  --lint         Scan client JS files for untranslated strings and physical CSS
  --extract      Extract all this.t() keys and update per-language JSON dictionaries
  --check-keys   Audit translation files for missing/untranslated keys
  --check        The coverage gate (dictionary parity, missing keys, placeholders, lint ratchet)
  --update-baseline  Lower scripts/i18n-lint-baseline.json after fixing files
  --fix-css      Safely convert physical directional CSS to logical properties (--dry-run supported)
  --rollback     Restore modified files from backup
`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    printError("[i18n-tool] Error:", err);
    process.exit(1);
  });
}
