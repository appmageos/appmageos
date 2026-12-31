// Moving one file or folder to an exact name with an explicit conflict policy, for Files, the Trash and every
// app that uses them. On its own, so an app that deletes to the Trash doesn't carry the Files backend with it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openFile } from "./open-places.js";
import { dropTemporary, publishNew, syncEntry, syncPublished } from "./publish-new.js";

function moveError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

const ERRNO = { ENOENT: 2, EEXIST: 17, EXDEV: 18, EINVAL: 22, ENOSYS: 38, ENOTEMPTY: 39, EOPNOTSUPP: 95 };

/**
 * The one atomic no-replace primitive is the shared `publishEntry` helper (renameat2 RENAME_NOREPLACE). This adapter maps
 * its outcome to an errno-style number so the policy code stays independent of the transport; an unconfirmed outcome is
 * thrown, never guessed.
 */
async function defaultRenameNoReplace(source, destination, { renames }) {
  const { publishEntry } = await import("./file-entry-publication.js");
  try {
    // production always uses the installed helper; host tests (APPMAGE_TEST_ENV=1) may point at the repository copy
    const helperPath = process.env.APPMAGE_TEST_ENV === "1" ? process.env.APPMAGE_TEST_FILE_ENTRY_HELPER : undefined;
    await publishEntry(source, destination, { onConflict: "refuse", renames, ...(helperPath ? { helperPath } : {}) });
    return 0;
  } catch (error) {
    const byCode = { TARGET_EXISTS: ERRNO.EEXIST, EEXIST: ERRNO.EEXIST, ENOENT: ERRNO.ENOENT, EXDEV: ERRNO.EXDEV, ENOTEMPTY: ERRNO.ENOTEMPTY, EINVAL: ERRNO.EINVAL, ENOSYS: ERRNO.ENOSYS, EOPNOTSUPP: ERRNO.EOPNOTSUPP };
    if (error?.code in byCode) return byCode[error.code];
    throw moveError(error?.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "MOVE_FAILED", error?.message || "The atomic move failed", { cause: error?.code });
  }
}

const sameFileIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;

/** Remove the source of a copy-based move only while it is still exactly the object that was copied. */
async function removeCopiedSource(fsp, source, before) {
  const now = await fsp.lstat(source).catch(() => null);
  if (!now) return;
  if (!sameFileIdentity(before, now)) {
    throw moveError("SOURCE_CHANGED", "The source changed while it was being moved; it was kept and the copy was left at the destination", { source });
  }
  await fsp.unlink(source);
}

/**
 * Move one entry to an exact destination name with an explicit conflict policy.
 *
 * `refuse` is atomic against a competing writer through the shared renameat2(RENAME_NOREPLACE) publication helper for
 * files, symlinks and directories; without that primitive files fall back to link()+unlink() (still atomic no-replace) and directories fail
 * closed. `replace` is POSIX rename() and still fails truthfully for a non-empty directory or a type mismatch.
 * Across devices only a single file or symlink can be moved: it is published under a temporary name in the destination
 * folder and then put in place (publishNew, or a rename for replace), and the source is removed only if it is unchanged;
 * a directory across devices is refused with CROSS_DEVICE_DIRECTORY, never copied-and-deleted here.
 * `renames` (rename-helper.js) is for a call that moves several entries.
 */
