import { bindingTakesTextKey } from "@appmage/app-sdk/component";
import {
  ShortcutManager,
  DEFAULT_SHORTCUTS,
  SHORTCUT_LABELS,
  NATIVE_DEFAULT_SHORTCUTS,
  NATIVE_SHORTCUT_LABELS
} from "./helpers/ShortcutManager.js";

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
    this.editingShortcut = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      shell.settings = await shell.rpc("OSConfigurationRpc.getSettings", { name: "keyboard" }) || {};
    } catch (err) {
      this.log.warn("Failed to query keyboard shortcuts:", err);
      shell.settings = {};
    }

    const shortcuts = { ...DEFAULT_SHORTCUTS, ...(shell.settings.shortcuts || {}) };
    const nativeShortcuts = { ...NATIVE_DEFAULT_SHORTCUTS, ...(shell.settings.nativeShortcuts || {}) };
    shell.settings.shortcuts = shortcuts;
    shell.settings.nativeShortcuts = nativeShortcuts;

    container.innerHTML = `
      <div class="settings-group glass">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div>
            <h3 class="group-title" data-i18n="System Keybindings">${shell.t("System Keybindings")}</h3>
            <span data-i18n="Customizable global keyboard shortcuts for system actions" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Customizable global keyboard shortcuts for system actions")}</span>
          </div>
          <button class="settings-btn" id="btn-reset-shortcuts" data-i18n="Reset All to Defaults" style="font-size: var(--os-text-xs); height: 32px;">
            <i class="bi bi-arrow-counterclockwise"></i> ${shell.t("Reset All to Defaults")}
          </button>
        </div>

        <div class="shortcuts-list" style="display: flex; flex-direction: column; gap: 8px; margin-top: 12px;">
          ${Object.entries(SHORTCUT_LABELS).map(([action, label]) => {
            const currentVal = shortcuts[action] || DEFAULT_SHORTCUTS[action] || "";
            const parsed = ShortcutManager.parseShortcut(currentVal, "system");
            const readable = ShortcutManager.formatShortcut(parsed, "native");
            return `
              <div class="settings-row" style="padding: 10px 16px;">
                <span data-i18n="${label}">${shell.t(label)}</span>
                <button class="settings-btn btn-record-shortcut" data-type="system" data-action="${action}" style="min-width: 140px; justify-content: center; font-family: var(--app-font-terminal); font-size: var(--os-text-sm);">
                  ${shell.escapeHtml(readable || "None")}
                </button>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Window Management Shortcuts">${shell.t("Window Management Shortcuts")}</h3>
        <span data-i18n="Key combinations for managing and snapping active windows" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 12px;">${shell.t("Key combinations for managing and snapping active windows")}</span>

        <div class="shortcuts-list" style="display: flex; flex-direction: column; gap: 8px;">
          ${Object.entries(NATIVE_SHORTCUT_LABELS).map(([action, label]) => {
            const currentVal = nativeShortcuts[action] || NATIVE_DEFAULT_SHORTCUTS[action] || "";
            return `
              <div class="settings-row" style="padding: 10px 16px;">
                <span data-i18n="${label}">${shell.t(label)}</span>
                <button class="settings-btn btn-record-shortcut" data-type="native" data-action="${action}" style="min-width: 140px; justify-content: center; font-family: var(--app-font-terminal); font-size: var(--os-text-sm);">
                  ${shell.escapeHtml(currentVal || "None")}
                </button>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `;

    this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    container.querySelectorAll(".btn-record-shortcut").forEach(btn => {
      btn.addEventListener("click", () => {
        const type = btn.dataset.type;
        const action = btn.dataset.action;
        const label = type === "system" ? SHORTCUT_LABELS[action] : NATIVE_SHORTCUT_LABELS[action];
        this.showShortcutRecorderModal(shell, type, action, label, btn);
      });
    });

    const resetBtn = container.querySelector("#btn-reset-shortcuts");
    if (resetBtn) {
      resetBtn.addEventListener("click", async () => {
        shell.settings.shortcuts = { ...DEFAULT_SHORTCUTS };
        shell.settings.nativeShortcuts = { ...NATIVE_DEFAULT_SHORTCUTS };
        await this.save(shell);
        await this.render(shell, container);
      });
    }
  }

  showShortcutRecorderModal(shell, type, action, label, triggerBtn) {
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

    let recorded = { ctrl: false, alt: false, shift: false, super: false, key: "" };

    modal.innerHTML = `
      <div class="shortcut-recorder-card glass" style="background: var(--os-surface-1, var(--bs-secondary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); padding: 24px; width: 420px; max-width: 90%; text-align: center; box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 50%, transparent); display: flex; flex-direction: column; gap: 16px;">
        <h3 style="margin: 0; font-size: var(--os-text-md); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));"><span data-i18n="Set Shortcut for">${shell.t("Set Shortcut for")}</span> ${shell.escapeHtml(shell.t(label))}</h3>
        <p data-i18n="Press the desired key combination on your keyboard..." style="font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0;">${shell.t("Press the desired key combination on your keyboard...")}</p>
        
        <div id="recorder-display-box" style="padding: 16px; border-radius: var(--os-radius-sm); background: var(--os-surface-3, var(--bs-tertiary-bg)); border: 2px dashed var(--os-accent, var(--bs-primary)); font-family: var(--app-font-terminal); font-size: var(--os-text-md); font-weight: 700; color: var(--os-accent, var(--bs-primary)); min-height: 52px; display: flex; align-items: center; justify-content: center;">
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
    const cancelBtn = modal.querySelector("#btn-cancel-recorder");

    const cleanup = () => {
      window.removeEventListener("keydown", handleKeydown);
      modal.remove();
    };

    const handleKeydown = (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape") {
        cleanup();
        return;
      }

      recorded = {
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        super: e.metaKey,
        key: ""
      };

      if (!["Control", "Alt", "Shift", "Meta"].includes(e.key)) {
        recorded.key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
      }

      const formatted = ShortcutManager.formatShortcut(recorded, "native");
      // A global shortcut on a key such as Ctrl+C or Ctrl+Shift+Left would take it from every text field.
      const forText = Boolean(recorded.key) && bindingTakesTextKey(ShortcutManager.formatShortcut(recorded, "system"));
      if (forText) recorded.key = "";
      if (displayBox) {
        displayBox.textContent = forText ? shell.t("{keys} is used for typing and selecting text. Choose another shortcut.", { keys: formatted })
          : formatted || shell.t("Listening for keys...");
      }

      if (saveBtn) {
        saveBtn.disabled = !recorded.key;
      }
    };

    // not-a-text-field: records the next keys while its dialog is open; the dialog has no field
    window.addEventListener("keydown", handleKeydown);

    if (cancelBtn) cancelBtn.onclick = cleanup;
    if (saveBtn) {
      saveBtn.onclick = async () => {
        if (!recorded.key) return;
        const systemFormat = ShortcutManager.formatShortcut(recorded, "system");
        const nativeFormat = ShortcutManager.formatShortcut(recorded, "native");

        if (type === "system") {
          shell.settings.shortcuts[action] = systemFormat;
        } else {
          shell.settings.nativeShortcuts[action] = nativeFormat;
        }

        if (triggerBtn) {
          triggerBtn.textContent = nativeFormat;
        }

        if (shell.settings.nativeShortcuts?.toggleAppMenu) {
          try {
            localStorage.setItem("appmage.shortcut.toggleAppMenu", shell.settings.nativeShortcuts.toggleAppMenu);
            window.dispatchEvent(new CustomEvent("appmage:shortcut-changed", { detail: { action: "toggleAppMenu", shortcut: shell.settings.nativeShortcuts.toggleAppMenu } }));
          } catch {}
        }

        cleanup();
        await this.save(shell);
      };
    }
  }

  async save(shell) {
    if (shell.settings.nativeShortcuts?.toggleAppMenu) {
      try {
        localStorage.setItem("appmage.shortcut.toggleAppMenu", shell.settings.nativeShortcuts.toggleAppMenu);
        window.dispatchEvent(new CustomEvent("appmage:shortcut-changed", { detail: { action: "toggleAppMenu", shortcut: shell.settings.nativeShortcuts.toggleAppMenu } }));
      } catch {}
    }
    return shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "keyboard",
      settings: {
        shortcuts: shell.settings.shortcuts,
        nativeShortcuts: shell.settings.nativeShortcuts
      }
    });
  }
}
