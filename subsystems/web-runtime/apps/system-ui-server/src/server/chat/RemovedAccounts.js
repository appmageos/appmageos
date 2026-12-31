import { readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * The accounts a person removed whose data (Chat: whose chats) is not all gone yet. An account is noted before it is removed and
 * taken out when nothing of it is left, so a removal that failed or was cut off is finished at the next start. Only
 * this note says so: an account that is merely missing from the account list keeps everything.
 */
export class RemovedAccounts {
  constructor(file) { this.file = file; }

  async list() {
    const ids = await readJsonSafe(this.file, []);
    return Array.isArray(ids) ? ids.filter((id) => id && typeof id === "string") : [];
  }

  add(accountId) { return this._change((ids) => [...new Set([...ids, accountId])]); }

  drop(accountId) { return this._change((ids) => ids.filter((id) => id !== accountId)); }

  _change(change) {
    return withFileLock(this.file, async () => {
      const ids = await this.list(), next = change(ids);
      if (next.length !== ids.length) await writeJsonAtomic(this.file, next);
    });
  }
}
