import { access, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const ASIDE = ".replaced";
const busy = new Set();
const exists = (file) => access(file).then(() => true, () => false);
const absent = (error) => { if (error.code !== "ENOENT") throw error; return false; };

/**
 * Put the finished folder STAGING in the place of TARGET (null: only take TARGET away), then run COMMIT, which makes the
 * change count (writing the manifest that names the files). What was there is moved aside and only deleted after that: if
 * anything fails it is put back, and if the computer stops half way recoverFolders() finds it.
 */
export async function replaceFolder(target, staging, commit = async () => {}) {
  if (busy.has(target)) throw Object.assign(new Error("This is being installed already."), { code: "BUSY" });
  busy.add(target);
  const aside = target + ASIDE;
  try {
    // Left by an earlier one that was cut off and that nobody has read since.
    if (await exists(aside)) await settle(target, () => true);
    const moved = await rename(target, aside).then(() => true, absent);
    try {
      if (staging) await rename(staging, target);
      const result = await commit();
      if (moved) await rm(aside, { recursive: true, force: true }).catch(() => {});   // the next reader deletes it
      return result;
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      if (moved) await rename(aside, target);
      throw error;
    }
  } finally { busy.delete(target); }
}

async function settle(target, complete) {
  const aside = target + ASIDE;
  if (await exists(target) && await complete(target)) return rm(aside, { recursive: true, force: true });
  await rm(target, { recursive: true, force: true });
  return rename(aside, target);
}

/** Before the folders in ROOT are read: undo a replacement that was cut off, unless COMPLETE(folder) says the new one is whole. */
export async function recoverFolders(root, complete = () => true) {
  for (const name of await readdir(root).catch(() => [])) {
    const target = path.join(root, name.slice(0, -ASIDE.length));
    if (!name.endsWith(ASIDE) || busy.has(target)) continue;
    await settle(target, complete);
  }
}

/** Names that a replacement uses while it runs; they are not installed content. */
export const isPassing = (name) => name.endsWith(ASIDE) || name.endsWith(".installing") || name.endsWith(".part");
