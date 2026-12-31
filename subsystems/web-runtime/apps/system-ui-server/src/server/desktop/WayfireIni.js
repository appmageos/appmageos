// The one way the session server changes a person's wayfire.ini. Many settings live in that file (shortcuts,
// monitors, pointer, animations, power), each with its own helper. A helper that read the file, waited, and
// wrote its own copy back took out what another one had saved in between; and a write in place left half a
// file behind on a full disk. scripts/check-wayfire-ini-writer.mjs refuses any other write.
//
// The programs that prepare the file at sign-in (mkosi.extra/usr/lib/appmage) can run at the same time, so they and
// this take one kernel lock: flock on .wayfire.ini.lock beside the file. It is free again when its holder ends.
import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { notInForce } from "../helpers/settings-apply.js";
import path from "node:path";
import { childEnvironment, childInput, Logger, withFileLock, writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

/** USER's wayfire.ini; without a user, the current one's. SERVICE: the OSConfigurationService. */
export function wayfireIniPath(service, user = null) {
  return user ? service.getCurrentUserPath(user, ".config", "wayfire.ini") : service.getCurrentUserPath(".config", "wayfire.ini");
}

const LOCK_WAIT_S = 2;

/**
 * Hold the lock of the wayfire.ini at FILE; returns the function that lets go. After two seconds it goes on without
 * the lock: a stuck program must not stop a person's settings. `flock` runs `cat` once it has the lock: cat's answer
 * says so, and closing cat's input, also by this process ending, frees it.
 */
function lockFile(file) {
  return new Promise((resolve) => {
    const child = spawn("flock", ["-w", String(LOCK_WAIT_S), path.join(path.dirname(file), ".wayfire.ini.lock"), "cat"],
      { env: childEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
    let settled = false;
    const settle = (held, reason) => {
      if (settled) return;
      settled = true;
      if (!held) Logger.fromComponent("os-core:wayfire-ini").warn("Changing wayfire.ini without its lock", { reason });
      resolve(() => childInput(child).end());
    };
    child.stdout.once("data", () => settle(true));
    child.once("error", (error) => settle(false, error.code));
    child.once("exit", (code) => settle(false, `flock ended with ${code}`));
    childInput(child).write("\n"); // when it ended first, "exit" says so
  });
}

/**
 * Read the file, let CHANGE(text) make the new text, and put it in place, with no other change in between.
 * Only quick work belongs in CHANGE: it holds up every other setting of the file, and must not call this again.
 * Returns true when the text changed, false when it did not, null when there is no file (it is never created here).
 * always: write an unchanged text too, for a setting that only takes effect when the compositor reads the file again.
 */
export async function changeWayfireIni(service, user, change, { always = false } = {}) {
  const file = wayfireIniPath(service, user);
  return withFileLock(file, async () => {
    try { await access(file); } catch { return null; }
    const unlock = await lockFile(file);
    try { return await changeLocked(file, change, always); } finally { unlock(); }
  });
}

/** changeWayfireIni for a setting that was just changed: no file, or one that can't be written, means it is not in force. */
export async function applyToWayfireIni(service, user, change, options) {
  let changed;
  try { changed = await changeWayfireIni(service, user, change, options); }
  catch (error) { throw notInForce("DESKTOP_NOT_CHANGED", `wayfire.ini was not changed: ${error?.message}`, error); }
  if (changed === null) throw notInForce("DESKTOP_NOT_CHANGED", "There is no wayfire.ini");
  return changed;
}

async function changeLocked(file, change, always) {
  const before = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (before === null) return null;
  const next = await change(before);
  if (typeof next !== "string") throw new TypeError("A wayfire.ini change must return the new text");
  // Wayfire reloads the file whenever it is written: an unchanged one is left alone.
  if (next !== before || always) await writeAtomic(file, next);
  return next !== before;
}
