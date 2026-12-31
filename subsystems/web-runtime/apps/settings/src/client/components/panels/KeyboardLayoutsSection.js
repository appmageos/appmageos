import { PersonError } from "../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";

const MOST = 4; // what the keyboard system (xkb) can hold at once
const SWITCH_KEYS = [["super-space", "Super + Space"], ["alt-shift", "Alt + Shift"], ["ctrl-shift", "Ctrl + Shift"], ["caps-lock", "Caps Lock"]];
const FAILED = {
  KEYBOARD_LAYOUT_UNKNOWN: "This keyboard layout is not available on this computer.",
  KEYBOARD_NOT_SAVED: "The keyboard layouts could not be saved. Try again.",
};

/** The person's keyboard layouts in Language & Region: their order, adding, removing, and the switch key. */
export class KeyboardLayoutsSection {
  constructor({ shell, panel }) {
    this.shell = shell;
    this.panel = panel;
    this.state = null;
    this.changed = false;
  }

  get log() { return this.panel.log; }

  t(key, values) { return this.shell.t(key, values); }

  async load() {
    try {
      const state = await this.shell.rpc("OSConfigurationRpc.getKeyboardState");
      const layouts = state?.layouts?.length ? state.layouts : state?.layout ? [{ layout: state.layout, variant: state.variant || "" }] : [];
      this.state = layouts.length ? { layouts: layouts.map((entry) => ({ ...entry })), switchKey: state.switchKey || "", all: state.layoutsList || [] } : null;
    } catch (error) {
      this.log.warn("The keyboard layouts were not read", { code: error?.code });
      this.state = null;
    }
  }

  nameOf({ layout, variant }) {
    const entry = this.state.all.find((one) => one.code === layout);
    return (variant ? entry?.variants?.find((one) => one.code === variant)?.name : entry?.name) || (variant ? `${layout} (${variant})` : layout);
  }

  attach(host) {
    if (!host) return;
    this.host = host;
    host.addEventListener("click", (event) => {
      const button = event.target.closest?.("button[data-keyboard-action]");
      if (button && !button.disabled) this.act(button.dataset.keyboardAction, Number(button.dataset.index));
    });
    host.addEventListener("change", (event) => {
      if (event.target.id === "keyboard-layout-add-select") { event.stopPropagation(); this.drawVariants(); }
      else if (event.target.id === "keyboard-layout-add-variant") event.stopPropagation();
      else if (event.target.id === "keyboard-switch-key") { this.state.switchKey = event.target.value; this.edited(); }
    });
    this.draw();
  }

  act(action, index) {
    const { layouts } = this.state;
    if (action === "add") {
      const layout = this.host.querySelector("#keyboard-layout-add-select")?.value;
      const variant = this.host.querySelector("#keyboard-layout-add-variant")?.value || "";
      if (!layout || layouts.length >= MOST || layouts.some((entry) => entry.layout === layout && entry.variant === variant)) return;
      layouts.push({ layout, variant });
    } else if (action === "remove") {
      if (layouts.length < 2) return;
      layouts.splice(index, 1);
    } else if (action === "up") {
      layouts.splice(index - 1, 0, ...layouts.splice(index, 1));
    } else return;
    this.draw();
    this.edited();
  }

  edited() {
    this.changed = true;
    this.shell.changed?.();
  }

