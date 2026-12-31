// Settings has no Apply button. Every change takes effect when it is made.
//
// A panel declared `static immediate = true` saves each change itself (one RPC per control). Every
// other panel keeps its `save(shell)` and this class calls it after a change:
//   - a committed form-field change (`change`, so text saves on blur/Enter, never per keystroke);
//   - `shell.changed()`, which panels call from controls that are not form fields (tile pickers,
//     swatches, segmented buttons, chips, comboboxes, model pickers).
// Changes made close together are saved once, in order, one save at a time. Success shows "Saved";
// a failure says why and reloads the page from what is stored, so every control shows the real value.
// The reason shown is a page's own sentence (a PersonError thrown by save()); any other error's text is only logged.
// A panel that saves itself through OSConfigurationRpc gets the same "Saved"/failure line (watch()).
// A field inside a <form> or `[data-settings-manual-save]` belongs to a form with its own Save (new
// account, password change, ...) and is never saved on change. `[data-settings-view]` marks a view
// option that is not a setting (show all refresh rates, a search-as-you-type box).

import { notSavedText } from "./OperationError.js";

export const SAVE_DELAY_MS = 300;
const USER_CHANGE_WINDOW_MS = 4000;
/** How long closing the window waits for a save; after that the person is asked. */
export const CLOSE_WAIT_MS = 3000;
/** After an answer of the person: how long the window waits for the save under way that it is about. */
export const ANSWERED_WAIT_MS = 15_000;
/** How long opening another page waits for a save; a page that asks to keep its change ends its question by itself within ASKING_WAIT_MS. */
export const LEAVE_WAIT_MS = 3000;
export const ASKING_WAIT_MS = 30_000;
const WATCHED_SAVES = new Set(["OSConfigurationRpc.saveSettings", "OSConfigurationRpc.setSetting"]);

export class SettingsChangeSaver {
  constructor(shell, { delayMs = SAVE_DELAY_MS, now = () => Date.now() } = {}) {
    this.shell = shell;
    this.delayMs = delayMs;
    this.now = now;
    this.timer = null;
    this.pendingPanel = null;
    this.chain = Promise.resolve(true);
    this.inPanelSave = false;
    this.saves = 0;
    this.failures = 0;
    this.failure = null;
    this.savingPanel = null;
    this.own = new Set(); // saves under way that a page makes itself (watch): { page, call }
    this.closings = 0;
    this.redraw = null; // the page is out of date and is drawn again once its changes are stored
    this.dropped = 0; // counts cancel(): a save that was queued before it doesn't run any more
    this.lastUserChangeAt = 0;
    this.state = "idle";
    this.lastResult = null;
    this.notYet = "";
  }

  get log() { return this._log || (this._log = this.shell?.log || new window.Logger(this.constructor.name)); }

  t(key, params) { return this.shell?.t ? this.shell.t(key, params) : key; }

  /** True when the shell saves this panel after a change (it has save() and does not save itself). */
  savesPanel(panel = this.shell.activePanelInstance) {
    if (!panel || typeof panel.save !== "function") return false;
    const id = panel.constructor?.id || this.shell.activeTab; // while a page is being left, activeTab is already the next one
    const meta = (this.shell.panelsMetadata || []).find((p) => p.id === id);
    return !(panel.constructor?.immediate === true || meta?.immediate === true);
  }

  /** Listens on the page container: committed field changes save, any pointer/key use counts as a person's change. */
  bind(content) {
    if (!content?.addEventListener) return;
    const touch = () => { this.lastUserChangeAt = this.now(); };
    content.addEventListener("pointerdown", touch, true);
    content.addEventListener("keydown", touch, true);
    // Before the control's own listener saves: a list may have stood open for longer than the window, and a screen
    // reader presses a control without mouse or key.
    content.addEventListener("change", touch, true);
    content.addEventListener("change", (event) => {
      const target = event.target;
      if (!target?.closest?.("input, select, textarea")) return;
      // Search boxes, view options (data-settings-view) and fields of a form with its own Save
      // (a <form>, or anything marked data-settings-manual-save): those save only on Save.
      if (target.matches?.("input[type='search']") || target.closest("form, [data-settings-manual-save], [data-settings-view]")) return;
      this.changed();
    });
  }

  /** A control on the open page changed: save the page shortly (changes close together save once). */
  changed() {
    this.lastUserChangeAt = this.now();
    const panel = this.shell.activePanelInstance;
    if (!this.savesPanel(panel)) return false;
    clearTimeout(this.timer);
    this.pendingPanel = panel;
    this.timer = setTimeout(() => { this.flush(); }, this.delayMs);
    return true;
  }

