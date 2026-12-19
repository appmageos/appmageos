// Moving one path to the person's Trash (freedesktop layout), shared by Files and the capture
// tools so a delete there can be undone from the Trash too.
import path from "node:path";
import { cp, mkdir, writeFile, lstat, rm, unlink } from "node:fs/promises";
import { moveEntry } from "../services/FileManagerService.js";

/**
 * @param {string} home the person's home folder
 * @param {string} resolved an absolute path already checked to be theirs
 * @param {{renameNoReplace?: Function|null, copyAcrossDevices?: boolean}} [options] renameNoReplace is passed to
 *   moveEntry (tests without the helper binary); copyAcrossDevices lets a folder on another device than the
 *   home (the session's XDG_DATA_HOME on its own volume) reach the Trash by copy, then removal of the original
 * @returns {Promise<{path: string, trashed: boolean, trashName?: string, code?: string, message?: string}>}
 */
export async function moveToTrash(home, resolved, options = {}) {
  const trashFilesDir = path.join(home, ".local/share/Trash/files");
  const trashInfoDir = path.join(home, ".local/share/Trash/info");
  await mkdir(trashFilesDir, { recursive: true });
  await mkdir(trashInfoDir, { recursive: true });
  if (!(await lstat(resolved).catch(() => null))) return { path: resolved, trashed: false, code: "SOURCE_MISSING" };
  if (resolved === trashFilesDir || resolved.startsWith(`${trashFilesDir}${path.sep}`)) return { path: resolved, trashed: false, code: "ALREADY_IN_TRASH" };

  // claim a unique Trash name atomically through its .trashinfo (open wx), then move without replacing anything
  const base = path.basename(resolved);
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  const infoContent = `[Trash Info]\nPath=${resolved.split("/").map(encodeURIComponent).join("/")}\nDeletionDate=${new Date().toISOString().split(".")[0]}\n`;
  let uniqueBase = base;
  let counter = 1;
  let infoPath = null;
  for (;;) {
    const candidateInfo = path.join(trashInfoDir, `${uniqueBase}.trashinfo`);
    try {
      await writeFile(candidateInfo, infoContent, { encoding: "utf8", flag: "wx" });
      infoPath = candidateInfo;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (infoPath && !(await lstat(path.join(trashFilesDir, uniqueBase)).catch(() => null))) break;
    if (infoPath) { await unlink(infoPath).catch(() => {}); infoPath = null; }
    uniqueBase = `${stem}.${counter}${ext}`;
    counter += 1;
  }
  const target = path.join(trashFilesDir, uniqueBase);
  const { copyAcrossDevices, ...moveOptions } = options;
  try {
    try {
      await moveEntry(resolved, target, { onConflict: "refuse", ...moveOptions });
    } catch (error) {
      if (error.code !== "CROSS_DEVICE_DIRECTORY" || !copyAcrossDevices) throw error;
      // The name is claimed (its .trashinfo); a failed copy leaves the original and removes the partial one.
      try {
        await cp(resolved, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
      } catch (copyError) {
        await rm(target, { recursive: true, force: true }).catch(() => {});
        throw copyError;
      }
      await rm(resolved, { recursive: true, force: true });
    }
    return { path: resolved, trashed: true, trashName: uniqueBase };
  } catch (error) {
    await unlink(infoPath).catch(() => {});
    return { path: resolved, trashed: false, code: error.code || "TRASH_FAILED", message: error.message };
  }
}
