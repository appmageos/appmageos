// The account is called "AppMage Account" everywhere, like Google Account or
// Apple Account: one sign-in for the OS, the portal, the store and every AppMage service. The
// old names ("Pro Account", "AppMageOS account", "OSPortal account", lowercase "AppMage
// account") may stay only as search aliases and Assistant intents, never as text a person reads:
// dictionary entries, Settings and Quick Settings labels, App Center text, RPC descriptions and
// the headings of the user, developer, architecture and app docs. The Pro *plan* keeps its name.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRuntime = path.resolve(here, "../../..");
const repo = path.resolve(webRuntime, "../..");
const i18nDir = path.resolve(here, "../src/client/i18n");

const OLD_NAME = /\bPro account\b|\bAppMageOS account\b|\bOSPortal account\b/i;
const CASE_SENSITIVE_OLD = /\bAppMage account\b/; // the right name, the wrong case
// A line may name the old words only as an alias: search keywords or Assistant intents.
const ALIAS_LINE = /\b(keywords|intents)\b\s*[:=]/;
// ...or a keyword table's lowercase alias entries (Settings search).
const isAliasOnly = (line) => !line.replace(/["'](pro account|appmage account)["']/g, "").match(OLD_NAME) && !CASE_SENSITIVE_OLD.test(line);

function walk(dir, keep, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, keep, out);
    else if (keep(full)) out.push(full);
  }
  return out;
}

function isComment(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("<!--") || t.startsWith("#");
}

function offendingLines(file, pattern) {
  return fs.readFileSync(file, "utf8").split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => (pattern.test(line) || CASE_SENSITIVE_OLD.test(line)) && !ALIAS_LINE.test(line) && !isAliasOnly(line) && !isComment(line))
    .map(({ line, n }) => `${path.relative(repo, file)}:${n}: ${line.trim().slice(0, 160)}`);
}

test("no dictionary entry calls the account by an old name", () => {
  const en = JSON.parse(fs.readFileSync(path.join(i18nDir, "en.json"), "utf8"));
  const bad = Object.entries(en).filter(([k, v]) => OLD_NAME.test(k) || OLD_NAME.test(v) || CASE_SENSITIVE_OLD.test(k));
  assert.deepEqual(bad.map(([k]) => k), []);
  assert.equal(en["AppMage Account"], "AppMage Account");
  // The translations translate "Account" and keep the brand; none keeps the old "Pro" name.
  const oldTranslations = { es: /cuenta Pro\b/i, ar: /حساب Pro|الاحترافي/, ta: /புரோ கணக்கு|Pro கணக்கு/, hi: /प्रो खात|प्रो अकाउंट/ };
  for (const [lang, pattern] of Object.entries(oldTranslations)) {
    const dict = JSON.parse(fs.readFileSync(path.join(i18nDir, `${lang}.json`), "utf8"));
    assert.ok(dict["AppMage Account"]?.includes("AppMage"), `${lang} has AppMage Account`);
    assert.notEqual(dict["AppMage Account"], "AppMage Account", `${lang} translates "Account"`);
    const stale = Object.entries(dict).filter(([k, v]) => OLD_NAME.test(k) || pattern.test(v)).map(([k]) => k);
    assert.deepEqual(stale, [], `${lang} still uses an old name`);
  }
});

test("Settings, Quick Settings and App Center show the new name; the old one stays a search alias", () => {
  const files = [
    ...walk(path.join(webRuntime, "apps/settings/src"), (f) => f.endsWith(".js")),
    ...walk(path.join(webRuntime, "apps/app-center/src"), (f) => f.endsWith(".js")),
    path.join(webRuntime, "apps/desktop-shell/src/client/components/overlays/OsQuickSettings.js")
  ];
  assert.deepEqual(files.flatMap((f) => offendingLines(f, OLD_NAME)), []);
  const search = fs.readFileSync(path.join(here, "../src/server/search/providers/SettingsSearchProvider.js"), "utf8");
  assert.match(search, /"appmage-account": \[[^\]]*"pro account"/);
  assert.match(search, /"appmage-account": "AppMage Account"/);
});

