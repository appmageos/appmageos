import { readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SyncLossGuard } from "../helpers/sync-loss-guard.js";

/**
 * Chats that the chat service reports as deleted on the phone. A few go from the list here too; many at once wait until
 * the person has said so (project/docs/architecture/specs/sync-never-deletes-by-mistake.md). The service reports them
 * one by one, so those that come together are looked at together.
 */
export class GoneChats {
  /**
   * @param {object} deps
   * @param {string} deps.file where the open questions are kept
   * @param {(sourceId: string) => Promise<string[]>} deps.known the chats of this account that are in the list
   * @param {(ids: string[]) => Promise<void>} deps.remove takes them out of the list
   * @param {(sourceId: string, count: number) => void} deps.ask a question came up
   */
  constructor({ file, known, remove, ask, log = null, waitMs = 400 }) {
    Object.assign(this, { file, known, remove, ask, log, waitMs });
    this.together = new Map(); // sourceId -> { ids, done }
    this.turn = Promise.resolve();
    this.held = null; // the ids of every open question
  }

  /** Resolves when it was decided. */
  reported(sourceId, conversationId) {
    let group = this.together.get(sourceId);
    if (!group) {
      group = { ids: [] };
      group.done = new Promise((resolve) => { setTimeout(resolve, this.waitMs); }).then(() => {
        this.together.delete(sourceId);
        return this._inTurn((guard, asked) => this._decide(guard, asked, sourceId, group.ids));
      });
      this.together.set(sourceId, group);
    }
    group.ids.push(conversationId);
    return group.done;
  }

  /** Something new was written in this chat: it is there, whatever was reported before. */
  async back(sourceId, conversationId) {
    const group = this.together.get(sourceId);
    if (group) group.ids = group.ids.filter((id) => id !== conversationId);
    if (!this.held) await this.waiting();
    if (this.held.has(conversationId)) await this._inTurn(async (guard) => { await guard.decide(sourceId, { known: await this.known(sourceId), seen: [conversationId] }); });
  }

  async _decide(guard, asked, sourceId, deleted) {
    const { remove } = await guard.decide(sourceId, { known: await this.known(sourceId), deleted });
    if (remove.length) await this.remove(remove);
    if (asked.has(sourceId)) this.ask(sourceId, guard.held(sourceId).length);
  }

  /** How many chats of each account wait for an answer. */
  async waiting() {
    const states = await readJsonSafe(this.file, {});
    this._remember(states);
    return Object.fromEntries(Object.entries(states || {}).map(([id, state]) => [id, state?.gone?.length || 0]).filter(([, count]) => count));
  }

  /** The person's answer. @returns {Promise<number>} how many chats it was about */
  answer(sourceId, { remove }) {
    return this._inTurn(async (guard) => {
      const known = new Set(await this.known(sourceId)), ids = guard.held(sourceId).filter((id) => known.has(id));
      if (remove && ids.length) await this.remove(ids);
      guard.answered(sourceId);
      return ids.length;
    });
  }

  /** The account is gone or was linked anew: so is the question. */
  forget(sourceId) { return this._inTurn((guard) => { guard.answered(sourceId); }); }

  _remember(states) { this.held = new Set(Object.values(states || {}).flatMap((state) => state?.gone || [])); }

  _inTurn(work) {
    const run = this.turn.then(() => withFileLock(this.file, async () => {
      const states = await readJsonSafe(this.file, {}), before = JSON.stringify(states), asked = new Set();
      const guard = new SyncLossGuard({ state: (id) => (states[id] ||= {}), ask: (id) => asked.add(id), log: this.log });
      const result = await work(guard, asked);
      for (const [id, state] of Object.entries(states)) if (!Object.keys(state).length) delete states[id];
      if (JSON.stringify(states) !== before) await writeJsonAtomic(this.file, states);
      this._remember(states);
      return result;
    }));
    this.turn = run.catch(() => {});
    return run;
  }
}
