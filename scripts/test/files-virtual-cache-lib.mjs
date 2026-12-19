// Exact-identity access to the Files virtual archive preview cache for the installed live script (TASK-454).
// The cache folder of a fixture is DERIVED from the documented identity (archive path, dev, ino, size, mtime_ns, ctime_ns and
// entry index); no other cache folder is ever listed, read or removed, and identical bytes elsewhere prove nothing.
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

const realIo = { lstat: fsp.lstat, readdir: fsp.readdir, readFile: fsp.readFile, rm: fsp.rm };

export const cacheKeyOf = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

/** `info` is fs.stat(archive, { bigint: true }) of the archive the Files service listed. */
export function cacheFolderFor(cacheRoot, archivePath, info, index) {
  const name = createHash("sha256").update(`${archivePath}\0${cacheKeyOf(info)}\0${index}`).digest("hex").slice(0, 32);
  return path.join(cacheRoot, name);
}

const fail = message => Object.assign(new Error(message), { code: "FIXTURE_CACHE_UNEXPECTED" });

/**
 * Inspect exactly one derived folder. Returns { exists: false } when it is absent (ENOENT only); any other error, wrong
 * owner/mode/type, extra member or different bytes throws, so a mismatch is never treated as "not there".
 */
export async function inspectFixtureCache({ cacheRoot, archivePath, archiveInfo, index, uid, expected, memberName = "member.txt", io = realIo }) {
  const folder = cacheFolderFor(cacheRoot, archivePath, archiveInfo, index);
  let info;
  try { info = await io.lstat(folder); } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, folder };
    throw error;
  }
  if (path.dirname(folder) !== cacheRoot) throw fail("fixture cache folder is outside the cache root");
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail("fixture cache folder is not a plain directory");
  if (info.uid !== Number(uid)) throw fail("fixture cache folder belongs to another user");
  if ((info.mode & 0o777) !== 0o700) throw fail("fixture cache folder is not 0700");
  const members = await io.readdir(folder);
  if (members.length !== 1 || members[0] !== memberName) throw fail(`fixture cache folder holds unexpected members: ${members.join(",")}`);
  const memberPath = path.join(folder, memberName);
  const member = await io.lstat(memberPath);
  if (!member.isFile() || member.isSymbolicLink() || member.uid !== Number(uid) || (member.mode & 0o777) !== 0o600 || member.nlink !== 1) {
    throw fail("fixture cache member is not a private regular file of the session user");
  }
  const bytes = await io.readFile(memberPath);
  if (expected !== undefined && !Buffer.from(expected).equals(bytes)) throw fail("fixture cache member has different bytes than the archive entry");
  return { exists: true, folder, bytes };
}

/** Remove only a folder that inspectFixtureCache just verified (re-derived and re-checked here). */
export async function removeFixtureCache(args) {
  const verified = await inspectFixtureCache(args);
  if (!verified.exists) return false;
  await (args.io || realIo).rm(verified.folder, { recursive: true, force: false });
  return true;
}
