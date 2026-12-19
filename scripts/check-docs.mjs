#!/usr/bin/env node
const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");

import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(new URL("../subsystems/web-runtime/apps/system-ui-server/package.json", import.meta.url));
const { parseDocument } = require("yaml");

const root = resolve(process.cwd(), "project/docs");
const required = ["title", "description", "guide", "version", "last_updated", "maturity"];
const allowedGuides = new Set(["portal", "user", "developer", "architecture"]);
const allowedMaturity = new Set(["implemented", "preview", "planned", "concept"]);
const failures = [];
let checkedLinks = 0;

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...await walk(path));
    else if (entry.isFile() && extname(entry.name) === ".md") paths.push(path);
  }
  return paths;
}

function frontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return null;
  try {
    const document = parseDocument(match[1], { uniqueKeys: true });
    if (document.errors.length) return null;
    const result = document.toJS({ maxAliasCount: 50 });
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch { return null; }
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

const files = await walk(root);
for (const file of files) {
  const source = await readFile(file, "utf8");
  const meta = frontmatter(source);
  const label = relative(process.cwd(), file);
  if (!meta) {
    failures.push(`${label}: missing or invalid YAML frontmatter`);
    continue;
  }
  for (const key of required) if (!meta[key]) failures.push(`${label}: missing '${key}'`);
  if (meta.guide && !allowedGuides.has(meta.guide)) failures.push(`${label}: invalid guide '${meta.guide}'`);
  if (meta.maturity && !allowedMaturity.has(meta.maturity)) failures.push(`${label}: invalid maturity '${meta.maturity}'`);

  for (const match of source.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const target = match[1].trim().replace(/^<|>$/g, "").split("#")[0];
    if (!target || /^(https?:|mailto:|\/)/.test(target)) continue;
    checkedLinks += 1;
    if (target.startsWith("file://")) {
      if (!await exists(fileURLToPath(target))) failures.push(`${label}: broken repository link: ${target}`);
      continue;
    }
    const resolved = normalize(resolve(dirname(file), decodeURIComponent(target)));
    if (resolved !== root && !resolved.startsWith(`${root}/`)) failures.push(`${label}: link escapes docs root: ${target}`);
    else if (!await exists(resolved) && !await exists(`${resolved}.md`) && !await exists(join(resolved, "index.md"))) {
      failures.push(`${label}: broken local link: ${target}`);
    }
  }
}

if (failures.length) {
  printError(`Documentation validation failed with ${failures.length} issue(s):`);
  for (const failure of failures) printError(`- ${failure}`);
  process.exit(1);
}

print(`Documentation validation passed (${files.length} pages, ${checkedLinks} local links).`);
