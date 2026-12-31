// Files and folders that a call names, held open while it works on them.
//
// A path is looked up again from the top every time it is used, so a folder swapped for a link in between leads somewhere
// else. An open folder stays the same folder. Each folder is opened once, must be the one the permission gate approved
// (permissions/ApprovedPlaces.js), and everything after that goes through `at`: a path that starts at the open folder
// ("/proc/self/fd/N/name"). Only the last name in it is looked up, so it is opened without following a link.
//
//   await usingPlaces(async (places) => {
//     const file = await places.target(resolved);         // what the path leads to
//     const handle = await openFile(file.at);             // a regular file, never through a link
//   });
//
// `at` is for this process. A program that is started gets the open folders with its arguments: `forChild`.
// Show people `path`, never `at`.
import { randomUUID } from "node:crypto";
import fs, { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pathOf } from "../permissions/DeclaredPaths.js";
import { fileSystemType } from "./storage-space.js";
import { alsoApproved, approvedPlace, forAnApp, realEntry, realPlace } from "../permissions/ApprovedPlaces.js";

const fsp = fs.promises;
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
const O_PATH = 0o10000000; // a handle to go through, which needs no right to list the folder; not in fs.constants
const VIEW = /^\/proc\/self\/fd\/(\d+)(?=\/|$)/u;
const MOST_LEVELS = 256; // one handle is open per level

export const placeChanged = (extra = {}) => Object.assign(new Error("The folder was changed while it was being used"), { code: "PLACE_CHANGED", ...extra });
const isLink = (error) => error?.code === "ELOOP" || error?.code === "ENOTDIR";
const viewOf = (handle) => `/proc/self/fd/${handle.fd}`;

