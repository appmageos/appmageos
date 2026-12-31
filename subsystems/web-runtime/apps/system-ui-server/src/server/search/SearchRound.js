// One search asked of several sources at once. The launcher and the Assistant both search this way, so both know which
// sources answered, which failed and which did not answer in time.

/** How long a search waits for a source at most. */
export const SEARCH_MS = 2000;

export class SearchRound {
  /**
   * @param {Array} providers - the sources
   * @param {(provider, signal, incomplete) => Promise<Array>|Array} ask - puts the question to one source; `incomplete()` says
   *   that a part of it could not be searched, whatever it finds
   * @param {{ totalMs?: number, onItems?: Function, onFailure?: Function }} options - `onItems(provider, items)` as each answers
   */
  constructor(providers, ask, { totalMs = SEARCH_MS, onItems = () => {}, onFailure = () => {} } = {}) {
    this.open = new Map();     // asked, no answer yet
    this.failed = [];          // answered with an error
    this.skipped = [];         // no answer when the time was up
    this.ended = false;
    this.stopped = false;      // a newer search of the same page took its place
    const stop = new AbortController();
    const answers = providers.map((provider) => {
      const answer = (async () => {
        try {
          const items = await ask(provider, stop.signal, () => { if (!this.ended && !this.failed.includes(provider.id)) this.failed.push(provider.id); });
          if (!this.ended && Array.isArray(items) && items.length) onItems(provider, items);
        } catch (error) {
          if (!this.ended) { if (!this.failed.includes(provider.id)) this.failed.push(provider.id); onFailure(provider, error); }
        } finally {
          if (!this.ended) this.open.delete(provider.id);
        }
      })();
      this.open.set(provider.id, provider);
      return { answer, inMemory: Boolean(provider.constructor?.inMemory) };
    });
    let timer, stopNow;
    /** Ends the round before its time; what has not answered is stopped. */
    this.stop = () => { if (!this.ended) { this.stopped = true; stopNow(); } };
    /** Settles when every source has answered or its time is up. */
    this.finished = Promise.race([
      Promise.all(answers.map(({ answer }) => answer)),
      new Promise((resolve) => { stopNow = resolve; timer = setTimeout(resolve, totalMs); }),
    ]).then(() => {
      clearTimeout(timer);
      this.skipped = [...this.open.keys()];
      this.ended = true;
      stop.abort();
    });
    this.fromMemory = Promise.all(answers.filter(({ inMemory }) => inMemory).map(({ answer }) => answer));
  }

  /** Settles after `ms`, sooner when every source has answered; never before the sources that answer from memory. */
  async first(ms) {
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
    await Promise.race([this.finished, Promise.all([waited, this.fromMemory])]);
    clearTimeout(timer);
  }
}
