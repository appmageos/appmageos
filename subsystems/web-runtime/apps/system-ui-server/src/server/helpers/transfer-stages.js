// The copies that are being written right now, kept on disk: { directory, tag, notes? } (notes: names claimed in the Trash). A copy that was cut off (power loss, restart of
// the session server, a stick pulled out) leaves its unfinished ".appmage-transfer-<tag>-<n>.part" behind; the next start, or
// the next time the stick is plugged in, removes exactly those and nothing else.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { removeStage, stageName } from "./background-file-transfer.js";
import { placeChanged, usingPlaces } from "./open-places.js";
import { approvedPlace, realPlace } from "../permissions/ApprovedPlaces.js";
import { TRASH_FILES, dropNotesWithoutItem } from "./trash-notes.js";

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const MAX = 200;
const comesAndGoes = (directory) => /^\/run\/(?:media|appmage\/cloud-drives)\//u.test(directory); // sticks and cloud drives
const TAG = /^[0-9a-f-]{36}$/u;

export class TransferStages {
  constructor(file, { log = null } = {}) { this.file = file; this.log = log; this.active = new Map(); /* tag -> names claimed in the Trash */ }

  async _read() {
    const saved = await readJsonSafe(this.file, []);
    return (Array.isArray(saved) ? saved : []).filter(item => typeof item?.directory === "string" && path.isAbsolute(item.directory) && TAG.test(item.tag || "") && Date.now() - item.at < KEEP_MS);
  }

  _update(change) {
    return withFileLock(this.file, async () => writeJsonAtomic(this.file, change(await this._read()).slice(-MAX), { mode: 0o600 }));
  }

  /** Before the first byte is written. */
  async begin(named, tag, { own = false, notes = [] } = {}) {
    this.active.set(tag, notes);
    const directory = await (own ? realPlace(named) : approvedPlace(named, "target")); // where it really is: the clean-up goes there and nowhere else
    await this._update(list => [...list, { directory, tag, at: Date.now(), ...(notes.length ? { notes } : {}) }]);
  }

  /** The copy ended; `clean` says nothing of it was left behind. */
  async end(tag, clean = true) {
    if (clean) await this._update(list => list.filter(item => item.tag !== tag));
    this.active.delete(tag);
  }

  /** Removes what interrupted copies left. A disk that is not there now is tried again another time. */
  async clean() {
    const settled = new Set();
    for (const { directory, tag, notes } of await this._read()) {
      if (this.active.has(tag)) continue;
      try {
        const left = await usingPlaces(async places => {
          const folder = await places.ownFolder(directory);
          if (folder.real !== directory) throw placeChanged();
          const names = (await readdir(`${folder.at}/.`)).filter(name => name.startsWith(stageName(tag, "")));
          for (const name of names) {
            const error = await removeStage(`${folder.at}/${name}`);
            if (error) throw error;
          }
          return names;
        });
        const claimed = Array.isArray(notes) ? notes.filter(name => typeof name === "string" && name && path.basename(name) === name) : [];
        const claimedNow = new Set([...this.active.values()].flat()); // a copy that runs has the note first and its item later
        if (directory.endsWith(`/${TRASH_FILES}`)) await dropNotesWithoutItem(directory, claimed.filter(name => !claimedNow.has(name)));
        // There a folder can be there without its disk, so finding nothing there proves nothing.
        if (left.length || !comesAndGoes(directory)) settled.add(tag);
      } catch (error) {
        if (error?.code === "ENOENT" && !comesAndGoes(directory)) settled.add(tag);
        else if (error?.code !== "ENOENT") this.log?.warn?.("An interrupted copy could not be cleaned up yet", { code: error?.code });
      }
    }
    if (settled.size) await this._update(list => list.filter(item => !settled.has(item.tag)));
    return settled.size;
  }
}
