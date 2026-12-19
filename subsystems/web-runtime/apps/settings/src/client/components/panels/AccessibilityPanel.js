// Settings > Accessibility. Every control here is one setting in the "accessibility"
// group (settings-schema.json), so the Assistant changes exactly the same things by voice or
// text ("turn on the magnifier", "make the pointer bigger", "turn on live captions", "turn on the
// screen reader").
// The magnifier and colour filters are drawn by the compositor (appmage-a11y plugin); text size,
// contrast and reduce motion stay in Appearance, linked from here.
const STYLE_ID = "settings-accessibility-style";
const STYLES = `
  .a11yp { display: flex; flex-direction: column; gap: 14px; }
  .a11yp-card { border: 1px solid var(--os-border-color, rgba(127,127,127,.25)); border-radius: var(--os-card-radius);
    padding: 14px 16px; background: var(--os-surface-1, transparent); display: flex; flex-direction: column; gap: 12px; }
  .a11yp-card h2 { margin: 0; font-size: var(--os-text-md, 15px); font-weight: var(--os-weight-semibold, 600); display: flex; align-items: center; gap: 8px; }
  .a11yp-card h2 i { color: var(--os-accent, var(--bs-primary)); }
  .a11yp-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .a11yp-row[hidden] { display: none; }
  .a11yp-info { display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; flex: 1 1 260px; }
  .a11yp-label { font-weight: var(--os-weight-semibold, 600); font-size: var(--os-text-sm); }
  .a11yp-desc { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .a11yp-switch { inline-size: 20px; block-size: 20px; flex: none; cursor: pointer; accent-color: var(--os-accent); }
  .a11yp-select { min-inline-size: 200px; }
  .a11yp-range { display: flex; align-items: center; gap: 10px; flex: 0 1 260px; min-inline-size: 180px; }
  .a11yp-range input { flex: 1; }
  .a11yp-range output { min-inline-size: 36px; text-align: end; font-weight: var(--os-weight-semibold, 600); font-size: var(--os-text-sm); }
  .a11yp-status { font-size: var(--os-text-xs); display: inline-flex; align-items: center; gap: 6px; color: var(--os-text-secondary); }
  .a11yp-status[data-listening="true"] { color: var(--os-danger, #dc3545); }
  .a11yp-status[data-listening="true"]::before { content: ""; inline-size: 8px; block-size: 8px; border-radius: 50%; background: currentColor; }
  .a11yp-keys { font-size: var(--os-text-xs); color: var(--os-text-secondary); }
  .a11yp-keys kbd { font: inherit; padding: 1px 6px; border-radius: var(--os-radius-sm, 6px); border: 1px solid var(--os-border-color, rgba(127,127,127,.35)); }
  [data-os-size="phone"] .a11yp-select, [data-os-size="phone"] .a11yp-range { flex-basis: 100%; min-inline-size: 0; }
`;

export const COLOR_FILTERS = Object.freeze([
  ["none", "None"],
  ["invert", "Inverted colours"],
  ["grayscale", "Greyscale"],
  ["grayscale-inverted", "Greyscale inverted"],
  ["deuteranopia", "Red-green (green weak, deuteranopia)"],
  ["protanopia", "Red-green (red weak, protanopia)"],
  ["tritanopia", "Blue-yellow (tritanopia)"],
]);
export const POINTER_SIZES = Object.freeze([["normal", "Normal"], ["large", "Large"], ["larger", "Larger"], ["largest", "Largest"]]);
export const MAGNIFIER_FOLLOW = Object.freeze([["pointer", "The pointer"], ["focus", "The pointer and keyboard focus"]]);
export const MAGNIFIER_MODES = Object.freeze([["full", "Whole screen"], ["lens", "Lens around the pointer"]]);
export const CAPTION_SOURCES = Object.freeze([["system", "Sound from this computer"], ["microphone", "Microphone (people near you)"]]);

