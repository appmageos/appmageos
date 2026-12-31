// Where the files a call names really are (security review 2026-12-17): a link in a folder the Assistant
// writes to, and /proc/self/root/…, are other names for a protected file. Looked up once before the
// permission check, which then compares both the name and the real place with the profile's file rules.
import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { MOST_NAMES } from "./CommandFolder.js";

/** Kernel views of other places (/proc/self/root, /dev/fd): never covered by an allowance. */
const KERNEL_VIEW = /^\/(?:proc|dev\/(?:fd|std(?:in|out|err)))(?:\/|$)/u;

/** The real place of a path: its nearest existing folder resolved, with the rest behind it. */
async function realPlace(file) {
  for (let at = file, rest = ""; ; rest = path.join(path.basename(at), rest), at = path.dirname(at)) {
    try { return path.join(await realpath(at), rest); } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return null; // a loop, or a folder closed to us
      // A link whose target does not exist yet: writing through it creates the target, wherever that is.
      if (await lstat(at).then((info) => info.isSymbolicLink(), () => false)) return null;
      if (at === "/") return null;
    }
  }
}

/**
 * Opens the file that was checked, and no other: its real place is opened without following a link in the
 * last part, and what was opened must be at that place. `allowed(real)` says whether the place is still one
 * the call may use. `make`: a file to write is there already ("no"), must be new ("only"), or either.
 * Returns { handle, real }; the caller closes the handle.
 */
export async function openChecked(file, { write = false, allowed = () => true, makeFolder = false, make = "either" } = {}) {
  let real = await realPlace(file);
  if (!real || KERNEL_VIEW.test(real) || !allowed(real)) throw Object.assign(new Error("it is not where it was checked"), { code: "MOVED" });
  if (makeFolder) {
    await mkdir(path.dirname(real), { recursive: true });
    if ((await realPlace(file)) !== real) throw Object.assign(new Error("it is not where it was checked"), { code: "MOVED" });
  }
  // Not truncated on opening: nothing is changed before the place is confirmed.
  const flags = (write ? constants.O_RDWR | (make === "no" ? 0 : constants.O_CREAT) | (make === "only" ? constants.O_EXCL : 0) : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(real, flags, 0o666);
  try {
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`)) !== real) throw Object.assign(new Error("it is not where it was checked"), { code: "MOVED" });
    return { handle, real };
  } catch (error) { await handle.close(); throw error; }
}

/** The real place of a file, or null when it cannot be told. */
export const realPlaceOf = realPlace;

/**
 * Looks up the given absolute paths. `at(file)` gives the other names to hold to the file rules;
 * `open(file)` is false for one that no allowance covers: a kernel view, one that could not be followed, or
 * one that was not looked up.
 */
export async function lookUpFiles(files, homeDir) {
  const names = [...new Set(files)];
  const real = new Map();
  for (const file of names.slice(0, 2 * MOST_NAMES)) real.set(file, await realPlace(file));
  const home = (await realPlace(homeDir)) || homeDir;
  return {
    home,
    at: (file) => (real.get(file) && real.get(file) !== file ? [real.get(file)] : []),
    open: (file) => Boolean(real.get(file)) && !KERNEL_VIEW.test(file) && !KERNEL_VIEW.test(real.get(file)),
  };
}
