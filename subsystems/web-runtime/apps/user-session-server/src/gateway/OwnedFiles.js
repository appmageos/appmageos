// Files a session serves from the tree of its account (its data home: chat media, Experience
// projects, installed apps' state). Review 2026-12-16: a plain open there follows a link the account
// planted (to /etc/shadow, say) and blocks on a FIFO. Every such read goes through here: the path
// resolves inside the given root, the final open never follows a link and never blocks, and the
// opened file must be a regular file owned by that account, checked on the open descriptor itself,
// so a swap between the checks can only ever reach the account's own files.
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";

const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function inside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

/** {handle, info, path} for a regular file of `uid` inside `root`, or null. The caller closes it. */
export async function openOwnedFile(root, relative, uid) {
  const owner = Number(uid);
  if (!Number.isSafeInteger(owner)) return null;
  let canonicalRoot, canonical;
  try {
    canonicalRoot = await realpath(root);
    canonical = await realpath(resolve(root, relative));
  } catch {
    return null;
  }
  if (!inside(canonicalRoot, canonical)) return null;
  let handle;
  try {
    handle = await open(canonical, FLAGS);
  } catch {
    return null;
  }
  const info = await handle.stat().catch(() => null);
  if (!info || !info.isFile() || info.uid !== owner) {
    await handle.close().catch(() => {});
    return null;
  }
  return { handle, info, path: canonical };
}

/** The text of a small regular file of `uid` inside `root`, or null. */
export async function readOwnedText(root, relative, uid, limit = 1024 * 1024) {
  const file = await openOwnedFile(root, relative, uid);
  if (!file) return null;
  try {
    if (file.info.size > limit) return null;
    return await file.handle.readFile({ encoding: "utf8" });
  } finally {
    await file.handle.close().catch(() => {});
  }
}

/** A response body that reads the already-opened descriptor and closes it at the end. */
export function ownedFileBody(file) {
  const stream = file.handle.createReadStream({ autoClose: true, start: 0 });
  return stream;
}
