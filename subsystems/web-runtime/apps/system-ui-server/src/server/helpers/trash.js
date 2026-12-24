// Moving one path to the person's Trash (freedesktop layout), shared by Files and the capture
// tools so a delete there can be undone from the Trash too.
import path from "node:path";
import { cp, writeFile, lstat, unlink } from "node:fs/promises";
import { moveEntry } from "../services/FileManagerService.js";
import { removeTree, usingPlaces } from "./open-places.js";

/**
 * @param {string} home the person's home folder
 * @param {string} resolved an absolute path already checked to be theirs
 * @param {{named?: boolean, renameNoReplace?: Function|null, copyAcrossDevices?: boolean}} [options] named: the caller named the path in
 *   the running call, so it must be one the permission gate approved; renameNoReplace is passed to
 *   moveEntry (tests without the helper binary); copyAcrossDevices lets a folder on another device than the
 *   home (the session's XDG_DATA_HOME on its own volume) reach the Trash by copy, then removal of the original
 * @returns {Promise<{path: string, trashed: boolean, trashName?: string, code?: string, message?: string}>}
 */
export async function moveToTrash(home, resolved, options = {}) {
  return usingPlaces((places) => trash(places, home, resolved, options));
}

async function trash(places, home, resolved, { named = false, ...options }) {
  const trashFilesDir = path.join(home, ".local/share/Trash/files");
  const trashInfoDir = path.join(home, ".local/share/Trash/info");
  const files = await places.ownFolder(trashFilesDir, { make: {} });
  const infos = await places.ownFolder(trashInfoDir, { make: {} });
  const from = await (named ? places.entry(resolved) : places.ownEntry(resolved)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!from || !(await lstat(from.at).catch(() => null))) return { path: resolved, trashed: false, code: "SOURCE_MISSING" };
  if ([resolved, from.real].some((file) => file === trashFilesDir || file.startsWith(`${trashFilesDir}${path.sep}`) || file.startsWith(`${files.real}${path.sep}`))) return { path: resolved, trashed: false, code: "ALREADY_IN_TRASH" };

  // claim a unique Trash name atomically through its .trashinfo (open wx), then move without replacing anything
  const base = path.basename(resolved);
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  const infoContent = `[Trash Info]\nPath=${resolved.split("/").map(encodeURIComponent).join("/")}\nDeletionDate=${new Date().toISOString().split(".")[0]}\n`;
  let uniqueBase = base;
  let counter = 1;
  let infoPath = null;
  for (;;) {
    const candidateInfo = `${infos.at}/${uniqueBase}.trashinfo`;
    try {
      await writeFile(candidateInfo, infoContent, { encoding: "utf8", flag: "wx" });
      infoPath = candidateInfo;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (infoPath && !(await lstat(`${files.at}/${uniqueBase}`).catch(() => null))) break;
    if (infoPath) { await unlink(infoPath).catch(() => {}); infoPath = null; }
    uniqueBase = `${stem}.${counter}${ext}`;
    counter += 1;
  }
  const target = `${files.at}/${uniqueBase}`;
  const { copyAcrossDevices, ...moveOptions } = options;
  try {
    try {
      await moveEntry(from.at, target, { onConflict: "refuse", ...moveOptions });
    } catch (error) {
      if (error.code !== "CROSS_DEVICE_DIRECTORY" || !copyAcrossDevices) throw error;
      // The name is claimed (its .trashinfo); a failed copy leaves the original and removes the partial one.
      try {
        await cp(from.at, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
      } catch (copyError) {
        await removeTree(target, { force: true }).catch(() => {});
        throw copyError;
      }
      await removeTree(from.at, { force: true });
    }
    return { path: resolved, trashed: true, trashName: uniqueBase };
  } catch (error) {
    await unlink(infoPath).catch(() => {});
    return { path: resolved, trashed: false, code: error.code || "TRASH_FAILED", message: error.message };
  }
}
