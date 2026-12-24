import { spawn } from "node:child_process";
import path from "node:path";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { forChild } from "./open-places.js";

const MOST_OUTPUT = 8192;
/** The helper's answer. It gets the open folders that the paths start at (open-places.js). */
function run(helperPath, args, { timeout }) {
  const given = forChild(args);
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", helperPath, ...given.args], { stdio: ["ignore", "pipe", "ignore", ...given.stdio], env: childEnvironment() });
    let stdout = "", stopped = false;
    const stop = () => { stopped = true; child.kill("SIGKILL"); };
    const timer = setTimeout(stop, timeout);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => { stdout += text; if (stdout.length > MOST_OUTPUT) stop(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); if (code === 0) resolve(stdout); else reject(Object.assign(new Error("The helper failed"), { stdout, killed: stopped, signal })); });
  });
}
const fail = (code, message) => Object.assign(new Error(message), { code });
export async function publishEntry(source, destination, { onConflict = "refuse", helperPath = "/usr/lib/appmage/appmage-file-entry.py" } = {}) {
  if (!["refuse", "replace"].includes(onConflict)) throw fail("INVALID_CONFLICT_POLICY", "Conflict policy must be refuse or replace");
  if ([source, destination].some(value => typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || Buffer.byteLength(value) > 4096))
    throw fail("INVALID_ARGUMENT", "Entry paths must be bounded absolute paths");
  if (path.resolve(source) === path.resolve(destination)) throw fail("SAME_PATH", "Source and destination are identical");
  let output;
  try {
    output = await run(helperPath, [onConflict, source, destination], { timeout: 10_000 });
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
