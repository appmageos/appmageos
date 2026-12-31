#!/usr/bin/env node
// "Not known" is not "none" (project/docs/architecture/specs/sync-never-deletes-by-mistake.md): a sync deletes here only what
// helpers/sync-loss-guard.js lets go. This fails the build (and `just sync`) on a synced service that
//   - deletes what isn't in a list or set it was given (`if (!listed.has(id)) remove(id)`), or
//   - deletes what belongs to an account that wasn't found (`if (!account) removeSource(id)`), or
//   - tells the sync between computers that a missing record was deleted (`missing: "deleted"`); nobody may,
// in a file that doesn't use the guard.
// Run: node scripts/check-sync-deletes.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = "subsystems/web-runtime/apps/system-ui-server/src/server";

/** The code that keeps something here in step with an account. */
const SYNCED = /^(?:accounts|calendar|chat|contacts|mail)\/|^services\/(?:Unified|Calendar|Contact|Mail|Chat|WhatsApp)\w*\.js$/u;
/** Files that go around the guard, with the reason. An entry that finds nothing any more has to go. */
export const ALLOWED = new Map([]);

const DELETES = String.raw`(?:\b(?:delete|remove|purge|drop|forget)\w*\s*\??\.?\(|\.(?:delete|purge|remove|forget)\w*\(|\bstale\w*\.push\(|DELETE FROM)`;
const RULES = [
  [new RegExp(String.raw`!\s*([\w.$]+)\.(?:has|includes)\([^\n]*?\)[^\n]*(?:\n[^\n]*){0,3}?${DELETES}`, "gu"), "deletes what is missing in a list"],
  [new RegExp(String.raw`if\s*\(\s*!\s*acc(?:ount)?\w*\s*\)[^\n]*(?:\n[^\n]*){0,2}?${DELETES}`, "gu"), "deletes what belongs to an account that wasn't found"],
];
const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/gu, "$1");

/** The problems in one server file; `name` is relative to src/server/. */
export function checkSource(name, text) {
  if (/\bmissing\s*:\s*"deleted"/u.test(strip(text))) return [`${name}: reads a missing record as a deleted one; name what was deleted (deletions, sync/SyncEngine.js)`];
  if (!SYNCED.test(name) || /from\s+"[^"]*helpers\/sync-loss-guard\.js"|from\s+"[^"]*\/ContactLossGuard\.js"/u.test(text)) return [];
  const code = strip(text);
  // `if (!running.has(id)) running.set(id, …)` fills a memory; it compares nothing.
  const fills = ([text, set]) => Boolean(set) && [".set(", ".add("].some((call) => text.includes(`${set}${call}`));
  // `if (!known.has(id)) continue;` leaves it alone; what comes after is about those that are there.
  const skips = ([text]) => /\b(?:continue|return)\s*;/u.test(text);
  return RULES.flatMap(([rule, why]) => [...code.matchAll(rule)].filter((found) => !fills(found) && !skips(found)).map((found) => `${name}:${code.slice(0, found.index).split("\n").length}: ${why} without helpers/sync-loss-guard.js`));
}

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(full));
    else if (/\.m?js$/u.test(entry.name) && !entry.name.includes(".transpiled.")) out.push(full);
  }
  return out;
}

export async function checkTree(root = ROOT) {
  const base = path.join(root, SERVER), problems = [], used = new Set();
  for (const file of await files(base)) {
    const name = path.relative(base, file), found = checkSource(name, await readFile(file, "utf8"));
    if (found.length && ALLOWED.has(name)) used.add(name); else problems.push(...found);
  }
  for (const name of ALLOWED.keys()) if (!used.has(name)) problems.push(`${name}: listed as an exception in scripts/check-sync-deletes.mjs, but needs none any more; remove it there`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await checkTree();
  if (problems.length) {
    process.stderr.write(`A sync could delete by mistake (project/docs/architecture/specs/sync-never-deletes-by-mistake.md):\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("OK: every sync that deletes asks the shared guard\n");
}
