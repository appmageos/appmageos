// Where the files a call names really are (security review 2026-12-17): a link in a folder the Assistant
// writes to, and /proc/self/root/…, are other names for a protected file. Looked up once before the
// permission check, which then compares both the name and the real place with the profile's file rules.
import { lstat, realpath } from "node:fs/promises";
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
