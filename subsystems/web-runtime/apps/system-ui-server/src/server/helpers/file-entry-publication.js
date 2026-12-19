import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const run = promisify(execFile);
const fail = (code, message) => Object.assign(new Error(message), { code });
export async function publishEntry(source, destination, { onConflict = "refuse", helperPath = "/usr/lib/appmage/appmage-file-entry.py" } = {}) {
  if (!["refuse", "replace"].includes(onConflict)) throw fail("INVALID_CONFLICT_POLICY", "Conflict policy must be refuse or replace");
  if ([source, destination].some(value => typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || Buffer.byteLength(value) > 4096))
    throw fail("INVALID_ARGUMENT", "Entry paths must be bounded absolute paths");
  if (path.resolve(source) === path.resolve(destination)) throw fail("SAME_PATH", "Source and destination are identical");
  let output;
  try {
    ({ stdout: output } = await run("python3", ["-I", helperPath, onConflict, source, destination], { timeout: 10_000, maxBuffer: 8192, encoding: "utf8" }));
  } catch (error) {
    // A timeout or lost/invalid reply does not prove the rename did not happen.
    if (error.killed || error.signal) throw fail("OUTCOME_UNKNOWN", "Atomic publication did not return a confirmed outcome; inspect both entries before retrying");
    output = error.stdout;
    if (!output) throw fail("PUBLICATION_UNAVAILABLE", "Atomic publication helper could not run");
  }
  let result;
  try { result = JSON.parse(output); } catch { throw fail("OUTCOME_UNKNOWN", "Atomic publication returned an invalid result"); }
  if (result?.success === true) return { published: true, atomic: true };
  const code = result?.code === "EEXIST" ? "TARGET_EXISTS" : result?.code;
  if (typeof code !== "string" || !/^[A-Z_]{1,40}$/u.test(code)) throw fail("OUTCOME_UNKNOWN", "Atomic publication result is malformed");
  throw fail(code, code === "TARGET_EXISTS" ? "The destination already exists" : "Atomic entry publication failed");
}