  draw() {
    if (!this.host) return;
    if (!this.state) { this.host.innerHTML = `<p class="row-desc" role="status">${escapeHtml(this.t("The keyboard layouts could not be read. Try again."))}</p>`; return; }
    const { layouts, switchKey, all } = this.state;
    const action = (name, index, icon, words, disabled) => `<button type="button" class="settings-btn" data-keyboard-action="${name}" data-index="${index}" title="${escapeHtml(words)}" aria-label="${escapeHtml(words)}" ${disabled ? "disabled" : ""}><i class="bi ${icon}" aria-hidden="true"></i></button>`;
    const row = "display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;";
    const small = "font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));";
    const rows = layouts.map((entry, index) => {
      const name = this.nameOf(entry);
      return `<div class="settings-row" role="listitem" data-keyboard-layout="${escapeHtml(entry.layout)}" style="${row}">
        <div class="row-info" style="display: flex; flex-direction: column;"><span class="row-label" style="font-weight: 600;">${escapeHtml(name)}</span>${index === 0 && layouts.length > 1 ? `<span class="row-desc" style="${small}">${escapeHtml(this.t("Used first after you sign in"))}</span>` : ""}</div>
        <div style="display: flex; gap: 6px;">${action("up", index, "bi-arrow-up", this.t("Move {name} up", { name }), index === 0)}${action("remove", index, "bi-trash", this.t("Remove {name}", { name }), layouts.length < 2)}</div>
      </div>`;
    }).join("");
    const custom = switchKey === "other" ? `<option value="other" selected disabled>${escapeHtml(this.t("Your own setting"))}</option>` : "";
    const keyRow = layouts.length > 1 ? `<div class="settings-row" style="${row}">
        <div class="row-info" style="display: flex; flex-direction: column;"><label class="row-label" for="keyboard-switch-key" style="font-weight: 600;">${escapeHtml(this.t("Key that switches the layout"))}</label><span class="row-desc" style="${small}">${escapeHtml(this.t("The panel shows the active layout; you can also click it there."))}</span></div>
        <select class="settings-select form-select" id="keyboard-switch-key" style="max-width: 220px;">${custom}${SWITCH_KEYS.map(([code, name]) => `<option value="${code}" ${code === switchKey ? "selected" : ""}>${escapeHtml(this.t(name))}</option>`).join("")}</select>
      </div>` : "";
    const addRow = layouts.length < MOST && all.length ? `<div class="settings-row" style="${row}">
        <div class="row-info" style="display: flex; flex-direction: column;"><label class="row-label" for="keyboard-layout-add-select" style="font-weight: 600;">${escapeHtml(this.t("Add a keyboard layout"))}</label><span class="row-desc" style="${small}">${escapeHtml(this.t("User names and shortcuts need the letters a to z. If none of your layouts has them, English (US) is added."))}</span></div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
          <select class="settings-select form-select" id="keyboard-layout-add-select" style="max-width: 220px;"><option value="">${escapeHtml(this.t("Choose…"))}</option>${all.map((entry) => `<option value="${escapeHtml(entry.code)}" data-i18n-skip>${escapeHtml(entry.name || entry.code)}</option>`).join("")}</select>
          <select class="settings-select form-select" id="keyboard-layout-add-variant" aria-label="${escapeHtml(this.t("Keyboard variant"))}" style="max-width: 220px;" hidden></select>
          <button type="button" class="settings-btn settings-btn-primary" data-keyboard-action="add" disabled>${escapeHtml(this.t("Add"))}</button>
        </div>
      </div>` : "";
    this.host.innerHTML = `<div role="list">${rows}</div>${keyRow}${addRow}`;
    this.drawVariants();
  }

  drawVariants() {
    const select = this.host.querySelector("#keyboard-layout-add-variant");
    if (!select) return;
    const picked = this.host.querySelector("#keyboard-layout-add-select").value;
    const add = this.host.querySelector('[data-keyboard-action="add"]');
    if (add) add.disabled = !picked;
    const entry = this.state.all.find((one) => one.code === picked);
    select.hidden = !entry?.variants?.length;
    select.innerHTML = [{ code: "", name: entry?.name || "" }, ...(entry?.variants || [])].map((variant) => `<option value="${escapeHtml(variant.code)}" data-i18n-skip>${escapeHtml(variant.name)}</option>`).join("");
  }

  /** Saves what changed and shows what was saved; throws in the person's words when it was not. */
  async save() {
    if (!this.changed || !this.state) return;
    const { layouts, switchKey } = this.state;
    this.changed = false;
    try {
      const saved = await this.shell.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts, ...(SWITCH_KEYS.some(([code]) => code === switchKey) ? { switchKey } : {}) });
      // Something else was picked while this was being saved: that save shows the list.
      if (this.changed) return;
      Object.assign(this.state, { layouts: saved.layouts, switchKey: saved.switchKey });
      this.draw();
    } catch (error) {
      const code = error?.code || error?.error?.code;
      this.log.warn("The keyboard layouts were not saved", { code });
      throw new PersonError(this.t(FAILED[code] || FAILED.KEYBOARD_NOT_SAVED));
    }
  }
}
