#!/usr/bin/env node
const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");

import { readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";

const root = resolve(process.cwd(), "project/docs");
const today = new Date().toISOString().slice(0, 10);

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

function parse(source) {
  if (!source.startsWith("---\n")) return null;
  const end = source.indexOf("\n---", 4);
  if (end < 0) return null;
  const lines = source.slice(4, end).split("\n");
  const values = new Map();
  for (const line of lines) {
    const match = line.match(/^([a-z_]+):\s*(.*?)\s*$/);
    if (match) values.set(match[1], match[2]);
  }
  return { end, lines, values };
}

function inferredGuide(file) {
  const path = relative(root, file);
  if (path.startsWith("user/")) return "user";
  if (path.startsWith("developer/")) return "developer";
  if (path.startsWith("architecture/")) return "architecture";
  return "portal";
}

function inferredMaturity(guide, status = "") {
  if (/draft|proposed|planned/i.test(status)) return "planned";
  if (guide === "architecture") return "concept";
  return "preview";
}

for (const file of await walk(root)) {
  const source = await readFile(file, "utf8");
  const parsed = parse(source);
  if (!parsed) throw new Error(`Invalid frontmatter: ${relative(process.cwd(), file)}`);
  const guide = parsed.values.get("guide") || inferredGuide(file);
  const additions = [];
  if (!parsed.values.get("description")) {
    const title = (parsed.values.get("title") || "AppMageOS documentation").replace(/^['\"]|['\"]$/g, "");
    additions.push(`description: Technical preview documentation for ${title}.`);
  }
  if (!parsed.values.get("guide")) additions.push(`guide: ${guide}`);
  if (!parsed.values.get("version")) additions.push("version: 0.1.0");
  if (!parsed.values.get("last_updated")) additions.push(`last_updated: ${parsed.values.get("date") || today}`);
  if (!parsed.values.get("maturity")) additions.push(`maturity: ${inferredMaturity(guide, parsed.values.get("status"))}`);
  if (!additions.length) continue;
  const updated = `${source.slice(0, parsed.end)}\n${additions.join("\n")}${source.slice(parsed.end)}`;
  await writeFile(file, updated);
  print(relative(process.cwd(), file));
}
