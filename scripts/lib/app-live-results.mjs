// What the live checks of each app gave, last run of each check, per instance:
//   .runtime/app-live/results/<instance>/<app id>.json
// Written by test-apps-live.mjs, read by it (--rerun) and by app-status.mjs. Private to this computer:
// reasons of failures can show what was on the screen.
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

/** Why a job has no case in one way in one script. Another script may have it, so this alone never hides that one's result. */
export const FILLED = "the script has no such case";

const folderOf = (root) => path.join(root, ".runtime/app-live/results");

export function resultFile(root, instance, appId) {
  for (const name of [instance, appId]) if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) throw new Error(`Not a name for a result: ${name}`);
  return path.join(folderOf(root), instance, `${appId}.json`);
}

/** The saved results of one app on one instance; null when there are none. A file that can't be read is an error, never "none". */
export async function readResults(file) {
  let text;
  try { text = await readFile(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  const results = JSON.parse(text);
  if (results?.schemaVersion !== 1 || typeof results.checks !== "object") throw new Error(`Not a result file: ${file}`);
  return results;
}

/** Keeps the result of one check; the app's other checks stay as they are. */
export async function saveCheck(file, { appId, instance }, checkId, result) {
  const results = (await readResults(file)) || { schemaVersion: 1, appId, instance, checks: {} };
  results.checks[checkId] = result;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${randomUUID()}.new`;
  await writeFile(next, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 });
  await rename(next, file);
}

/**
 * The checks that need no second run: same code of the app, its scripts and its plan (the fingerprint of
 * `just qualify-app`), same image, and no case failed. Without a fingerprint nothing is known to be the same.
 * "Not run" isn't repeated, because the same machine gives the same answer; it stays "not run". When the
 * reason has gone (a camera was plugged in), run without --rerun.
 */
export function keptChecks(results, checks, { fingerprint, system }) {
  const kept = new Map();
  if (!results || !fingerprint) return kept;
  for (const check of checks) {
    const before = Object.hasOwn(results.checks, check.id) ? results.checks[check.id] : null;
    if (!before || before.fingerprint !== fingerprint || before.system !== system) continue;
    if (before.rows?.length && before.rows.every((row) => row.status === "passed" || row.status === "not run")) kept.set(check.id, before);
  }
  return kept;
}

/** Every saved result of every instance: [{ instance, appId, checks }]. */
export async function allResults(root) {
  const found = [];
  const list = (folder) => readdir(folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  for (const instance of await list(folderOf(root))) {
    for (const name of await list(path.join(folderOf(root), instance))) if (name.endsWith(".json")) found.push(await readResults(path.join(folderOf(root), instance, name)));
  }
  return found;
}
