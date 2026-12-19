// Settings has no Apply button. Every change takes effect when it is made.
//
// A panel declared `static immediate = true` saves each change itself (one RPC per control). Every
// other panel keeps its `save(shell)` and this class calls it after a change:
//   - a committed form-field change (`change`, so text saves on blur/Enter, never per keystroke);
//   - `shell.changed()`, which panels call from controls that are not form fields (tile pickers,
//     swatches, segmented buttons, chips, comboboxes, model pickers).
// Changes made close together are saved once, in order, one save at a time. Success shows "Saved";
// a failure says why and reloads the page from what is stored, so every control shows the real value.
// A panel that saves itself through OSConfigurationRpc gets the same "Saved"/failure line (watch()).
// A field inside a <form> or `[data-settings-manual-save]` belongs to a form with its own Save (new
// account, password change, ...) and is never saved on change. `[data-settings-view]` marks a view
// option that is not a setting (show all refresh rates, a search-as-you-type box).

export const SAVE_DELAY_MS = 300;
const USER_CHANGE_WINDOW_MS = 4000;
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
    this.lastUserChangeAt = 0;
    this.state = "idle";
    this.lastResult = null;
  }

  get log() { return this._log || (this._log = this.shell?.log || new window.Logger(this.constructor.name)); }

  t(key, params) { return this.shell?.t ? this.shell.t(key, params) : key; }

  /** True when the shell saves this panel after a change (it has save() and does not save itself). */
  savesPanel(panel = this.shell.activePanelInstance) {
    if (!panel || typeof panel.save !== "function") return false;
    const meta = (this.shell.panelsMetadata || []).find((p) => p.id === this.shell.activeTab);
    return !(panel.constructor?.immediate === true || meta?.immediate === true);
  }

  /** Listens on the page container: committed field changes save, any pointer/key use counts as a person's change. */
  bind(content) {
    if (!content?.addEventListener) return;
    const touch = () => { this.lastUserChangeAt = this.now(); };
    content.addEventListener("pointerdown", touch, true);
    content.addEventListener("keydown", touch, true);
    content.addEventListener("change", (event) => {
      touch();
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

  /** Drop a waiting change without saving it (the page is reloaded from what is stored). */
  cancel() {
    clearTimeout(this.timer);
    this.timer = null;
    this.pendingPanel = null;
  }

  saveNow(panel = this.shell.activePanelInstance) {
    const run = this.chain.then(() => this.run(panel));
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
    this.shell.showStatus?.(this.t("Saving..."));
    this.inPanelSave = true;
    try {
      const result = await panel.save(this.shell);
      if (result && typeof result === "object" && (result.success === false || result.ok === false)) {
        throw new Error(result.error || result.message || this.t("Could not save that change."));
      }
      // A display change the person reverted (or that reverted itself) returns false: the panel said so.
      const reverted = result === false;
      this.setState(reverted ? "reverted" : "saved", { panelId, ok: true, reverted, at: this.now() });
      if (!reverted) this.shell.showStatus?.(this.t("Saved"), "success");
      return !reverted;
    } catch (error) {
      const reason = error?.message || String(error);
      this.log.warn("Settings change not saved", { panelId, error: reason });
      this.setState("failed", { panelId, ok: false, error: reason, at: this.now() });
      // A conflict already reloaded the page and named the changed options.
      if ((error?.code || error?.error?.code) !== "SETTINGS_CONFLICT") {
        this.shell.showStatus?.(this.t("Couldn't save: {reason}", { reason }), "error");
        await this.revert(panel);
      }
      return false;
    } finally {
      this.inPanelSave = false;
    }
  }

  /** Show the stored values again on the page whose change failed (if it is still open). */
  async revert(panel) {
    if (panel !== this.shell.activePanelInstance) return;
    this.cancel();
    const root = this.shell.element || this.shell.container;
    if (!root?.querySelector) return;
    try {
      await this.shell.loadTabSettings(root);
    } catch (error) {
      this.log.warn("Settings page not reloaded after a failed save", { error: error?.message });
    }
  }

  /**
   * A panel that saves itself through OSConfigurationRpc (immediate pages): show the same "Saved" or
   * failure line, but only for a change a person just made (not a page writing on its own).
   */
  watch(method, call) {
    if (!WATCHED_SAVES.has(method) || this.inPanelSave) return call;
    if (this.savesPanel() || this.now() - this.lastUserChangeAt > USER_CHANGE_WINDOW_MS) return call;
    return Promise.resolve(call).then((result) => {
      if (result && typeof result === "object" && result.ok === false) this.failedImmediate(result.error || this.t("Could not save that change."));
      else {
        this.setState("saved", { panelId: this.shell.activeTab || null, ok: true, at: this.now() });
        this.shell.showStatus?.(this.t("Saved"), "success");
      }
      return result;
    }, (error) => {
      this.failedImmediate(error?.message || String(error));
      throw error;
    });
  }

  /** A page's own save failed: say why and show the stored values again. */
  failedImmediate(reason) {
    this.log.warn("Settings change not saved", { panelId: this.shell.activeTab || null, error: reason });
    this.setState("failed", { panelId: this.shell.activeTab || null, ok: false, error: reason, at: this.now() });
    this.shell.showStatus?.(this.t("Couldn't save: {reason}", { reason }), "error");
    // Not awaited: the page's own error handling runs first, then the page reloads.
    setTimeout(() => { this.revert(this.shell.activePanelInstance); }, 0);
  }
}

export default SettingsChangeSaver;