  /** Save a waiting change now (before the page is left). Resolves when that save has finished. */
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const panel = this.pendingPanel;
    this.pendingPanel = null;
    return panel ? this.saveNow(panel) : Promise.resolve(null);
  }

  /**
   * Before the page is emptied for another one: saves a waiting change and waits for every save, also one that is queued behind
   * another, and for a drawing of the page. A save reads the page's controls, so on an emptied page it stored the defaults.
   * Resolves to whether nothing is left; false when a save takes too long, and then the page has to stay.
   */
  async settled({ waitMs = LEAVE_WAIT_MS } = {}) {
    const asks = (this.savingPanel || this.pendingPanel)?.constructor?.asksToKeep;
    let timer, late = false;
    const work = (async () => {
      do { this.flush(); await this.finished(); } while (this.unsaved && !late);
    })();
    await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, asks ? ASKING_WAIT_MS : waitMs); })]);
    clearTimeout(timer);
    late = true;
    return !this.unsaved;
  }

  /** Another page opens and nothing is unsaved: its saves don't wait for a drawing of the page before. */
  newPage() {
    this.redraw = null;
    this.chain = Promise.resolve(true);
  }

  /** Drop a waiting change, and saves that have not begun, without saving them (the page is reloaded from what is stored). */
  cancel() {
    this.dropped += 1;
    clearTimeout(this.timer);
    this.timer = null;
    this.pendingPanel = null;
    this.redraw = null; // whoever drops a change draws the page again
  }

  /** Whether a change is not stored yet: it waits, or its save is under way, here or made by the open page itself. */
  get unsaved() {
    const page = this.shell.activePanelInstance;
    return this.queued || page?.savesUnderWay > 0 || [...this.own].some((save) => save.page === page);
  }

  /** The same for the saves made here, which read the page's controls. */
  get queued() { return Boolean(this.pendingPanel) || this.saves > 0; }

  /** Ends when every save so far has: those made here, those the open page made itself, and its own row (`savesUnderWay`, `saving`). */
  finished() {
    const page = this.shell.activePanelInstance;
    return Promise.all([this.chain, page?.saving, ...[...this.own].filter((save) => save.page === page).map((save) => save.call)]);
  }

  /**
   * Draws the page again because the stored values changed, but never over a change that is not stored yet: a save reads the
   * page's controls, and an empty or half drawn page would store its defaults instead of what the person chose.
   */
  redrawWhenSaved(redraw) {
    if (!this.queued) return this.draw(redraw);
    this.redraw = redraw;
    return undefined;
  }

  /** Draws the page. A change made meanwhile is saved after it, from the finished page. */
  draw(redraw) {
    const drawn = Promise.resolve(redraw()).catch((error) => { this.log.warn("Settings page not drawn again", { error: error?.message }); });
    this.chain = Promise.all([this.chain, drawn]).then(() => true);
    return drawn;
  }

  /**
   * Before the window goes: a waiting change is saved and a save under way is waited for. A page that asks the person to keep
   * its change (`static asksToKeep`) goes back by itself in this window only, so its change is not saved now, and one that is
   * not answered yet is taken back, as soon as its save is through. Resolves to whether nothing is left. Throws when a save or
   * the way back failed: the window then stays open, and UnsavedWorkGuard shows the error's `forPerson` in a dialog.
   */
  async closing({ waitMs = CLOSE_WAIT_MS } = {}) {
    if (this.pendingPanel?.constructor?.asksToKeep) this.cancel();
    const page = this.savingPanel || this.shell.activePanelInstance;
    const failed = () => this.failures + (page?.failedSaves || 0), failures = failed(), noted = this.failures; // a page with its own row counts its own
    let timer;
    this.closings += 1;
    const work = (async () => {
      await Promise.all([this.flush(), page?.takeBackUnanswered?.()]);
      await this.finished();
    })();
    await Promise.race([work.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
    this.closings -= 1;
    if (failed() > failures) throw Object.assign(new Error("A change could not be saved, so Settings stays open"), this.failures > noted ? this.failure : { code: "NOT_SAVED" });
    return !this.unsaved;
  }

  /** A save (or the way back of a display change) failed. FORPERSON is the translated sentence for the dialog of a closing window. */
  noteFailure(forPerson, code = "NOT_SAVED") {
    this.failures += 1;
    this.failure = { code, forPerson };
  }

  /** The person chose Save: wait longer than without an answer, and say it when that wasn't enough. */
  async saveBeforeClosing({ waitMs = ANSWERED_WAIT_MS } = {}) {
    if (await this.closing({ waitMs })) return true;
    throw Object.assign(new Error("The save is still under way"), { code: "STILL_SAVING", forPerson: this.t("Your change is still being saved. Close Settings again in a moment.") });
  }

  /** The person chose Don't Save. A save under way can't be stopped; one that would ask to keep its change is taken back after it. */
  async forget() {
    this.cancel();
    const page = this.savingPanel;
    if (!page?.constructor?.asksToKeep) return;
    let stored = true;
    try { stored = await this.closing({ waitMs: ANSWERED_WAIT_MS }); }
    catch (error) {
      // Not stored is what the person asked for; a change on the screen that can't be taken back still keeps the window.
      if (error.code !== "NOT_SAVED") throw error;
      stored = false;
    }
    if (!stored) page.sendBack?.();
  }

  /** The window stays open after all. */
  staysOpen() { (this.savingPanel || this.shell.activePanelInstance)?.staysOpen?.(); }

  saveNow(panel = this.shell.activePanelInstance) {
    this.saves += 1;
    const dropped = this.dropped;
    // The page a save was queued for may be gone when its turn comes: it must not read the controls of another one.
    const run = this.chain.then(() => (dropped === this.dropped && panel === this.shell.activePanelInstance ? this.run(panel) : false)).finally(() => {
      this.saves -= 1;
      if (this.queued || !this.redraw) return;
      const redraw = this.redraw;
      this.redraw = null;
      this.draw(redraw);
    });
    this.chain = run.catch(() => false);
    return run;
  }

  setState(state, result = this.lastResult) {
    this.state = state;
    this.lastResult = result;
    this.shell.notifyStateChange?.();
  }

  async run(panel) {
    if (!panel || typeof panel.save !== "function") return false;
    const panelId = panel.constructor?.id || this.shell.activeTab || null;
    this.setState("saving");
    this.notYet = "";
    this.shell.showStatus?.(this.t("Saving..."));
    this.inPanelSave = true;
    this.savingPanel = panel;
    try {
      const result = await panel.save(this.shell._page?.shell || this.shell);
      if (result && typeof result === "object" && (result.success === false || result.ok === false)) {
        throw new Error(result.error || result.message || this.t("Could not save that change."));
      }
      // A display change the person reverted (or that reverted itself) returns false: the panel said so.
      const reverted = result === false;
      this.setState(reverted ? "reverted" : "saved", { panelId, ok: true, reverted, ...this.waiting(this.notYet), at: this.now() });
      if (!reverted) this.showSaved(this.notYet);
      return !reverted;
    } catch (error) {
      const reason = error?.message || String(error);
      const text = notSavedText(error, (key, params) => this.t(key, params));
      this.noteFailure(text);
      this.log.warn("Settings change not saved", { panelId, error: reason });
      this.setState("failed", { panelId, ok: false, error: reason, at: this.now() });
      // A conflict already reloaded the page and named the changed options.
      if ((error?.code || error?.error?.code) !== "SETTINGS_CONFLICT") {
        this.shell.showStatus?.(text, "error");
        await this.revert(panel);
      }
      return false;
    } finally {
      this.inPanelSave = false;
      this.savingPanel = null;
    }
  }

  /** For settings.state: saved, and what it still waits for. */
  waiting(notYet) { return notYet ? { notYetInForce: notYet } : {}; }

  /** NOTYET: the words for a save that is not in force yet (appliedLaterText), shown in place of "Saved". */
  showSaved(notYet) { this.shell.showStatus?.(notYet || this.t("Saved"), notYet ? "info" : "success"); }

  /** Show the stored values again on the page whose change failed (if it is still open). */
  async revert(panel) {
    if (!panel || panel !== this.shell.activePanelInstance) return;
    this.cancel();
    const root = this.shell.element || this.shell.container;
    if (!root?.querySelector) return;
    try {
      await this.shell.loadTabSettings(root, { insideSave: this.inPanelSave });
    } catch (error) {
      this.log.warn("Settings page not reloaded after a failed save", { error: error?.message });
    }
  }

  /**
   * A panel that saves itself through OSConfigurationRpc (immediate pages): show the same "Saved" or
   * failure line, but only for a change a person just made (not a page writing on its own). Leaving and closing wait for it in any
   * case, and a failure while the window closes is always said. PAGE is null for a page that was left.
   * NOTE.text: what the change still waits for.
   */
  watch(method, call, page = this.shell.activePanelInstance, note = null) {
    // A page's own save says it when it is through, for all its calls.
    if (this.inPanelSave) return Promise.resolve(call).then((result) => { if (note?.text) this.notYet = note.text; return result; });
    if (!WATCHED_SAVES.has(method) || (page && this.savesPanel(page))) return call;
    const save = { page, call: Promise.resolve(call).then(() => {}, () => {}).then(() => { this.own.delete(save); }) };
    this.own.add(save);
    const recent = this.now() - this.lastUserChangeAt <= USER_CHANGE_WINDOW_MS;
    return Promise.resolve(call).then((result) => {
      if (!recent && !this.closings) return result;
      if (result && typeof result === "object" && result.ok === false) this.failedImmediate(new Error(result.error || "The save was refused"), page);
      else {
        this.setState("saved", { panelId: this.shell.activeTab || null, ok: true, ...this.waiting(note?.text), at: this.now() });
        this.showSaved(note?.text);
      }
      return result;
    }, (error) => {
      if (recent || this.closings) this.failedImmediate(error, page);
      throw error;
    });
  }

  /** A page's own save failed: say why and show the stored values again. */
  failedImmediate(error, page = this.shell.activePanelInstance) {
    const reason = error?.message || String(error), text = notSavedText(error, (key, params) => this.t(key, params));
    this.noteFailure(text); // a window that is closing stays open
    this.log.warn("Settings change not saved", { panelId: this.shell.activeTab || null, error: reason });
    this.setState("failed", { panelId: this.shell.activeTab || null, ok: false, error: reason, at: this.now() });
    this.shell.showStatus?.(text, "error");
    // Not awaited: the page's own error handling runs first, then the page reloads.
    setTimeout(() => { this.revert(page); }, 0);
  }
}

export default SettingsChangeSaver;
