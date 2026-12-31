#!/usr/bin/env node
// Re-record an app's reviewed source fingerprints (tests/qualification.json) after the changes
// since the last review were read against the app's job list.
//
//   just refresh-app-review <appId>              lists each stale file and the diff size since review
//   just refresh-app-review <appId> --reviewed   records the current fingerprints
//
// A fingerprint says "someone read this exact content against the jobs". So the default only
// reports; --reviewed is for after reading the diffs (and updating the jobs if what the app can
// do changed). Formatting is kept: only the digest strings are replaced in place.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";
import { reviewPartFiles } from "./join-app-review.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execFile);
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function reviewedRevision(file, digest) {
  const { stdout } = await exec("git", ["log", "--format=%H", "--", file], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  for (const revision of stdout.split("\n").filter(Boolean)) {
    try {
      const { stdout: blob } = await exec("git", ["show", `${revision}:${file}`], { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
      if (hash(blob) === digest) return revision;
    } catch { /* the file did not exist at that revision */ }
  }
  return null;
}

const [appId, ...flags] = process.argv.slice(2);
if (!appId) { process.stderr.write("Usage: just refresh-app-review <appId> [--reviewed]\n"); process.exit(2); }
const app = (await readAgentSources(root, "apps")).apps.find((item) => item.id === appId);
if (!app) { process.stderr.write(`Unknown app: ${appId}\n`); process.exit(2); }
if (!app.package?.source) { process.stderr.write(`${appId} has no package (app.json): nothing to refresh.\n`); process.exit(2); }
const planFile = path.join(root, path.dirname(app.package.source), "tests/qualification.json");
let text = await readFile(planFile, "utf8");
const inventory = JSON.parse(text).operationInventory || {};
if (!inventory.sourceDigest) { process.stderr.write(`${appId} has never been reviewed (no sourceDigest): review it first, this only refreshes.\n`); process.exit(1); }

const recorded = [{ path: app.component.source, digest: inventory.sourceDigest }, ...(inventory.reviewedSources || [])];
const stale = [];
for (const item of recorded) {
  const current = hash(await readFile(path.join(root, item.path)));
  if (current === item.digest) continue;
  const revision = await reviewedRevision(item.path, item.digest);
  const stat = revision ? (await exec("git", ["diff", "--shortstat", revision, "--", item.path], { cwd: root })).stdout.trim() : "reviewed version not in git history";
  stale.push({ ...item, current, revision, stat });
}
if (!stale.length) { process.stdout.write(`${appId}: review is current.\n`); process.exit(0); }
for (const item of stale) process.stdout.write(`${item.path}\n  since ${item.revision ? item.revision.slice(0, 8) : "?"}: ${item.stat}\n  diff: git diff ${item.revision ? item.revision.slice(0, 8) : "<rev>"} -- ${item.path}\n`);
if (!flags.includes("--reviewed")) {
  process.stdout.write(`\n${stale.length} stale. Read the diffs against the jobs, then rerun with --reviewed.\n`);
  process.exit(1);
}
// An app reviewed in parts keeps each fingerprint in its part file too; both are replaced alike.
const parts = new Map();
for (const file of await reviewPartFiles(path.dirname(planFile))) parts.set(file, await readFile(file, "utf8"));
for (const item of stale) {
  for (const [file, was] of parts) parts.set(file, was.split(item.digest).join(item.current));
  // The owning component may also be listed in reviewedSources: one replacement covers both.
  if (!text.includes(item.digest)) { if (text.includes(item.current)) continue; throw new Error(`digest for ${item.path} not found in ${planFile}`); }
  text = text.split(item.digest).join(item.current);
}
for (const now of [text, ...parts.values()]) JSON.parse(now);
for (const [file, now] of [...parts, [planFile, text]]) await writeFile(file, now);
process.stdout.write(`\n${appId}: recorded ${stale.length} reviewed fingerprint(s) in ${path.relative(root, planFile)}.\n`);
