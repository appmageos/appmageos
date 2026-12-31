#!/usr/bin/env node
// An app too large for one reviewer is reviewed in parts: each writes a file of its own,
// tests/qualification/<part>.json, and this puts them together into tests/qualification.json, the
// file the coverage gate reads. The joined file is never edited by hand.
//
//   just join-app-review <appId>            writes tests/qualification.json
//   just join-app-review <appId> --check    fails when it is not what the parts give
//
// A part: { schemaVersion: 1, appId, part, reviewedSources, jobs, unsupportedJobs, personOnly, checks }.
// One part (the app's frame) also names the owning component's sourceDigest and every expected part
// ("parts"). While one of them is missing the result says "partial", which the gate doesn't accept.
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

const LISTS = ["reviewedSources", "jobs", "unsupportedJobs", "personOnly", "checks"];

export function joinReviewParts(appId, parts) {
  const problems = [], seen = new Map(), sources = new Map(), names = parts.map(({ part }) => part);
  const out = { jobs: [], unsupportedJobs: [], checks: [] };
  const frames = parts.filter((part) => part.parts || part.sourceDigest), [frame] = frames;
  if (frames.length !== 1 || !frame.sourceDigest || !Array.isArray(frame.parts)) problems.push("Exactly one part must name sourceDigest and parts");
  for (const name of new Set(names)) if (names.filter((other) => other === name).length > 1) problems.push(`Part ${name} exists twice`);
  for (const name of names) if (Array.isArray(frame?.parts) && !frame.parts.includes(name)) problems.push(`Part ${name} is not named in "parts"`);
  for (const part of parts) {
    const say = (text) => problems.push(`Part ${part.part}: ${text}`);
    if (part.schemaVersion !== 1) say("schemaVersion must be 1");
    if (part.appId !== appId) say(`appId must be ${appId}`);
    const lists = Object.fromEntries(LISTS.map((key) => {
      if (part[key] !== undefined && !Array.isArray(part[key])) say(`${key} must be a list`);
      return [key, Array.isArray(part[key]) ? part[key] : []];
    }));
    for (const source of lists.reviewedSources) {
      // Two reviewers may read a shared file, but only the same version of it.
      const known = sources.get(source.path);
      if (known && known.digest !== source.digest) problems.push(`${source.path} was read in two versions (parts ${known.part} and ${part.part})`);
      else sources.set(source.path, { digest: source.digest, part: part.part });
    }
    const take = (kind, entries, list) => {
      for (const { page: _page, ...entry } of entries) {
        const key = `${kind} ${entry.id}`;
        if (seen.has(key)) problems.push(`${key} is in parts ${seen.get(key)} and ${part.part}`);
        seen.set(key, part.part);
        list.push(entry);
      }
    };
    take("job", lists.jobs, out.jobs);
    // What only the person may do is open for the gate until it knows such jobs: it is never dropped here.
    take("job", [...lists.unsupportedJobs, ...lists.personOnly], out.unsupportedJobs);
    take("check", lists.checks, out.checks);
  }
  const missing = (Array.isArray(frame?.parts) ? frame.parts : []).filter((name) => !names.includes(name));
  return { problems, missing, plan: { schemaVersion: 1, appId,
    operationInventory: { status: missing.length ? "partial" : "reviewed", scope: "all-user-visible-jobs", sourceDigest: frame?.sourceDigest || null,
      reviewedSources: [...sources].map(([file, { digest }]) => ({ path: file, digest })).sort((a, b) => a.path.localeCompare(b.path)),
      jobs: out.jobs, unsupportedJobs: out.unsupportedJobs },
    qualification: { checks: out.checks } } };
}

/** The part files of an app's tests folder, by file name; none when the app is reviewed in one file. */
export async function reviewPartFiles(testsFolder) {
  const folder = path.join(testsFolder, "qualification");
  const names = await readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  return names.filter((name) => name.endsWith(".json")).sort().map((name) => path.join(folder, name));
}

export async function joinedReview(appId, testsFolder) {
  const files = await reviewPartFiles(testsFolder);
  if (!files.length) throw new Error(`${appId} has no review parts in ${testsFolder}/qualification`);
  const parts = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  const joined = joinReviewParts(appId, parts);
  return { ...joined, text: `${JSON.stringify(joined.plan, null, 2)}\n` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const [appId, ...flags] = process.argv.slice(2), fail = (text, code = 1) => { process.stderr.write(`${text}\n`); process.exit(code); };
  if (!appId || flags.some((flag) => flag !== "--check")) fail("Usage: just join-app-review <appId> [--check]", 2);
  const app = (await readAgentSources(root, "apps")).apps.find((item) => item.id === appId);
  if (!app?.package?.source) fail(`Unknown app, or an app without a package: ${appId}`, 2);
  const tests = path.join(root, path.dirname(app.package.source), "tests"), file = path.join(tests, "qualification.json");
  const { problems, missing, text, plan } = await joinedReview(appId, tests).catch((error) => fail(error.message));
  if (problems.length) fail(problems.join("\n"));
  if (flags.includes("--check")) {
    if (await readFile(file, "utf8").catch(() => null) !== text) fail(`${path.relative(root, file)} is not what its parts give. Run: just join-app-review ${appId}`);
  } else await writeFile(file, text);
  process.stdout.write(`${appId}: ${plan.operationInventory.jobs.length} jobs, ${plan.operationInventory.unsupportedJobs.length} open${missing.length ? `, parts missing: ${missing.join(", ")}` : ""}\n`);
}
