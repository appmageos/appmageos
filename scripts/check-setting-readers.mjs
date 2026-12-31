#!/usr/bin/env node
// A setting a person can change is read by something: a switch that is only stored promises what doesn't happen.
// Checked are the values that a page puts into a settings object itself, and those it names that are a stored default
// (system-ui-server/src/server/defaults/*.json) or an input of a job in settings/tests/qualification/part-*.json.
// Each has to occur outside Settings, the stores, the schemas and the defaults, on a line that does more than declare it.
// What this can't see: a value that is only passed on or compared for show, and a name another program part uses too.
// Rule: project/docs/architecture/design/subsystems/web-runtime/app-spec.md, "A setting is read by something".
// Run: node scripts/check-setting-readers.mjs
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apps = "subsystems/web-runtime/apps";
const PAGES = `${apps}/settings/src/client/`;
/** Exceptions, each with its reason. */
export const KNOWN = Object.freeze({
  desktopBackground: "the page's own name; saveBackground() stores it as the wallpaper",
  loginBackground: "the page's own name; saveBackground() stores it as the sign-in screen's wallpaper",
  reservePercent: "read in the store itself (UserAiSettingsStore.js, compactionBudget)",
});
const NOT_A_READER = /\/tests?\/|\/i18n\/|\/defaults\/|\/docs\/|\/vendor\/|\/dist\/|\.min\.|\.bundle\.|SettingsStore\.js$|[Ss]chemas?\b|settings-history\.js$/u;
const SOURCE = /\.(?:js|mjs|rs|py|sh|c|cpp|hpp)$|\/usr\/(?:lib|bin)\/appmage[^.]*$/u;
/** `name: z.boolean()`, `"name": True,`: a line that only says that the value exists. */
const DECLARES = /^\s*["']?[A-Za-z]\w*["']?\s*:\s*(?:z\.|[Tt]rue\b|[Ff]alse\b|null\b|None\b|-?\d|["'][^"']*["']\s*,?\s*$)/u;

/** The names used on lines that do more than declare. */
export function usedNames(text) {
  return new Set(text.split("\n").filter((line) => !DECLARES.test(line)).join("\n").match(/[A-Za-z_]\w*/gu) || []);
}

export function inputNames(value, into = new Set()) {
  if (Array.isArray(value)) for (const item of value) inputNames(item, into);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { if (/^[a-z][A-Za-z0-9]+$/u.test(key)) into.add(key); inputNames(item, into); }
  return into;
}

/** The names a page stores: `{ ...dockSettings, iconSize: 36 }`, `shell.settings.iconSize = 36`, `setSetting(…, key: "iconSize")`. */
export function storedNames(text) {
  const names = new Set();
  const objects = [/\{\s*\.\.\.[\w.]*(?:settings|behavior|config)\b\s*,([^{}]*)\}/giu, /\b\w*settings\s*=\s*\{([^{}]*)/giu];
  for (const [, body] of objects.flatMap((form) => [...text.matchAll(form)])) {
    for (const [, name] of body.matchAll(/(?:^|,)\s*([A-Za-z]\w*)\s*(?=:|,|$)/gu)) names.add(name);
  }
  for (const [, name] of text.matchAll(/\bsettings\.([a-z]\w*)\s*=(?!=)/gu)) names.add(name);
  for (const [, name] of text.matchAll(/\bsetSetting\b[^;\n]*?\bkey:\s*"(\w+)"/gu)) names.add(name);
  return names;
}

/** files: Map(path -> text). Answers the names of settings nothing reads. */
export function unread(files) {
  const settings = new Set(), written = new Set(), read = new Set();
  for (const [file, text] of files) {
    if (/\/defaults\/[^/]+\.json$/u.test(file)) for (const key of Object.keys(JSON.parse(text))) settings.add(key);
    else if (/\/settings\/tests\/qualification\/part-[^/]+\.json$/u.test(file)) for (const job of JSON.parse(text).jobs) inputNames(job.execution?.input, settings);
    else if (file.startsWith(PAGES)) {
      for (const name of text.match(/[A-Za-z_]\w*/gu) || []) written.add(name);
      for (const name of storedNames(text)) settings.add(name);
    }
    else if (SOURCE.test(file) && !NOT_A_READER.test(file)) for (const name of usedNames(text)) read.add(name);
  }
  return [...settings].filter((name) => written.has(name) && !read.has(name)).sort();
}

async function main() {
  const names = execFileSync("git", ["ls-files", "-z", "subsystems", "mkosi.extra"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0")
    .filter((file) => file.startsWith(PAGES) || /\/defaults\/[^/]+\.json$|\/qualification\/part-[^/]+\.json$/u.test(file) || (SOURCE.test(file) && !NOT_A_READER.test(file)));
  const files = new Map();
  for (const file of names) { const text = await readFile(path.join(root, file), "utf8").catch(() => null); if (text !== null) files.set(file, text); }
  const found = unread(files).filter((name) => !Object.hasOwn(KNOWN, name));
  for (const name of found) console.error(`Setting "${name}": Settings offers it, but nothing reads it. Let something act on it, or take it off the page.`);
  if (found.length) process.exit(1);
  console.log(`Settings and their readers: every value Settings writes is read (${Object.keys(KNOWN).length} exceptions).`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
