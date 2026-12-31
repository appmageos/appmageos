const KINDS = new Set(["copy", "move", "delete", "compress", "extract"]);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const SHOW_RESULT_MS = 8000;

/**
 * The background file tasks this window shows: the ones it started and the ones that were already going on when it opened
 * (they belong to the session, not to a window, so closing Files never stops one). Follows the session's task events; a
 * slow poll covers a lost event. There is no time limit: a task is followed until it says how it ended.
 */
export class FileTaskTracker {
  constructor({ rpc, socket = null, onChange = () => {}, log = null, pollMs = 3000, showResultMs = SHOW_RESULT_MS }) {
    Object.assign(this, { rpc, socket, onChange, log, pollMs, showResultMs });
    this.tasks = new Map();
    this.waiting = new Map();
    this.uploads = new Map(); // copies that ended, and that the cloud service does not have yet
    this.last = null;
    this.stopped = false;
    this._onProgress = task => this.accept(task);
    this._onList = tasks => { for (const task of Array.isArray(tasks) ? tasks : []) this.accept(task); };
    socket?.on?.("task-progress", this._onProgress);
    socket?.on?.("task-list-updated", this._onList);
  }

  async start() { await this.refresh(); }

  get active() { return [...this.tasks.values()].sort((a, b) => (a.startTime || 0) - (b.startTime || 0)); }

  get uploading() { return [...this.uploads.values()]; }

  accept(task) {
    if (this.stopped || !task || !KINDS.has(task.type) || typeof task.id !== "string") return;
    if (TERMINAL.has(task.status)) {
      const uploaded = !task.metadata?.outcome?.uploading;
      const known = this.tasks.delete(task.id) || this.waiting.has(task.id) || (uploaded && this.uploads.has(task.id));
      if (uploaded) this.uploads.delete(task.id);
      else this.uploads.set(task.id, task);
      if (!known) { if (!uploaded) { this.onChange(); this.schedule(); } return; }
      this.last = task;
      clearTimeout(this._lastTimer);
      this._lastTimer = setTimeout(() => { this.last = null; this.onChange(); }, this.showResultMs);
      this._lastTimer.unref?.();
      this.settle(task.id, task);
    } else this.tasks.set(task.id, task);
    this.onChange();
    this.schedule();
  }

  settle(id, value) {
    const waiting = this.waiting.get(id);
    this.waiting.delete(id);
    for (const resolve of waiting || []) resolve(value);
  }

  /** The task once it has ended; null when the session no longer knows it or this window closed. */
  waitFor(id) {
    if (this.stopped || typeof id !== "string" || !id) return Promise.resolve(null);
    const ended = new Promise(resolve => this.waiting.set(id, [...(this.waiting.get(id) || []), resolve]));
    void this.refresh();
    return ended;
  }

  schedule() {
    if (this.stopped || this._timer || !(this.tasks.size || this.waiting.size || this.uploads.size)) return;
    this._timer = setTimeout(() => { this._timer = null; void this.refresh(); }, this.tasks.size || this.waiting.size ? this.pollMs : this.pollMs * 10);
    this._timer.unref?.();
  }

  async refresh() {
    let list = null;
    try { list = await this.rpc("TaskRunnerRpc.listTasks", {}); }
    catch (error) { this.log?.warn?.("File tasks could not be read", { code: error?.code }); }
    if (this.stopped) return;
    if (Array.isArray(list)) {
      const seen = new Set(list.map(task => task?.id));
      for (const task of list) this.accept(task);
      for (const id of [...this.tasks.keys(), ...this.waiting.keys(), ...this.uploads.keys()]) if (!seen.has(id)) { this.tasks.delete(id); this.uploads.delete(id); this.settle(id, null); this.onChange(); }
    }
    this.schedule();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this._timer); clearTimeout(this._lastTimer);
    this.socket?.off?.("task-progress", this._onProgress);
    this.socket?.off?.("task-list-updated", this._onList);
    for (const id of [...this.waiting.keys()]) this.settle(id, null);
    this.tasks.clear();
  }
}
