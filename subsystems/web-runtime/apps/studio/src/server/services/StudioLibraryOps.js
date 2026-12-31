// What a person does with a whole video: duplicate it, move it to the Trash, move one finished render there. Nothing
// is erased (the Trash gives it back), nothing is replaced, and a duplicate appears in the library only once it is whole.
import path from "node:path";
import { constants } from "node:fs";
import { copyFile, readdir, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { ensureDir, freeSpaceAt, moveToTrash, withFileLock } from "@appmage/app-sdk/server";
import { StudioDocument } from "../engine/StudioDocument.js";

// Made again from the document, or its own past: not part of a duplicate.
const LEFT_OUT = new Set(["renders", "history", "events", ".studio.lock"]);

const fail = (code, message) => Object.assign(new Error(message), { code });

async function filesOf(dir, rel = "") {
  const out = [];
  for (const entry of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const at = path.join(rel, entry.name);
    if (!rel && LEFT_OUT.has(entry.name)) continue;
    if (entry.isDirectory()) out.push(...await filesOf(dir, at));
    else if (entry.isFile() && !entry.name.endsWith(".part")) out.push({ rel: at, bytes: (await stat(path.join(dir, at))).size });
  }
  return out;
}

/** Copy the document `doc` to `target` with a new id and title; its renders and history stay with the original. */
export async function duplicateDocument(doc, target, { id, title, actor, signal, onProgress, free = async dir => (await freeSpaceAt(dir)).availableBytes } = {}) {
  if (await stat(target).catch(() => null)) throw fail("STUDIO_EXISTS", `a video with the id '${id}' already exists`);
  const part = path.join(path.dirname(target), `.duplicate-${randomUUID()}`); // not .amstudio: never listed
  try {
    // the layers of one moment: an edit in another window waits for this read, and its media is only ever added
    const state = await withFileLock(doc.lockPath, () => doc.read());
    const files = await filesOf(doc.dir);
    const total = files.reduce((sum, f) => sum + f.bytes, 0);
    if (await free(path.dirname(target)) < total) throw fail("ENOSPC", "no space");
    await ensureDir(part);
    for (const sub of ["media", "compositions", "renders", "history", "events"]) await ensureDir(path.join(part, sub));
    let copied = 0;
    for (const file of files) {
      if (signal?.aborted) throw fail("CANCELLED", "cancelled; no copy was made");
      await ensureDir(path.dirname(path.join(part, file.rel)));
      await copyFile(path.join(doc.dir, file.rel), path.join(part, file.rel), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      copied += file.bytes;
      onProgress?.({ copied, total });
    }
    const copy = new StudioDocument(part);
    const now = new Date().toISOString();
    Object.assign(state.document, { id, title, createdAt: now, updatedAt: now });
    await copy._writeState(state);
    await copy._appendHistory({ actor: actor ?? "unknown", action: "create", note: `duplicate of ${path.basename(doc.dir, ".amstudio")}` }, state);
    if (signal?.aborted) throw fail("CANCELLED", "cancelled; no copy was made");
    try { await rename(part, target); } catch (err) {
      throw ["EEXIST", "ENOTEMPTY"].includes(err.code) ? fail("STUDIO_EXISTS", `a video with the id '${id}' already exists`) : err;
    }
    return { project: id, title };
  } catch (err) {
    await rm(part, { recursive: true, force: true }).catch(() => {});
    if (["ENOSPC", "EDQUOT"].includes(err.code)) throw fail("STUDIO_DISK_FULL", "there is not enough free space for a copy of this video");
    if (["EACCES", "EPERM"].includes(err.code)) throw fail("STUDIO_FILE_UNREADABLE", "no permission to read this video, or to write into the videos folder");
    throw err;
  }
}

/** Move one path of the person's to their Trash; throws when it did not go there, and then it is still where it was. */
export async function toTrash(home, target, options = {}) {
  let moved;
  try { moved = await moveToTrash(home, target, { copyAcrossDevices: true, ...options }); } catch (err) { moved = { trashed: false, code: err.code, message: err.message }; }
  if (!moved.trashed) throw Object.assign(fail("STUDIO_NOT_TRASHED", `it could not be moved to the Trash and is still there: ${path.basename(target)}`), { details: { cause: moved.code ?? null } });
  return moved.trashName;
}
