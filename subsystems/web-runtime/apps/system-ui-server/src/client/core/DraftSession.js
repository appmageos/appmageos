import { Logger } from "./Logger.js";

/**
 * Keeps one open draft saved: a mail (Mail usage.md W1-W3) or a chat message (Chat usage.md S8-S10). The
 * composer says changed(); the text is saved shortly after the last change and at the latest every few seconds while typing goes on. Saves run one after another, always under
 * the id and revision the save before returned, so what is being written is one draft. A failed save is tried again
 * and reported, never dropped. flush() is for leaving: it returns true once everything written is stored.
 */
export class DraftSession {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }

  /**
   * @param {object} options
   * @param {(draft: object) => Promise<object>} options.save stores the draft and returns { draftId, revision, conflict }
   * @param {() => object} options.read the draft as it is on screen now
   * @param {(state: { status: "saving"|"saved"|"failed", error?: Error, saved?: object }) => void} [options.onState]
   */
  constructor({ save, read, onState = () => {}, draftId = null, revision = null, delayMs = 800, longestMs = 4000, retryMs = 5000 }) {
    Object.assign(this, { save, read, onState, draftId, revision, delayMs, longestMs, retryMs });
    this.dirty = false;
    this.stopped = false;
    this.timer = null;
    this.dirtySince = 0;
    this.running = null;
  }

  changed() {
    if (this.stopped) return;
    if (!this.dirty) this.dirtySince = Date.now();
    this.dirty = true;
    this._saveIn(Math.max(0, Math.min(this.delayMs, this.dirtySince + this.longestMs - Date.now())));
  }

  _saveIn(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush(); }, ms);
  }

  /** Saves what is not saved yet, also what was written while a save was running. False when it could not be saved. */
  flush() {
    clearTimeout(this.timer);
    if (this.stopped) return Promise.resolve(true);
    this.running ||= this._run().finally(() => { this.running = null; });
    return this.running;
  }

  async _run() {
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      this.onState({ status: "saving" });
      try {
        const saved = await this.save({ ...this.read(), ...(this.draftId ? { draftId: this.draftId, revision: this.revision } : {}) });
        if (saved?.draftId) { this.draftId = saved.draftId; this.revision = saved.revision; }
        this.onState({ status: "saved", saved });
      } catch (error) {
        this.dirty = true;
        this.log.warn("The draft could not be saved", { code: error?.code, error: error?.message });
        this.onState({ status: "failed", error });
        if (!this.stopped) this._saveIn(this.retryMs);
        return false;
      }
    }
    return true;
  }

  /** No save starts after this one returns; the draft was sent or thrown away. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