/** Opens one folder, which must be at exactly this real place. */
async function openAt(real) {
  const handle = await fsp.open(real, O_PATH | O_DIRECTORY | O_NOFOLLOW).catch((error) => { throw error.code === "ELOOP" ? placeChanged() : error; });
  try {
    if ((await fsp.readlink(viewOf(handle))) !== real) throw placeChanged();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** Opens a folder inside an open one, never through a link. */
export async function openInside(view, name) {
  return fsp.open(`${view}/${name}`, O_PATH | O_DIRECTORY | O_NOFOLLOW).catch((error) => { throw isLink(error) ? placeChanged() : error; });
}

/** File systems (FAT, exFAT, FUSE) that give an entry another number when it is looked up again after a while. */
const NUMBERS_CHANGE = new Set([0x4d44, 0x2011bab0, 0x65735546]);
/** Says for each entry (its lstat, and a path to it or its folder) its inode number, or null where that says nothing. */
export function inodeNumbers() {
  const kept = new Map(); // device -> whether its numbers stay
  return async ({ dev, ino }, at) => {
    if (!kept.has(dev)) {
      const type = await fileSystemType(at, { statfs: fsp.statfs });
      if (!type) return ino;   // not known now: compared, and asked again for the next entry
      kept.set(dev, !NUMBERS_CHANGE.has(type));
    }
    return kept.get(dev) ? ino : null;
  };
}

export class OpenPlaces {
  #handles = new Map(); // real folder -> its handle, or the opening of it
  #kept = [];

  async #folder(real, make) {
    if (!this.#handles.has(real)) {
      const opening = this.#open(real, make);
      this.#handles.set(real, opening);
      opening.catch(() => { if (this.#handles.get(real) === opening) this.#handles.delete(real); });
    }
    return viewOf(await this.#handles.get(real));
  }

  async #open(real, make) {
    try { return await openAt(real); } catch (error) { if (!make || error.code !== "ENOENT" || real === "/") throw error; }
    const parent = await this.#folder(path.dirname(real), make);
    await fsp.mkdir(`${parent}/${path.basename(real)}`, { mode: make.mode ?? 0o777 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
    return openInside(parent, path.basename(real));
  }

  /** A folder to list, watch or put things in. `make` creates what is missing of it: { mode }. */
  async folder(file, { make = null } = {}) {
    const real = await approvedPlace(file, "target");
    return { path: file, real, at: await this.#folder(real, make) };
  }

  /** A folder that the system chose, not the caller (the Trash): it needs no approval. */
  async ownFolder(file, { make = null } = {}) {
    const real = await realPlace(file);
    return { path: file, real, at: await this.#folder(real, make) };
  }

  /** The same for an entry. */
  async ownEntry(file, options) { return this.#leaf(file, await realEntry(file), options); }

  /** The entry itself, to rename, delete or copy: a link is the link. */
  async entry(file, options) { return this.#leaf(file, await approvedPlace(file, "entry"), options); }

  /** The file a path leads to, to read or write. */
  async target(file, { inside = null, ...options } = {}) { return this.#leaf(file, await approvedPlace(file, "target", { inside }), options); }

  async #leaf(file, real, { make = null } = {}) {
    if (real === "/") return { path: file, real, name: "", folder: "/", at: "/" };
    const folder = await this.#folder(path.dirname(real), make), name = path.basename(real);
    return { path: file, real, name, folder, at: `${folder}/${name}` };
  }

  /** The file a path leads to, open for reading: `at` is the file itself, whatever has its name now. */
  async file(file, options) {
    const place = await this.target(file, options);
    const handle = await openFile(place.at);
    this.#kept.push(handle);
    return { ...place, handle, at: viewOf(handle) };
  }

  /** What is there now, a file or a folder, without the right to read it. A link there is refused, except for `linkIsFine`. */
  async pin(at, { linkIsFine = false } = {}) {
    const handle = await fsp.open(at, O_PATH | O_NOFOLLOW);
    this.#kept.push(handle);
    if (!linkIsFine && (await handle.stat()).isSymbolicLink()) throw placeChanged();
    return { handle, at: viewOf(handle) };
  }

  /** What stays open until `close`, as the starts of the `at` paths. */
  async openViews() { return [...(await Promise.allSettled(this.#handles.values())).flatMap(({ value }) => (value ? [value] : [])), ...this.#kept].map(viewOf); }

  async close() {
    const all = [...this.#handles.values(), ...this.#kept.splice(0).map(async (handle) => handle)];
    this.#handles.clear();
    for (const opening of all) await opening.then((handle) => handle.close(), () => {});
  }
}

/** Runs `work` with places that are closed when it has ended. */
export async function usingPlaces(work) {
  const places = new OpenPlaces();
  try { return await work(places); } finally { await places.close(); }
}

/**
 * For a file that is not read now but given on by its name (to the app that opens it, the clipboard, a playlist): its real
 * place, if that is still what the gate approved. A link that is swapped later on the way that the caller named has no effect.
 * What is given on is still a name: it does not hold for a folder of the real place that is swapped after this check, nor for
 * an archive that is. So this is only for what the caller does not get back; what is sent or kept is read here instead.
 * For a caller that needs no approval, and for a web address, the value stays as it is.
 */
export async function handedOn(file) {
  const name = forAnApp() && typeof file === "string" ? pathOf(file) : null; // null: a web address
  if (name === null || !/^(?:\/|~\/)/u.test(name)) return file;
  const named = name.startsWith("~/") ? path.join(process.env.HOME || os.homedir(), name.slice(2)) : name;
  return usingPlaces(async (places) => {
    const place = await places.target(named).catch(async (error) => {
      if (error.code !== "ENOTDIR") throw error;
      const real = await approvedPlace(named, "target"); // a file inside an archive
      if ((await realPlace(real)) !== real) throw placeChanged(); // or a folder on the way became a link
      return { real };
    });
    const info = place.at && await fsp.lstat(place.at).catch((error) => { if (error.code !== "ENOENT") throw error; });
    if (info?.isSymbolicLink()) throw placeChanged();
    alsoApproved(place.real);
    return name === file ? place.real : pathToFileURL(place.real).href;
  });
}

/** Opens a regular file without following a link in its last part; a pipe there does not hold us. The caller closes it. */
export async function openFile(at, flags = O_RDONLY, mode = 0o666) {
  const handle = await fsp.open(at, flags | O_NOFOLLOW | O_NONBLOCK, mode).catch((error) => { throw error.code === "ELOOP" ? placeChanged() : error; });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw Object.assign(new Error(info.isDirectory() ? "This is a folder, not a file" : "This is not a regular file"), { code: info.isDirectory() ? "EISDIR" : "NOT_A_REGULAR_FILE" });
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** What to start a program with, so that paths from open folders work in it: { args, stdio } (stdio goes behind 0, 1, 2).
 * An argument with something before the path is { before, at }. */
export function forChild(args) {
  const stdio = [];
  const given = (value) => String(value).replace(VIEW, (_all, number) => {
    let index = stdio.indexOf(Number(number));
    if (index < 0) index = stdio.push(Number(number)) - 1;
    return `/proc/self/fd/${3 + index}`;
  });
  return { stdio, args: args.map((value) => (typeof value === "object" ? value.before + given(value.at) : given(value))) };
}

/**
 * The entries of one tree, reached through open folders. Every folder on the way is opened without following a link and must
 * be the one that was noted with `plan`: the one that was looked at (a source), or the one that we made (a copy in progress).
 */
export class FolderTree {
  /** `root`: a path to the tree's top entry, best one from OpenPlaces. `changed` makes the error for a swapped folder;
   * `setMode(folder, mode)` sets the mode of a folder that was made. Close it when done. */
  constructor(root, manifest = [], { changed = placeChanged, setMode = fsp.chmod } = {}) {
    this.root = root;
    this.setMode = setMode;
    this.changed = changed;
    this.folders = new Map();
    this.numbers = inodeNumbers();
    this.open = []; // the folders from the root's own parent down to the last one used
    for (const entry of manifest) this.plan(entry);
  }

  plan(entry) { if (entry.kind === "directory") this.folders.set(entry.relative, entry); }

  /** A path for the entry itself that no swapped folder can redirect. Valid until the next call. */
  async at(relative) {
    const names = this.#names(relative);
    return `${viewOf(await this.#folder(names.slice(0, -1)))}/${names.at(-1)}`;
  }

  /** A folder of the tree itself, open. Valid until the next call. */
  async folder(relative) { return viewOf(await this.#folder(this.#names(relative))); }

  async list(relative) { return fsp.readdir(`${await this.folder(relative)}/.`); }

  /** Makes a folder and notes it. It gets its `mode` when it is left (or with `finish`), so that it can be filled first. */
  async make(relative, mode = 0o700) {
    await fsp.mkdir(await this.at(relative), { mode: 0o700 });
    const at = await this.folder(relative), info = await fsp.stat(at);
    this.plan({ relative, kind: "directory", dev: info.dev, ino: await this.numbers(info, at) });
    this.open.at(-1).mode = mode;
  }

  /** Leaves all folders. */
  async finish() { while (this.open.length) await this.#leave(); }

  /** After a failure: the folders that were made stay open to their owner. */
  async close() { while (this.open.length) await this.open.pop().handle.close(); }

  async #leave() {
    const { handle, mode } = this.open.pop();
    try { if (mode !== undefined) await this.setMode(viewOf(handle), mode); } finally { await handle.close(); }
  }

  #names(relative) { return [path.basename(this.root), ...(relative ? relative.split(path.sep) : [])]; }

  async #folder(names) {
    if (names.length > MOST_LEVELS) throw Object.assign(new Error("The folders are nested too deeply"), { code: "TOO_DEEP" });
    if (!this.open.length) this.open.push({ name: null, handle: await fsp.open(path.dirname(this.root), O_PATH | O_DIRECTORY) });
    let same = 0;
    while (same < names.length && this.open[same + 1]?.name === names[same]) same += 1;
    while (this.open.length > same + 1) await this.#leave();
    for (let index = same; index < names.length; index += 1) {
      const relative = names.slice(1, index + 1).join(path.sep);
      const handle = await openInside(viewOf(this.open.at(-1).handle), names[index]).catch((error) => { throw ["ENOENT", "PLACE_CHANGED"].includes(error.code) ? this.changed({ relative }) : error; });
      this.open.push({ name: names[index], handle });
      const planned = this.folders.get(relative), now = await handle.stat();
      // (ino is null where inode numbers do not stay)
      if (planned && (planned.dev !== now.dev || (planned.ino !== null && planned.ino !== now.ino))) { await this.open.pop().handle.close(); throw this.changed({ relative }); }
    }
    return this.open.at(-1).handle;
  }
}

const inFolder = (view, name) => Buffer.concat([Buffer.from(`${view}/`), name]); // names as they are, also those that are no valid text

/**
 * Deletes an entry with everything in it. A link is deleted, never followed, also when it appears while this runs. A folder
 * closed to its owner is opened up first when `force`. A missing entry is no error. Folders below `levels` are first moved to
 * the top of the tree, so that any depth works with a limited number of open handles. (After a failure one may be left there,
 * ".appmage-removing-…", in what was to be deleted; the next deletion takes it along.)
 */
export async function removeTree(at, { force = false, levels = MOST_LEVELS } = {}) {
  const gone = (error) => { if (error.code !== "ENOENT") throw error; };
  const deeper = []; // names in the top folder
  let top = null;
  const remove = async (view, name, level) => {
    const place = inFolder(view, name), info = await fsp.lstat(place).catch(gone);
    if (!info) return;
    if (!info.isDirectory()) { await fsp.unlink(place).catch(gone); return; }
    const handle = await fsp.open(place, O_PATH | O_DIRECTORY | O_NOFOLLOW).catch((error) => { throw isLink(error) ? placeChanged() : error; });
    try {
      const inside = viewOf(handle), now = await handle.stat();
      if (now.dev !== info.dev) throw placeChanged();
      if (force && (now.mode & 0o700) !== 0o700) await fsp.chmod(inside, 0o700);
      if (top && level >= levels) {
        const moved = Buffer.from(`.appmage-removing-${randomUUID()}`);
        await fsp.rename(place, inFolder(top, moved));
        deeper.push(moved);
        return;
      }
      top ??= inside;
      for (const item of await fsp.readdir(`${inside}/.`, { encoding: "buffer" })) await remove(inside, Buffer.from(item), level + 1);
      while (inside === top && deeper.length) await remove(top, deeper.pop(), 1);
    } finally { await handle.close(); }
    await fsp.rmdir(place).catch(gone);
  };
  const parent = await fsp.open(path.dirname(at), O_PATH | O_DIRECTORY);
  try { await remove(viewOf(parent), Buffer.from(path.basename(at)), 0); } finally { await parent.close(); }
}
