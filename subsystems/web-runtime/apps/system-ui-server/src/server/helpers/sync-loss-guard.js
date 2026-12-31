// "Not known" is not "none" (project/docs/architecture/specs/sync-never-deletes-by-mistake.md).
// The one rule for every sync that removes something here because the other side no longer has it: contacts, calendars, chats, mail.

const DAY_MS = 24 * 60 * 60_000;

/** So many that it is more likely a mistake than a wish: more than 10, and more than a fifth of what there was. */
export const tooMany = (count, known) => count > 10 && count > known / 5;

/** A list with more pages than this has no end. */
export const MOST_PAGES = 1000;

/** An answer that can't be used as a whole list. It fails the sync; it never means that there is nothing. */
export function incompleteAnswer(message) { return Object.assign(new Error(message), { code: "INCOMPLETE_ANSWER" }); }

/** The list of an answer, or an error. `null`, a missing field, or an error page is not an empty list. */
export function requireList(list, what = "The answer") {
  if (!Array.isArray(list)) throw incompleteAnswer(`${what} has no list`);
  return list;
}

/**
 * Decides what a sync may delete here. An item is anything with an id; a source is one account, calendar or other list.
 * `state(sourceId)` gives a plain object that the service stores durably with the source: { owner, otherAccount, gone, sentDeletes }.
 */
export class SyncLossGuard {
  /**
   * @param {object} deps
   * @param {(sourceId: string) => object} deps.state
   * @param {(sourceId: string, kind: "gone-there" | "deleted-here" | "other-account") => void} [deps.ask] a question came up; called once for it
   * @param {{ warn: Function }} [deps.log]
   */
  constructor({ state, ask = () => {}, log = null, now = Date.now }) {
    Object.assign(this, { state, ask, log, now });
    this.owners = new Map();
  }

  /**
   * The person may have signed in with another account: then nothing is read from it, written to it or deleted. Call before each sync
   * and before sending. `signIn` changes when the person signs in anew (a refresh token); `readOwner` asks for a stable id of the account
   * and gives null when the account doesn't tell. Throws SYNC_OTHER_ACCOUNT.
   */
  async checkOwner(sourceId, signIn, readOwner) {
    let seen = this.owners.get(sourceId);
    if (seen?.signIn !== signIn) {
      seen = { signIn, owner: await readOwner() };
      if (seen.owner) this.owners.set(sourceId, seen);
    }
    if (!seen.owner) return;
    const state = this.state(sourceId);
    state.owner ||= seen.owner;
    const other = state.owner !== seen.owner;
    if (other && !state.otherAccount) this.ask(sourceId, "other-account");
    state.otherAccount = other;
    if (other) throw Object.assign(new Error("The sign-in belongs to another account now"), { code: "SYNC_OTHER_ACCOUNT" });
  }

  /**
   * What to delete here after an answer.
   * @param {object} answer
   * @param {string[]} answer.known ids shown here that came from this source
   * @param {Iterable<string> | null} [answer.listed] ids in the answer, when it should have everything
   * @param {Iterable<string>} [answer.seen] ids in an answer that only has what changed: they exist
   * @param {boolean} [answer.complete] true only when every page was read, each had its list, and the end was reached
   * @param {string[]} [answer.deleted] ids the other side itself reports as deleted
   * @param {((ids: string[]) => Promise<string[]>)} [answer.confirm] asks the other side for exactly these and returns those it doesn't have
   * @param {boolean} [answer.question] false where emptying is ordinary (Trash, Spam): many at once is not asked about
   * @returns {Promise<{ remove: string[], sure: boolean, held: string[] }>} sure false: keep the old sync mark and compare again next time.
   *   held: wait for the person's answer (see held, answer)
   */
  async decide(sourceId, { known, listed = null, seen = [], complete = false, deleted = [], confirm, question = true }) {
    const here = new Set(known), present = new Set([...(listed || []), ...seen]);
    let gone = deleted, sure = true;
    if (listed) {
      const missing = known.filter((id) => !present.has(id));
      const checked = complete === true ? await this.#confirmed(missing, confirm) : { ids: [], sure: missing.length === 0 };
      sure = checked.sure && complete === true;
      gone = [...deleted, ...checked.ids];
    }
    const remove = [...new Set(gone)].filter((id) => here.has(id));
    if (!question) return { remove, held: [], sure };
    return { ...this.#release(sourceId, remove, here, present, Boolean(listed)), sure };
  }

  async #confirmed(missing, confirm) {
    if (!missing.length || confirm === undefined) return { ids: missing, sure: true };
    try {
      const asked = new Set(missing);
      return { ids: requireList(await confirm(missing)).filter((id) => asked.has(id)), sure: true };
    } catch (error) {
      this.log?.warn?.("What is missing in the list could not be checked, so nothing is deleted", { count: missing.length, code: error?.code || error?.status, error: error?.message });
      return { ids: [], sure: false };
    }
  }

  #release(sourceId, gone, here, present, whole) {
    const state = this.state(sourceId);
    const waiting = (state.gone || []).filter((id) => here.has(id) && !present.has(id));   // one that is back is no question any more
    const all = [...new Set([...waiting, ...gone])];
    if (waiting.length || tooMany(all.length, here.size) || (whole && all.length && all.length === here.size)) {
      state.gone = all;
      if (!waiting.length) this.ask(sourceId, "gone-there");
      return { remove: [], held: all };
    }
    delete state.gone;
    return { remove: gone, held: [] };
  }

  /** Ids that wait for the person's answer. */
  held(sourceId) { return [...(this.state(sourceId).gone || [])]; }

  /** The person answered: the ids it was about. The service deletes them here, or keeps them without the source. */
  answered(sourceId) {
    const ids = this.held(sourceId);
    delete this.state(sourceId).gone;
    return ids;
  }

  /**
   * The other way round: deletions made here that would take many items out of the account. True when they have to wait for an answer.
   * Those sent within a day count too, as a program deletes one by one. Asks once: `asked` says that some wait already.
   */
  holdDeletes(sourceId, waiting, live, { asked = false } = {}) {
    if (!waiting) return false;
    const state = this.state(sourceId);
    state.sentDeletes = (state.sentDeletes || []).filter((at) => at > this.now() - DAY_MS);
    const count = waiting + state.sentDeletes.length;
    if (!asked && !tooMany(count, live + count)) return false;
    if (!asked) this.ask(sourceId, "deleted-here");
    return true;
  }

  deleteSent(sourceId) { (this.state(sourceId).sentDeletes ||= []).push(this.now()); }

  /** The person said that they may go: counting starts anew. */
  deletesAllowed(sourceId) { this.state(sourceId).sentDeletes = []; }
}
