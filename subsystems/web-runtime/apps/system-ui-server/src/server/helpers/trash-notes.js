// The note beside an item in the Trash (freedesktop .trashinfo): where the item came from. It is written before the item
// arrives, so a note can be left without its item. It goes only when the item is surely not there: a note that is removed
// while its item is in the Trash takes away the way back.
import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { usingPlaces } from "./open-places.js";

export const TRASH_FILES = path.join(".local", "share", "Trash", "files");

/** What a note says: the path the item had, as written ("" when it names none). */
function readNote(text) {
  const line = String(text).split("\n").find((each) => each.startsWith("Path="));
  const from = line ? line.slice(5).trim() : "";
  try { return decodeURIComponent(from); } catch { return from; } // keep the literal path
}

/**
 * Where the entry `name` of a Trash goes back to: { hadNote, place }. Without a note that is the home folder; a note
 * that can't be used gives no place (null), never another one. The restore and the permission gate both ask here.
 */
export async function wayBack(infoFolder, name, home) {
  const text = await readFile(path.join(infoFolder, `${name}.trashinfo`), "utf8").catch((error) => (error.code === "ENOENT" ? null : ""));
  if (text === null) return { hadNote: false, place: path.join(home, name) };
  const from = readNote(text);
  return { hadNote: true, place: path.isAbsolute(from) ? from : null };
}

/** Removes the notes of `names` that have no item in this Trash (`filesFolder` is its "files" folder). */
export async function dropNotesWithoutItem(filesFolder, names) {
  if (!names.length) return;
  await usingPlaces(async (places) => {
    const files = await places.ownFolder(filesFolder);
    const infos = await places.ownFolder(path.join(path.dirname(filesFolder), "info"));
    for (const name of names) {
      const missing = await lstat(`${files.at}/${name}`).then(() => false, (error) => error.code === "ENOENT");
      if (missing) await unlink(`${infos.at}/${name}.trashinfo`).catch(() => {});
    }
  });
}
