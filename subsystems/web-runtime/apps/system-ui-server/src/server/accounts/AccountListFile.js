import path from "node:path";
import fs from "node:fs/promises";
import { protectedStore } from "../helpers/user-data-paths.js";

const FOLDER = path.basename(protectedStore("online-accounts-unread")), SETTLED = ".settled";

/** What one stored list says. `closed`: an account that is missing in it was removed, because it was read whole. */
function understood(stored) {
  const list = Array.isArray(stored) ? stored : stored?.accounts ?? [];
  if (!Array.isArray(list)) return { read: false, accounts: [], removed: [], closed: false };
  const accounts = list.filter((item) => item?.id);
  return {
    read: accounts.length === list.length, accounts, incomplete: stored?.incomplete === true,
    removed: Array.isArray(stored?.removed) ? stored.removed : [],
    // Versions before `removed` did not write removals down; what is missing in their list was removed.
    closed: stored !== null && (!Array.isArray(stored?.removed) || stored.missingRemoved === true)
  };
}

/**
 * The stored list of online accounts, and the lists that could not be read. Such a list is moved to a folder beside it before
 * a new one is written, and is tried again at every start. While one is there the list is not whole.
 */
export class AccountListFile {
  /** @param {{ file: string|null, readMain: () => Promise<any>, log?: object }} deps file: where the list is, null when it is no file here;
   *   readLoose: takes what can be had of a list that readMain refuses */
  constructor({ file, readMain, readLoose = async () => null, log = null }) { Object.assign(this, { file, readMain, readLoose, log, folder: file ? path.join(path.dirname(file), FOLDER) : null }); }

  async _kept() {
    if (!this.folder) return [];
    const names = await fs.readdir(this.folder).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    return names.filter((name) => name.endsWith(".json")).sort().reverse().map((name) => path.join(this.folder, name));
  }

  /** `whole`: every account there ever was is in `accounts`, or was removed. `lists` has the newest first. */
  async read() {
    const main = await this.readMain().then(understood, async (error) => {
      this.log?.warn?.("The list of online accounts could not be read", { code: error?.code, error: error?.message });
      return { ...understood(await this.readLoose().catch(() => null)), read: false, closed: false };
    });
    const files = await this._kept().catch(() => null), kept = [];
    for (const file of files || []) kept.push(await fs.readFile(file, "utf8").then((text) => understood(JSON.parse(text))).catch(() => understood({ accounts: false })));
    const lists = [main, ...kept];
    const whole = files !== null && lists.every((list) => list.read) && (lists.some((list) => !list.incomplete));
    return { lists, whole, mainRead: main.read, closed: whole && lists.some((list) => list.closed), files: files || [] };
  }

  /** Before a list that could not be read is written over. It throws when that can't be done: then nothing is written. */
  async keepUnread() {
    if (!this.folder) return;
    await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
    await fs.rename(this.file, path.join(this.folder, `${String(Date.now()).padStart(15, "0")}.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }

  /** All that these lists said is in the stored list now. */
  async forget(files) { for (const file of files) await fs.rm(file, { force: true }); }

  /** The person says that nothing is missing: the lists stay, and are not asked again. */
  async settle() { for (const file of await this._kept()) await fs.rename(file, `${file}${SETTLED}`); }
}
