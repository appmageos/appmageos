// A settings file that can't be read is about to be replaced: a copy is kept first. This is the one place that does it.
// The copies are in a protected folder of their own ("settings-unread" in user-data-paths.js), never beside the original:
// a rule for one file, such as the one for the person's notes on the desktop, does not cover a copy with another name.
import path from "node:path";
import { chmod, copyFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { protectedStore } from "./user-data-paths.js";

const KEPT = 3;

/**
 * Keeps a copy of `file` and returns its path; throws when that can't be done (then nothing may be written over the file).
 * @param {string} file  a file of the settings folder
 * @param {{ own?: (path: string) => void, now?: () => number }} [options]  own: gives what was made to its person
 */
export async function keepUnreadable(file, { own = () => {}, now = Date.now } = {}) {
  const folder = path.join(path.dirname(file), path.basename(protectedStore("settings-unread"))), name = path.basename(file);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  own(folder);
  const kept = path.join(folder, `${name}.${String(now()).padStart(15, "0")}`);
  // A file without the right to read it can still be moved; the folder alone protects it then.
  await copyFile(file, kept).then(() => chmod(kept, 0o600), async () => { await rename(file, kept); await chmod(kept, 0o600).catch(() => {}); });
  own(kept);
  const copies = (await readdir(folder)).filter((entry) => entry.startsWith(`${name}.`) && /^\d{15}$/u.test(entry.slice(name.length + 1))).sort();
  for (const old of copies.slice(0, -KEPT)) await rm(path.join(folder, old), { force: true });
  return kept;
}