test("server messages and RPC/command descriptions use the new name; old phrasings stay intents", () => {
  const files = walk(path.join(here, "../src/server"), (f) => f.endsWith(".js") && !f.endsWith(".transpiled.mjs"));
  assert.deepEqual(files.flatMap((f) => offendingLines(f, OLD_NAME)), []);
  const rpc = fs.readFileSync(path.join(here, "../src/server/rpc/AppMageAccountRpc.js"), "utf8");
  assert.match(rpc, /intents: \[[^\]]*"my pro account"/);
});

test("doc titles and headings name the AppMage Account", () => {
  const docs = [
    ...walk(path.join(repo, "project/docs"), (f) => f.endsWith(".md")),
    ...walk(path.join(webRuntime, "apps"), (f) => f.endsWith(".md") && f.includes(`${path.sep}docs${path.sep}`))
  ];
  const bad = docs.flatMap((file) => fs.readFileSync(file, "utf8").split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => (/^#{1,6}\s/.test(line) || /^title:/.test(line) || /^description:/.test(line)) && (OLD_NAME.test(line) || CASE_SENSITIVE_OLD.test(line)))
    .map(({ line, n }) => `${path.relative(repo, file)}:${n}: ${line.trim()}`));
  assert.deepEqual(bad, []);
});

// "OSPortal" was the server's code name, shown to people in Quick Settings, Settings, App Center
// and the installer: what a person reads is the AppMage Account. Internal
// names, RPCs, config keys, logs and comments keep "OSPortal"; the shipped release notes stay as written.
test("OSPortal is not a name a person reads: dictionaries, first-party UI text and user docs", () => {
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(fs.readFileSync(path.join(i18nDir, `${lang}.json`), "utf8"));
    const named = Object.entries(dict).filter(([k, v]) => /OSPortal/i.test(k) || /OSPortal|ओएसपोर्टल|ஓஸ்போர்ட்டல்/i.test(v)).map(([k]) => k);
    assert.deepEqual(named, [], `${lang} names OSPortal`);
  }
  const same = JSON.parse(fs.readFileSync(path.join(i18nDir, "same-as-english.json"), "utf8"));
  assert.ok(!same["*"].includes("OSPortal"));
  const ui = [
    ...walk(path.join(webRuntime, "apps/settings/src/client"), (f) => f.endsWith(".js")),
    ...walk(path.join(webRuntime, "apps/app-center/src/client"), (f) => f.endsWith(".js")),
    ...walk(path.join(webRuntime, "apps/installer/src/client"), (f) => f.endsWith(".js")),
    ...walk(path.join(webRuntime, "apps/desktop-shell/src/client"), (f) => f.endsWith(".js")),
  ];
  const shown = ui.flatMap((file) => fs.readFileSync(file, "utf8").split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /OSPortal/.test(line) && !isComment(line) && !/\/\/.*OSPortal/.test(line) && !ALIAS_LINE.test(line))
    .map(({ line, n }) => `${path.relative(repo, file)}:${n}: ${line.trim().slice(0, 160)}`));
  assert.deepEqual(shown, []);
  const docs = [
    ...walk(path.join(repo, "project/docs/user"), (f) => f.endsWith(".md") && !f.endsWith("release-notes.md")),
    ...walk(path.join(webRuntime, "apps"), (f) => f.endsWith(".md") && f.includes(`${path.sep}docs${path.sep}`)),
  ];
  const inDocs = docs.flatMap((file) => fs.readFileSync(file, "utf8").split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /OSPortal/.test(line.replace(/\]\([^)]*\)/g, "](link)")))
    .map(({ line, n }) => `${path.relative(repo, file)}:${n}: ${line.trim().slice(0, 160)}`));
  assert.deepEqual(inDocs, []);
});
