// Moving one path to the person's Trash (freedesktop layout), shared by Files and the capture
// tools so a delete there can be undone from the Trash too.
import path from "node:path";
import { constants } from "node:fs";
import { access, writeFile, lstat, stat, unlink } from "node:fs/promises";
import { moveEntry } from "./move-entry.js";
import { usingPlaces } from "./open-places.js";
import { withRenames } from "./rename-helper.js";
import { dropNotesWithoutItem } from "./trash-notes.js";

/**
 * @param {string} home the person's home folder
 * @param {string} resolved an absolute path already checked to be theirs
 * @param {{named?: boolean, renameNoReplace?: Function|null, copyAcrossDevices?: boolean}} [options] named: the caller named the path in
 *   the running call, so it must be one the permission gate approved; renameNoReplace is passed to
 *   moveEntry (tests without the helper binary); copyAcrossDevices lets a folder on another device than the
 *   home (the session's XDG_DATA_HOME on its own volume) reach the Trash by a checked copy, then removal of the original; transfer: options of that copy (tests)
 * @returns {Promise<{path: string, trashed: boolean, trashName?: string, code?: string, message?: string}>}
 */
export async function moveToTrash(home, resolved, options = {}) {
  return usingPlaces((places) => trash(places, home, resolved, options));
}

const MOVED = new Set(["moved", "moved-not-confirmed", "copied-source-kept", "copied-source-partially-removed"]);

/**
 * Claims a free name in the Trash for one item, with the note of where it came from. { name, target } or
 * { code } when it cannot go there.
 */
async function claim(places, home, resolved, named) {
  const trashFilesDir = path.join(home, ".local/share/Trash/files");
  const files = await places.ownFolder(trashFilesDir, { make: {} });
  const infos = await places.ownFolder(path.join(home, ".local/share/Trash/info"), { make: {} });
  const from = await (named ? places.entry(resolved) : places.ownEntry(resolved)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!from || !(await lstat(from.at).catch(() => null))) return { code: "SOURCE_MISSING" };
  if ([resolved, from.real].some((file) => file === trashFilesDir || file.startsWith(`${trashFilesDir}${path.sep}`) || file.startsWith(`${files.real}${path.sep}`))) return { code: "ALREADY_IN_TRASH" };

  // the name is claimed atomically through its .trashinfo (open wx)
  const base = path.basename(resolved), ext = path.extname(base), stem = path.basename(base, ext);
  const note = `[Trash Info]\nPath=${resolved.split("/").map(encodeURIComponent).join("/")}\nDeletionDate=${new Date().toISOString().split(".")[0]}\n`;
  for (let name = base, counter = 1; ; name = `${stem}.${counter}${ext}`, counter += 1) {
    const infoPath = `${infos.at}/${name}.trashinfo`;
    try { await writeFile(infoPath, note, { encoding: "utf8", flag: "wx" }); } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    if (await lstat(`${files.at}/${name}`).catch(() => null)) { await unlink(infoPath).catch(() => {}); continue; }
    return { name, from, target: `${files.at}/${name}`, folder: trashFilesDir };
  }
}

async function trash(places, home, resolved, { named = false, copyAcrossDevices = false, transfer = {}, ...moveOptions }) {
  const claimed = await claim(places, home, resolved, named);
  if (claimed.code) return { path: resolved, trashed: false, code: claimed.code };
  const { name, from, target, folder } = claimed;
  try {
    try {
      await moveEntry(from.at, target, { onConflict: "refuse", ...moveOptions });
    } catch (error) {
      if (error.code !== "CROSS_DEVICE_DIRECTORY" || !copyAcrossDevices) throw error;
      const { transferEntries } = await import("./background-file-transfer.js"), { publishEntry } = await import("./file-entry-publication.js");
      const { results: [result] } = await transferEntries({ sources: [from.real], names: new Map([[from.real, name]]), destinationDirectory: folder, ownDestination: true, move: true, publish: publishEntry, ...transfer });
      if (result.state !== "moved") throw Object.assign(new Error(result.message || "The folder could not be moved"), { code: result.code, inTrash: MOVED.has(result.state) });
    }
    return { path: resolved, trashed: true, trashName: name };
  } catch (error) {
    // A complete copy stays in the Trash with its note, also when the original could not be (wholly) removed.
    if (!error.inTrash && error.code !== "SOURCE_KEPT") await dropNotesWithoutItem(folder, [name]).catch(() => {});
    return { path: resolved, trashed: false, code: error.code || "TRASH_FAILED", message: error.message };
  }
}

/**
 * Moves items to the Trash. What is on the Trash's own disk goes at once. The rest has to be copied, which can take long: it
 * goes on as one background task (progress, cancel, checked before the original is removed), and its answer is `pending`.
 */
export async function trashAll(home, paths, { named = false, taskRunner, ...options } = {}) {
  const results = [], waiting = new Map(), filesFolder = path.join(home, ".local/share/Trash/files");
  // Notes whose item did not come. An item that is in the Trash keeps its note, whatever the answer of the copy was.
  const dropMissing = async (list) => {
    const there = new Set(list.filter((item) => MOVED.has(item.state)).map((item) => item.source));
    await dropNotesWithoutItem(filesFolder, [...waiting].filter(([source]) => !there.has(source)).map(([, name]) => name));
  };
  try { return await trashEach(); }
  catch (error) { await dropMissing([]).catch(() => {}); throw error; } // a later item failed, or the task did not start

  async function trashEach() {
    await usingPlaces((places) => withRenames(places, async (renames) => {
      // All folders are opened first: the helper for the renames gets them with its start.
      for (const resolved of paths) await (named ? places.entry(resolved) : places.ownEntry(resolved)).catch(() => {}); // told below, at its item
      for (const resolved of paths) {
        const later = await (async () => {
          const from = await (named ? places.entry(resolved) : places.ownEntry(resolved)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
          const files = await places.ownFolder(filesFolder, { make: {} });
          const info = from && await lstat(from.at).catch(() => null);
          if (!info || info.dev === (await stat(files.at)).dev) return null;
          try { await access(from.folder, constants.W_OK); } catch (error) { return { code: error.code }; } // nothing is copied that could not be removed
          return claim(places, home, resolved, named);
        })();
        if (!later) results.push(await trash(places, home, resolved, { named, renames, ...options }));
        else if (later.code) results.push({ path: resolved, trashed: false, code: later.code });
        else { waiting.set(resolved, later.name); results.push({ path: resolved, trashed: false, pending: true, trashName: later.name }); }
      }
    }));
    if (!waiting.size) return { results };
    const { taskId } = await taskRunner.runCopyOrMoveTask([...waiting.keys()], filesFolder, true, { names: waiting, ownDestination: true, onResults: dropMissing, ...options.transfer });
    for (const item of results) if (item.pending) item.taskId = taskId;
    return { results, taskId };
  }
}
