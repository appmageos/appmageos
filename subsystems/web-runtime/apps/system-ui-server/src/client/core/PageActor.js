/**
 * Whose turn it is in this window: an agent's from the moment one of its operations arrives until the person's next real click
 * or key after it, else the person's. The session keeps the same mark (server helpers/page-driver.js) and believes the page
 * only that a turn it names has ended.
 */
class PageActor {
  #turn = null;
  #task = null;
  #running = 0;
  #ended = null;

  /** The agent's conversation this window works for now, or null: the person's own. */
  get task() { return this.#task; }
  /** The last agent's turn that the person ended, for the session. */
  get endedTurn() { return this.#task ? null : this.#ended; }

  async during({ turn, task }, run) {
    if (!task) return run();
    this.#turn = turn;
    this.#task = task;
    this.#running += 1;
    try { return await run(); } finally { this.#running -= 1; }
  }

  /** While an operation still runs, a click of the person's (its password prompt, say) doesn't make the rest of it theirs. */
  personActed() {
    if (!this.#task || this.#running) return;
    this.#ended = this.#turn;
    this.#turn = this.#task = null;
  }
}

// One per page, also when a page loads the client core twice (the shell and an app's own bundle).
export const pageActor = globalThis.__appmagePageActor ||= new PageActor();

/** isTrusted: made by a real device, never by a script of the page or by an agent's operation. */
export function watchPerson(target) {
  for (const type of ["pointerdown", "keydown"]) target.addEventListener?.(type, event => { if (event.isTrusted) pageActor.personActed(); }, true);
}

/**
 * The administrator approvals a window keeps for a while. The person's are for the person's own actions; an agent that works in
 * the window finds only what it asked for itself in this conversation. `held` is for showing the lock, never for a request.
 */
export class KeptApprovals {
  #person = new Map();
  #agents = new Map();

  #mine() {
    const task = pageActor.task;
    if (!task) return this.#person;
    if (!this.#agents.has(task)) this.#agents.set(task, new Map());
    return this.#agents.get(task);
  }

  /** An agent works in this window now. */
  get agentActs() { return Boolean(pageActor.task); }

  get(key = "") { return this.#mine().get(key) || null; }
  set(key, token) { if (token) this.#mine().set(key, token); else this.#mine().delete(key); return this; }
  delete(key = "") { return this.#mine().delete(key); }
  clear() { this.#mine().clear(); }
  values() { return this.#mine().values(); }
  held(key = "") { return this.#person.get(key) || this.get(key); }
  /** Any approval kept here, only for what the window itself displays: the person sees it, whoever asked. */
  shown(key = "") { return this.held(key) || [...this.#agents.values()].map(kept => kept.get(key)).find(Boolean) || null; }
  /** The person's lock is closed, whoever closes it: that only takes rights away. */
  forget(key = "") { this.#person.delete(key); for (const kept of this.#agents.values()) kept.delete(key); }
}