export async function moveEntry(source, destination, { onConflict = "refuse", renameNoReplace, renames = null } = {}) {
  const fsp = fs.promises;
  if (!["refuse", "replace"].includes(onConflict)) throw moveError("INVALID_CONFLICT_POLICY", "onConflict must be refuse or replace");
  if (source === destination) throw moveError("SAME_PATH", "Source and destination are the same");
  const sourceInfo = await fsp.lstat(source).catch(() => null);
  if (!sourceInfo) throw moveError("SOURCE_MISSING", "Source path does not exist");
  if (sourceInfo.isDirectory() && destination.startsWith(`${source}${path.sep}`)) {
    throw moveError("MOVE_INTO_SELF", "A folder cannot be moved into itself");
  }
  const parentInfo = await fsp.stat(path.dirname(destination)).catch(() => null);
  if (!parentInfo?.isDirectory()) throw moveError("DESTINATION_PARENT_MISSING", "The destination folder does not exist");
  const taken = () => moveError("TARGET_EXISTS", `"${path.basename(destination)}" already exists`, { path: destination });
  const isDirectory = sourceInfo.isDirectory();

  // publish a file or symlink on the destination device under a temporary name, then put it in place
  const crossDevice = async () => {
    if (isDirectory) throw moveError("CROSS_DEVICE_DIRECTORY", "A folder cannot be moved across devices here; copy it and remove the original instead", { path: destination });
    let published = false;
    const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${crypto.randomUUID()}.part`);
    try {
      if (sourceInfo.isSymbolicLink()) await fsp.symlink(await fsp.readlink(source), temporary);
      else {
        const input = await openFile(source); // the file that was looked at, not what has its name by now
        try {
          if (!sameFileIdentity(sourceInfo, await input.stat())) throw moveError("SOURCE_CHANGED", "The source changed while it was being moved", { source });
          await fsp.copyFile(`/proc/self/fd/${input.fd}`, temporary, fs.constants.COPYFILE_EXCL);
          await syncEntry(temporary);
        } finally { await input.close(); }
      }
      if (onConflict === "replace") {
        await fsp.rename(temporary, destination);
      } else {
        try {
          await publishNew(temporary, destination);
        } catch (error) {
          if (error.code === "EEXIST") throw taken();
          throw error;
        }
        await dropTemporary(temporary);
      }
      published = true;
      await syncPublished(destination, { sure: true }); // the source is only given up for a copy that is on the disk
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      if (published) throw moveError("SOURCE_KEPT", "The copy could not be confirmed on the disk; the source was kept", { source, cause: error?.code });
      throw error;
    }
    await removeCopiedSource(fsp, source, sourceInfo);
    return { moved: true, replaced: onConflict === "replace" ? "possible" : false, crossDevice: true };
  };

  if (onConflict === "replace") {
    try {
      await fsp.rename(source, destination);
      return { moved: true, replaced: "possible", crossDevice: false };
    } catch (error) {
      if (error.code === "EXDEV") return crossDevice();
      throw error;
    }
  }

  const primitive = renameNoReplace === undefined ? defaultRenameNoReplace : renameNoReplace;
  if (primitive) {
    const errno = await primitive(source, destination, { renames });
    if (errno === 0) return { moved: true, replaced: false, crossDevice: false };
    if (errno === ERRNO.EEXIST || errno === ERRNO.ENOTEMPTY) throw taken();
    if (errno === ERRNO.ENOENT) throw moveError("SOURCE_MISSING", "Source path does not exist");
    if (errno === ERRNO.EXDEV) return crossDevice();
    if (errno !== ERRNO.EINVAL && errno !== ERRNO.ENOSYS && errno !== ERRNO.EOPNOTSUPP) {
      throw moveError("MOVE_FAILED", `The move failed (errno ${errno})`, { errno });
    }
    // the filesystem has no NOREPLACE support: fall through to the link based file path below
  }
  if (isDirectory) throw moveError("ATOMIC_MOVE_UNAVAILABLE", "No atomic no-replace rename is available for folders on this system", { path: destination });
  try {
    if (sourceInfo.isSymbolicLink()) await fsp.symlink(await fsp.readlink(source), destination);
    else await fsp.link(source, destination);
  } catch (error) {
    if (error.code === "EEXIST") throw taken();
    if (error.code === "EXDEV") return crossDevice();
    throw error;
  }
  await removeCopiedSource(fsp, source, sourceInfo);
  return { moved: true, replaced: false, crossDevice: false };
}
