import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";
import { childInput } from "../../../../user-session-server/src/runtime-kit/ChildInput.js";
import { withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";
import { forChild } from "./open-places.js";
import { alike, onRclone, takenOnCloud } from "./cloud-drive.js";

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
const HELPER = "/usr/lib/appmage/appmage-file-entry.py";
/** The installed helper; host tests may point at the repository copy. */
const helper = () => (process.env.APPMAGE_TEST_ENV === "1" && process.env.APPMAGE_TEST_FILE_ENTRY_HELPER) || HELPER;
// A rename on a slow stick waits for the disk to finish other writes.
const PUBLISH_TIMEOUT_MS = 120_000;

/**
 * Reads every file below `root` back from the disk (the helper drops it from memory first) and compares it with
 * `digests`, a Map of relative path to { size, sha256 }. Throws CONTENT_MISMATCH, or the read error's own code.
 */
export async function verifyEntries(root, digests, { controls = null, onBytes = () => {}, helperPath = helper() } = {}) {
  if (!digests.size) return;
  const given = forChild([root]);
  const child = spawn("python3", ["-I", helperPath, "verify", ...given.args], { stdio: ["pipe", "pipe", "ignore", ...given.stdio], env: childEnvironment() });
  const exited = new Promise(resolve => { child.once("error", resolve); child.once("close", resolve); });
  // When the helper ended early, its answer (or its absence) says why.
  childInput(child).end(JSON.stringify([...digests].map(([relative, { size, sha256 }]) => ({ relative, size, sha256 }))));
  let result = null;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let message;
      try { message = JSON.parse(line); } catch { break; }
      if (Number.isSafeInteger(message.checked)) { onBytes(message.checked); await controls?.checkpoint(); } else result = message;
    }
    await exited;
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
  if (result?.success === true) return;
  const code = /^[A-Z_]{1,40}$/u.test(result?.code || "") ? result.code : "VERIFICATION_UNAVAILABLE";
  throw fail(code, code === "CONTENT_MISMATCH" ? "The copy on the disk differs from the original" : "The copy could not be checked");
}

/**
 * Gives `source` the name `destination` in one step. "refuse" never replaces what has that name; the file system decides that,
 * except on a cloud drive (rclone), which cannot: there the folder is read first, and a name that the service may take for the
 * same one is refused too. The session's own writers wait for each other. What another
 * program puts there in the same moment, or another computer in the last minutes (the drive reads its folders again only
 * after 1 to 2 minutes), is not noticed. Renames that follow each other in one call share a helper: `renames` (rename-helper.js).
 */
export async function publishEntry(source, destination, { onConflict = "refuse", helperPath = helper(), renames = null } = {}) {
  if (!await onRclone(path.dirname(destination)).catch(() => false)) return rename(source, destination, { onConflict, helperPath, renames });
  return withFileLock(path.join(await realpath(path.dirname(destination)), alike(path.basename(destination))), async () => {
    const taken = await takenOnCloud(destination, source);
    // "replace" is the person's answer about what a lookup finds; nobody was asked about a name that it does not find.
    if (taken !== null && (onConflict === "refuse" || !await lstat(destination).then(() => true, () => false))) throw fail("TARGET_EXISTS", "The destination already exists");
    const give = (from, to) => rename(from, to, { onConflict: "replace", helperPath, renames });
    const [from, to] = [source, destination].map((entry) => path.basename(entry));
    if (from === to || alike(from) !== alike(to) || await realpath(path.dirname(source)) !== await realpath(path.dirname(destination))) return give(source, destination);
    // Only the capitals change. A service that does not tell them apart may clear the new name first, which is this file:
    // it is then gone. So it gets another name in between; when the second step fails it gets its old one back.
    const between = `${source}.renaming`;
    if (await takenOnCloud(between) !== null) throw fail("TARGET_EXISTS", "The destination already exists");
    await give(source, between);
    try { return await give(between, destination); }
    catch (error) {
      await give(between, source).catch(() => {});
      if (!await lstat(source).then(() => true, () => false) && await lstat(between).then(() => true, () => false)) throw fail("LEFT_RENAMED", 'The name could not be changed, and the item now ends in ".renaming". Rename it again.');
      throw error;
    }
  });
}

async function rename(source, destination, { onConflict, helperPath, renames }) {
  if (!["refuse", "replace"].includes(onConflict)) throw fail("INVALID_CONFLICT_POLICY", "Conflict policy must be refuse or replace");
  if ([source, destination].some(value => typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || !value.isWellFormed() || Buffer.byteLength(value) > 4096))
    throw fail("INVALID_ARGUMENT", "Entry paths must be bounded absolute paths");
  if (path.resolve(source) === path.resolve(destination)) throw fail("SAME_PATH", "Source and destination are identical");
  const kept = await renames?.rename(helperPath, onConflict, source, destination, { timeout: PUBLISH_TIMEOUT_MS }) ?? null;
  if (kept && kept.output === null) throw fail("OUTCOME_UNKNOWN", "Atomic publication did not return a confirmed outcome; inspect both entries before retrying");
  let output = kept?.output;
  if (!kept) try {
    output = await run(helperPath, [onConflict, source, destination], { timeout: PUBLISH_TIMEOUT_MS });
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
