import { ShortcutRecorder, appMenuKeys, keysOf, shortcutName, shortcutProblem } from "@appmage/app-sdk/component";

const APP_MENU = "app_menu";
const WINDOW_SHORTCUTS = new Set(["close_window", "minimize_window", "maximize_window", "snap_left", "snap_right",
  "window_monitor_left", "window_monitor_right", "window_monitor_up", "window_monitor_down", "next_window", "previous_window",
  "window_menu", "show_desktop", "workspace_left", "workspace_right", "workspace_overview", APP_MENU]);
const RECORDER_LIMIT_MS = 60000;

/**
 * The global shortcuts as the desktop has them now. Setting one goes through OSConfigurationRpc.setShortcut, which
 * writes it where the compositor reads it and reads it back; this page never claims a shortcut the desktop has not taken.
 */
export default class KeyboardPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("KeyboardPanel") : (window.Logger ? new window.Logger("KeyboardPanel") : console));
  }

  static id = "keyboard";
  static label = "Keyboard Shortcuts";
  static icon = "bi bi-keyboard-fill";
  static position = 100;
  static adminOnly = false;
  static immediate = true; // Each change is saved by the page itself

  constructor() {
    this.shortcuts = [];
    this.used = [];
    this.xkbOptions = "";
    this.letters = {}; // what is printed on this keyboard's keys (ShortcutKeys.js)
    this.closeRecorder = null;
  }

  async render(shell, container) {
    this.shell = shell;
    let failed = false;
    try {
      this.take(await shell.rpc("OSConfigurationRpc.getGlobalShortcuts", {}));
    } catch (error) {
      failed = true;
      this.log.warn("Keyboard shortcuts unavailable", { error: error?.message });
    }
    const rows = (wanted) => this.shortcuts.filter((shortcut) => WINDOW_SHORTCUTS.has(shortcut.id) === wanted).map((shortcut) => this.rowHtml(shell, shortcut)).join("");
    container.innerHTML = `
      <div class="settings-group glass">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 12px;">
          <div>
            <h3 class="group-title" data-i18n="System Keybindings">${shell.t("System Keybindings")}</h3>
            <span data-i18n="Customizable global keyboard shortcuts for system actions" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Customizable global keyboard shortcuts for system actions")}</span>
          </div>
          <button class="settings-btn" id="btn-reset-shortcuts" data-i18n="Reset All to Defaults" style="font-size: var(--os-text-xs); height: 32px;"${failed ? " disabled" : ""}>
            <i class="bi bi-arrow-counterclockwise"></i> ${shell.t("Reset All to Defaults")}
          </button>
        </div>
        ${failed ? `<p role="alert">${shell.t("The shortcuts could not be read. Try again.")}</p>` : ""}
        <div class="shortcuts-list" style="display: flex; flex-direction: column; gap: 8px; margin-top: 12px;">${rows(false)}</div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Window Management Shortcuts">${shell.t("Window Management Shortcuts")}</h3>
        <span data-i18n="Key combinations for managing and snapping active windows" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 12px;">${shell.t("Key combinations for managing and snapping active windows")}</span>
        <div class="shortcuts-list" style="display: flex; flex-direction: column; gap: 8px;">${rows(true)}</div>
      </div>
    `;
  }

  take(state) {
    this.shortcuts = state?.shortcuts || [];
    this.used = state?.used || [];
    this.xkbOptions = state?.xkbOptions || "";
    this.letters = state?.letters || {};
  }

  nameOf(shell, item) {
    return shortcutName({ id: item.name || item.id, does: item.does }, (text, values) => shell.t(text, values));
  }

  rowHtml(shell, shortcut) {
    const name = shell.escapeHtml(this.nameOf(shell, shortcut));
    const reset = shell.escapeHtml(shell.t("Reset to default"));
    return `
      <div class="settings-row" style="padding: 10px 16px;">
        <span>${name}</span>
        <span style="display: flex; gap: 8px; align-items: center;">
          ${shortcut.changed ? `<button class="settings-btn btn-reset-shortcut" data-action="${shell.escapeHtml(shortcut.id)}" title="${reset}" aria-label="${reset}: ${name}"><i class="bi bi-arrow-counterclockwise"></i></button>` : ""}
          <button class="settings-btn btn-record-shortcut" data-action="${shell.escapeHtml(shortcut.id)}" style="min-width: 140px; justify-content: center; font-family: var(--app-font-terminal); font-size: var(--os-text-sm);">
            ${shell.escapeHtml(shortcut.keys || shell.t("None"))}
          </button>
        </span>
      </div>`;
  }

  /** Draws the page again with its controls bound. render() only draws: the shell binds what it draws. */
  async redraw(shell, container) {
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  bindEvents(shell, container) {
    const byId = (button) => this.shortcuts.find((shortcut) => shortcut.id === button.dataset.action);
    container.querySelectorAll(".btn-record-shortcut").forEach((button) => {
      button.addEventListener("click", () => this.showShortcutRecorderModal(shell, byId(button), container));
    });
    container.querySelectorAll(".btn-reset-shortcut").forEach((button) => {
      button.addEventListener("click", () => this.apply(shell, container, "OSConfigurationRpc.setShortcut", { id: button.dataset.action, keys: null }));
    });
    container.querySelector("#btn-reset-shortcuts")?.addEventListener("click", () => this.apply(shell, container, "OSConfigurationRpc.resetShortcuts", {}));
  }

  /** Why these keys cannot be used, in the person's language. problem: { code, by } (shortcutProblem, or the server's refusal). */
  problemText(shell, problem, keys) {
    switch (problem.code) {
      case "used": return shell.t("{keys} is already used: {action}. Choose other keys, or change that shortcut first.", { keys, action: this.nameOf(shell, problem.by) });
      case "text": return shell.t("{keys} is used for typing and selecting text. Choose another shortcut.", { keys });
      case "layout": return shell.t("{keys} switches the keyboard layout. Choose another shortcut.", { keys });
      case "system": return shell.t("{keys} is reserved by the system. Choose another shortcut.", { keys });
      case "app": return shell.t("Apps do not see the Super key, so {keys} cannot open the app menu. Choose another shortcut.", { keys });
      case "invalid": return shell.t("This key cannot be used in a shortcut.");
      default: return shell.t("The shortcut could not be saved. Try again.");
    }
  }

  /** Save one change, show what the desktop has afterwards, and say so when it did not take it. Returns true when it did. */
  async apply(shell, container, method, params) {
    let result = null;
    try {
      result = await shell.rpc(method, params);
    } catch (error) {
      this.log.warn("Shortcut not saved", { error: error?.message });
    }
    if (result?.ok && (params.id === APP_MENU || method.endsWith("resetShortcuts"))) this.tellAppMenu(params.id ? result.value : null);
    if (!result?.ok) {
      const code = String(result?.code || "").replace(/^SHORTCUT_/u, "").toLowerCase();
      const wanted = this.shortcuts.find((shortcut) => shortcut.id === params.id);
      const keys = params.keys ? keysOf(params.keys, this.letters) : this.nameOf(shell, wanted || { id: "" });
      shell.showStatus?.(this.problemText(shell, { code: code === "used" && !result.usedBy ? "" : code, by: result?.usedBy }, keys), "error");
    }
    await this.redraw(shell, container);
    return Boolean(result?.ok);
  }

  /** Apps listen for their menu key themselves (OsAppShellBase); without keys it is the default again. */
  tellAppMenu(shortcut) {
    const keys = shortcut ? appMenuKeys(shortcut, this.letters) : "Alt+M";
    try {
      localStorage.setItem("appmage.shortcut.toggleAppMenu", keys);
      window.dispatchEvent(new CustomEvent("appmage:shortcut-changed", { detail: { action: "toggleAppMenu", shortcut: keys } }));
    } catch (error) {
      this.log.warn("App menu shortcut not passed on", { error: error?.message });
    }
  }

  showShortcutRecorderModal(shell, target, container) {
    this.closeRecorder?.();
    const modal = document.createElement("div");
    modal.className = "shortcut-recorder-overlay";
    modal.style.cssText = `
      position: fixed;
      inset: 0;
      background: color-mix(in srgb, var(--os-scrim-color) 70%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      backdrop-filter: blur(6px);
    `;
    modal.innerHTML = `
      <div class="shortcut-recorder-card glass" role="dialog" aria-modal="true" aria-labelledby="recorder-title" style="background: var(--os-surface-1, var(--bs-secondary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); padding: 24px; width: 420px; max-width: 90%; text-align: center; box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 50%, transparent); display: flex; flex-direction: column; gap: 16px;">
        <h3 id="recorder-title" style="margin: 0; font-size: var(--os-text-md); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));"><span data-i18n="Set Shortcut for">${shell.t("Set Shortcut for")}</span> ${shell.escapeHtml(this.nameOf(shell, target))}</h3>
        <p data-i18n="Press the desired key combination on your keyboard..." style="font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0;">${shell.t("Press the desired key combination on your keyboard...")}</p>

        <div id="recorder-display-box" role="status" style="padding: 16px; border-radius: var(--os-radius-sm); background: var(--os-surface-3, var(--bs-tertiary-bg)); border: 2px dashed var(--os-accent, var(--bs-primary)); font-family: var(--app-font-terminal); font-size: var(--os-text-md); font-weight: 700; color: var(--os-accent, var(--bs-primary)); min-height: 52px; display: flex; align-items: center; justify-content: center;">
          <span data-i18n="Listening for keys...">${shell.t("Listening for keys...")}</span>
        </div>

        <div style="display: flex; gap: 10px; justify-content: flex-end; margin-top: 8px;">
          <button class="settings-btn" id="btn-cancel-recorder" data-i18n="Cancel">${shell.t("Cancel")}</button>
          <button class="settings-btn settings-btn-primary" id="btn-save-recorder" data-i18n="Apply Shortcut" disabled>${shell.t("Apply Shortcut")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const displayBox = modal.querySelector("#recorder-display-box");
    const saveBtn = modal.querySelector("#btn-save-recorder");
    const recorder = new ShortcutRecorder();
    let recorded = null;

    const close = () => {
      clearTimeout(limit);
      window.removeEventListener("keydown", onKeydown, true);
      window.removeEventListener("keyup", onKeyup, true);
      window.removeEventListener("blur", close);
      window.AppMageWindow?.control?.("record-shortcut", { on: false });
      modal.remove();
      this.closeRecorder = null;
    };
    const save = async () => {
      if (!recorded) return;
      const keys = recorded;
      close();
      await this.apply(shell, container, "OSConfigurationRpc.setShortcut", { id: target.id, keys });
    };
    const onKeydown = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const pressed = recorder.keydown(event);
      const alone = pressed.shortcut && !pressed.shortcut.includes("<");
      if (alone && event.code === "Escape") return close();
      if (alone && event.code === "Enter" && recorded) return void save();
      if (event.repeat) return;
      if (pressed.waiting) return;
      const problem = pressed.unknown ? { code: "invalid" } : shortcutProblem(pressed.shortcut, { id: target.id, used: this.used, xkbOptions: this.xkbOptions });
      const keys = keysOf(pressed.shortcut, this.letters);
      recorded = problem ? null : pressed.shortcut;
      displayBox.textContent = problem ? this.problemText(shell, problem, keys) : keys;
      saveBtn.disabled = !recorded;
    };
    const onKeyup = (event) => recorder.keyup(event);
    // The keys of this dialog only: the compositor lets shortcuts through to it until it closes, so it never stays open for long.
    const limit = setTimeout(close, RECORDER_LIMIT_MS);
    this.closeRecorder = close;
    window.AppMageWindow?.control?.("record-shortcut", { on: true });
    // not-a-text-field: records the next keys while its dialog is open; the dialog has no field
    window.addEventListener("keydown", onKeydown, true);
    window.addEventListener("keyup", onKeyup, true); // not-a-text-field: the same dialog
    window.addEventListener("blur", close);
    modal.querySelector("#btn-cancel-recorder").onclick = close;
    saveBtn.onclick = save;
  }

  destroy() {
    this.closeRecorder?.();
  }
}