const esc = (value) => String(value ?? "").replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export default class AccessibilityPanel {
  static id = "accessibility";
  static label = "Accessibility";
  static icon = "bi bi-universal-access-circle";
  static position = 15;
  static adminOnly = false;
  static immediate = true;

  get log() {
    return this.shell?.log || (this._log ||= new window.Logger("AccessibilityPanel"));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    return window.translationManager?.t ? window.translationManager.t(key, replacements) : key;
  }

  _options(list, current) {
    return list.map(([value, label]) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(this.t(label))}</option>`).join("");
  }

  _switchRow({ id, key, label, desc, on }) {
    return `
      <div class="a11yp-row settings-row" data-setting-key="${esc(key)}">
        <label class="a11yp-info" for="${id}">
          <span class="a11yp-label">${esc(this.t(label))}</span>
          <span class="a11yp-desc">${esc(this.t(desc))}</span>
        </label>
        <input type="checkbox" role="switch" class="a11yp-switch" id="${id}" data-key="${esc(key)}" ${on ? "checked" : ""}>
      </div>`;
  }

  _selectRow({ id, key, label, desc, list, current }) {
    return `
      <div class="a11yp-row settings-row" data-setting-key="${esc(key)}">
        <label class="a11yp-info" for="${id}">
          <span class="a11yp-label">${esc(this.t(label))}</span>
          <span class="a11yp-desc">${esc(this.t(desc))}</span>
        </label>
        <select class="settings-select form-select a11yp-select" id="${id}" data-key="${esc(key)}">${this._options(list, current)}</select>
      </div>`;
  }

  async render(shell, container) {
    this.shell = shell;
    if (typeof document !== "undefined" && !document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES;
      document.head.appendChild(style);
    }
    const s = await shell.rpc("OSConfigurationRpc.getSettings", { name: "accessibility" }).catch(() => ({})) || {};
    const zoom = Math.min(8, Math.max(2, Number(s.magnifierZoom) || 2));
    const lensSize = Math.min(800, Math.max(200, Number(s.magnifierLensSize) || 400));
    container.innerHTML = `
      <div class="a11yp" data-accessibility-panel>
        <section class="a11yp-card" aria-labelledby="a11yp-vision">
          <h2 id="a11yp-vision"><i class="bi bi-eye-fill" aria-hidden="true"></i>${esc(this.t("Seeing"))}</h2>
          ${this._switchRow({ id: "a11y-screen-reader", key: "screenReader", label: "Screen reader", desc: "Reads out what is on the screen and what you focus (Orca). Super+Alt+S turns it on or off.", on: s.screenReader === true })}
          ${this._switchRow({ id: "a11y-magnifier", key: "magnifier", label: "Magnifier", desc: "Zoom in on the screen around the pointer.", on: s.magnifier === true })}
          <div class="a11yp-row settings-row" data-setting-key="magnifierZoom">
            <label class="a11yp-info" for="a11y-magnifier-zoom">
              <span class="a11yp-label">${esc(this.t("Zoom level"))}</span>
              <span class="a11yp-keys">${this.t("Zoom any time with {zoom}, or {scroll}. {reset} resets it.", { zoom: '<kbd data-i18n-skip>Super</kbd>+<kbd data-i18n-skip>Alt</kbd>+<kbd data-i18n-skip>=</kbd> / <kbd data-i18n-skip>-</kbd>', scroll: `<kbd data-i18n-skip>Super</kbd>+<kbd data-i18n-skip>Alt</kbd>+${this.t("scroll")}`, reset: '<kbd data-i18n-skip>Super</kbd>+<kbd data-i18n-skip>Alt</kbd>+<kbd data-i18n-skip>0</kbd>' })}</span>
            </label>
            <div class="a11yp-range">
              <input type="range" class="settings-slider" id="a11y-magnifier-zoom" data-key="magnifierZoom" min="2" max="8" step="1" value="${zoom}" aria-valuetext="${zoom}×">
              <output for="a11y-magnifier-zoom" id="a11y-magnifier-zoom-value">${zoom}×</output>
            </div>
          </div>
          ${this._selectRow({ id: "a11y-magnifier-follow", key: "magnifierFollow", label: "Magnifier follows", desc: "What the magnifier keeps in view. With keyboard focus, a window you switch to with the keyboard, and the text cursor as you type, stay centred until the pointer moves.", list: MAGNIFIER_FOLLOW, current: s.magnifierFollow || "pointer" })}
          ${this._selectRow({ id: "a11y-magnifier-mode", key: "magnifierMode", label: "Magnifier view", desc: "Zoom the whole screen, or only a lens around the pointer.", list: MAGNIFIER_MODES, current: s.magnifierMode || "full" })}
          <div class="a11yp-row settings-row" data-setting-key="magnifierLensSize" ${s.magnifierMode === "lens" ? "" : "hidden"} id="a11y-lens-size-row">
            <label class="a11yp-info" for="a11y-magnifier-lens-size">
              <span class="a11yp-label">${esc(this.t("Lens size"))}</span>
            </label>
            <div class="a11yp-range">
              <input type="range" class="settings-slider" id="a11y-magnifier-lens-size" data-key="magnifierLensSize" min="200" max="800" step="50" value="${lensSize}" aria-valuetext="${lensSize} px">
              <output for="a11y-magnifier-lens-size" id="a11y-magnifier-lens-size-value">${lensSize} px</output>
            </div>
          </div>
          ${this._selectRow({ id: "a11y-color-filter", key: "colorFilter", label: "Colour filter", desc: "Change the colours of the whole screen, for colour blindness or to cut glare.", list: COLOR_FILTERS, current: s.colorFilter || "none" })}
          ${this._selectRow({ id: "a11y-cursor-size", key: "cursorSize", label: "Pointer size", desc: "A bigger mouse pointer is easier to find.", list: POINTER_SIZES, current: s.cursorSize || "normal" })}
          <div class="a11yp-row settings-row">
            <div class="a11yp-info">
              <span class="a11yp-label">${esc(this.t("Contrast and motion"))}</span>
              <span class="a11yp-desc">${esc(this.t("High contrast and reduce motion are in Appearance. To make everything bigger, change the scale in Display."))}</span>
            </div>
            <button type="button" class="os-button theme-btn theme-btn-secondary" id="a11y-open-appearance">${esc(this.t("Open Appearance"))}</button>
          </div>
        </section>
        <section class="a11yp-card" aria-labelledby="a11yp-hearing">
          <h2 id="a11yp-hearing"><i class="bi bi-badge-cc-fill" aria-hidden="true"></i>${esc(this.t("Hearing"))}</h2>
          ${this._switchRow({ id: "a11y-live-captions", key: "liveCaptions", label: "Live captions", desc: "Show what is being said as text on screen. Uses your speech-to-text account or the local engine; nothing is saved.", on: s.liveCaptions === true })}
          ${this._selectRow({ id: "a11y-captions-source", key: "liveCaptionsSource", label: "Captions listen to", desc: "The computer's own sound (videos, calls) or the microphone.", list: CAPTION_SOURCES, current: s.liveCaptionsSource || "system" })}
          <div class="a11yp-row"><span class="a11yp-status" id="a11y-captions-status" role="status" aria-live="polite" data-listening="false"></span></div>
        </section>
        <section class="a11yp-card" aria-labelledby="a11yp-voice">
          <h2 id="a11yp-voice"><i class="bi bi-mic-fill" aria-hidden="true"></i>${esc(this.t("Voice control"))}</h2>
          <div class="a11yp-row">
            <div class="a11yp-info">
              <span class="a11yp-label">${esc(this.t("Control everything by voice with the Assistant"))}</span>
              <span class="a11yp-desc">${esc(this.t("Say the wake word, or press Super+A, then ask: “open Files”, “turn on the magnifier”, “make the pointer bigger”, “read my notifications”. The Assistant changes the same settings as this page."))}</span>
            </div>
            <button type="button" class="os-button theme-btn theme-btn-secondary" id="a11y-open-assistant-settings">${esc(this.t("Assistant settings"))}</button>
          </div>
        </section>
      </div>`;
    this._refreshCaptions();
  }

  async _refreshCaptions() {
    const status = this.container?.querySelector?.("#a11y-captions-status") || (typeof document !== "undefined" ? document.getElementById("a11y-captions-status") : null);
    if (!status) return;
    try {
      const state = await this.shell.rpc("LiveCaptionRpc.getState", {});
      status.dataset.listening = String(Boolean(state?.listening));
      status.textContent = state?.error ? this.t(state.error)
        : state?.listening ? this.t("Captions are listening now.")
        : state?.enabled ? this.t("Captions are starting…") : this.t("Captions are off.");
    } catch (error) {
      status.textContent = "";
      this.log.debug?.("Live captions state not read", { error: error?.message });
    }
  }

  async _save(key, value) {
    const shell = this.shell;
    try {
      const result = await shell.rpc("OSConfigurationRpc.setSetting", { group: "accessibility", key, value });
      if (result?.ok === false) throw new Error(result.error || this.t("Could not save"));
      shell.showStatus?.(this.t("Saved"), "success");
      if (key === "liveCaptions" || key === "liveCaptionsSource") setTimeout(() => this._refreshCaptions(), 1200);
    } catch (err) {
      this.log.warn("Accessibility setting failed", { key, error: err?.message });
      shell.showStatus?.(err?.message || this.t("Could not save"), "error");
    }
  }

  async bindEvents(shell, container) {
    this.shell = shell;
    this.container = container;
    container.querySelectorAll(".a11yp-switch").forEach((input) => {
      input.addEventListener("change", () => this._save(input.dataset.key, input.checked));
    });
    container.querySelectorAll(".a11yp-select").forEach((select) => {
      select.addEventListener("change", () => {
        this._save(select.dataset.key, select.value);
        if (select.dataset.key === "magnifierMode") {
          const row = container.querySelector("#a11y-lens-size-row");
          if (row) row.hidden = select.value !== "lens";
        }
      });
    });
    const lens = container.querySelector("#a11y-magnifier-lens-size");
    const lensOut = container.querySelector("#a11y-magnifier-lens-size-value");
    lens?.addEventListener("input", () => {
      if (lensOut) lensOut.textContent = `${lens.value} px`;
      lens.setAttribute("aria-valuetext", `${lens.value} px`);
    });
    lens?.addEventListener("change", () => this._save("magnifierLensSize", Number(lens.value)));
    const zoom = container.querySelector("#a11y-magnifier-zoom");
    const zoomOut = container.querySelector("#a11y-magnifier-zoom-value");
    zoom?.addEventListener("input", () => {
      if (zoomOut) zoomOut.textContent = `${zoom.value}×`;
      zoom.setAttribute("aria-valuetext", `${zoom.value}×`);
    });
    zoom?.addEventListener("change", () => this._save("magnifierZoom", Number(zoom.value)));
    container.querySelector("#a11y-open-appearance")?.addEventListener("click", () => shell.openPanel?.("appearance"));
    container.querySelector("#a11y-open-assistant-settings")?.addEventListener("click", () => shell.openPanel?.("ai-agent"));
    this._refreshCaptions();
  }

  /** Changes apply immediately (immediate panel); nothing is held back for Apply. */
  async save() {
    return true;
  }

  destroy() {
    this.container = null;
  }
}
