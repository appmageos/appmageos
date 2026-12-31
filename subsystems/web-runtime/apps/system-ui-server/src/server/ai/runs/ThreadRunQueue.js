// ThreadRunQueue -- one turn at a time per conversation thread.
//
// Everything that can make the agent act on a thread -- a typed or spoken message, an
// approval answer, a sub-agent event, a finished background job, a trigger, a monitor
// match -- is submitted here as an item and runs strictly one after another for that
// thread. Without it, a trigger firing while the user was mid-conversation started a
// second, concurrent turn on the same thread: interleaved history, and Stop reaching
// only the newest turn.
//
// - Order: by kind priority (user input first), FIFO within a kind.
// - Coalescing: an item with a `coalesceKey` already waiting is merged (count++), so a
//   monitor that matched five times becomes one queued item, not five turns.
// - Durability: items marked `durable` are written to the thread store's inbox
//   (SqliteThreadStore.inbox*) while waiting/running and removed when done, so a restart
//   can restore the queue and recognise a turn that was cut off mid-way.
// - Threads are independent: a busy thread never delays another thread.
// - Context: each item runs in its own submitter's request context, inside
//   `wrap(threadId, fn)` -- the Assistant gives every turn a job grant there, so a turn keeps
//   acting after the window that started it closes.

import { AsyncResource } from "node:async_hooks";

export const RUN_PRIORITY = Object.freeze({
  user: 0,
  approval: 1,
  subagent: 2,
  job: 3,
  trigger: 4,
  monitor: 5,
});

export class ThreadRunQueue {
  /**
   * @param {{ inbox?: { add(threadId, item): Promise<number>, markRunning(id): Promise<void>, remove(id): Promise<void> } | null,
   *           log?: object }} options
   */
  constructor({ inbox = null, log = null, wrap = null } = {}) {
    this.inbox = inbox;
    this.wrap = wrap;
    this.log = log;
    this._threads = new Map(); // threadId -> { running: entry|null, queue: entry[] }
    this._seq = 0;
  }

  _thread(threadId) {
    let state = this._threads.get(threadId);
    if (!state) {
      state = { running: null, queue: [] };
      this._threads.set(threadId, state);
    }
    return state;
  }

  /**
   * Queues `run` for `threadId`; resolves/rejects with its result once it has run.
   * @param {string} threadId
   * @param {{ kind?: keyof RUN_PRIORITY, coalesceKey?: string, durable?: boolean, payload?: object, label?: string }} item
   * @param {(ctx: { item: object, count: number }) => Promise<any>} run
   */
  submit(threadId, item, run) {
    const kind = item?.kind && RUN_PRIORITY[item.kind] !== undefined ? item.kind : "user";
    const state = this._thread(threadId);
    if (item?.coalesceKey) {
      const waiting = state.queue.find((entry) => entry.item.coalesceKey === item.coalesceKey);
      if (waiting) {
        waiting.count += 1;
        waiting.item = { ...waiting.item, ...item, kind };
        waiting.run = run;
        waiting.inContext = AsyncResource.bind((fn) => fn());
        return waiting.promise;
      }
    }
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const entry = {
      id: null,
      item: { ...item, kind },
      priority: RUN_PRIORITY[kind],
      seq: this._seq++,
      count: 1,
      run,
      inContext: AsyncResource.bind((fn) => fn()), // the submitter's request context
      promise,
      resolve,
      reject,
      persisted: null,
    };
    if (item?.durable && this.inbox) {
      entry.persisted = this.inbox.add(threadId, entry.item)
        .then((id) => { entry.id = id; })
        .catch((error) => this.log?.warn?.("ThreadRunQueue: inbox write failed (item still runs)", { threadId, error: error?.message }));
    }
    state.queue.push(entry);
    state.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    this._pump(threadId);
    return promise;
  }

  async _pump(threadId) {
    const state = this._threads.get(threadId);
    if (!state || state.running || state.queue.length === 0) return;
    const entry = state.queue.shift();
    state.running = entry; // claimed synchronously, before any await
    try {
      await entry.persisted;
      if (entry.id !== null) await this.inbox.markRunning(entry.id).catch(() => {});
      const ctx = { item: entry.item, count: entry.count };
      const result = await entry.inContext(() => (this.wrap ? this.wrap(threadId, () => entry.run(ctx), entry.item) : entry.run(ctx)));
      entry.ended = true;
      entry.resolve(result);
    } catch (error) {
      entry.ended = true;
      entry.reject(error);
    } finally {
      if (entry.id !== null) await this.inbox.remove(entry.id).catch(() => {});
      state.running = null;
      if (state.queue.length === 0) this._threads.delete(threadId);
      else this._pump(threadId);
    }
  }

  isBusy(threadId) {
    return Boolean(this._threads.get(threadId)?.running);
  }

  /** { running: kind|null, runningLabel, queued: number, queuedKinds: string[] } */
  status(threadId) {
    const state = this._threads.get(threadId);
    // A turn whose answer is out only has its inbox row left to remove: it no longer runs.
    const running = state?.running?.ended ? null : state?.running;
    return {
      running: running?.item.kind || null,
      runningLabel: running?.item.label || null,
      queued: state?.queue.length || 0,
      queuedKinds: state?.queue.map((entry) => entry.item.kind) || [],
    };
  }

  /** Drops everything waiting on `threadId` (the running item is untouched -- stopping it is
   * the caller's job). Each dropped submit resolves with { type: "cancelled", reason }.
   * `only(item)` limits it to the items it is true for. */
  async cancelQueued(threadId, reason = "cancelled", only = () => true) {
    const state = this._threads.get(threadId);
    if (!state) return 0;
    const dropped = state.queue.filter((entry) => only(entry.item));
    state.queue = state.queue.filter((entry) => !dropped.includes(entry));
    for (const entry of dropped) {
      await entry.persisted;
      if (entry.id !== null) await this.inbox.remove(entry.id).catch(() => {});
      entry.resolve({ type: "cancelled", reason });
    }
    if (!state.running && !state.queue.length) this._threads.delete(threadId);
    return dropped.length;
  }

  /** The same on every thread. */
  async cancelEverywhere(reason, only) {
    const counts = await Promise.all([...this._threads.keys()].map((threadId) => this.cancelQueued(threadId, reason, only)));
    return counts.reduce((sum, count) => sum + count, 0);
  }
}
