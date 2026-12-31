import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase, fieldOwnsKey } from "@appmage/app-sdk/component";
import { nextIndex } from "./shortcutSheetKeys.js";

/**
 * Super+P: how the connected displays are used together, and presentation mode. Four choices, each drawn as the two
 * screens it lights. The one in use has the focus, so Home and Enter bring the first screen back without seeing it.
 */
const MODES = ["first", "mirror", "extend", "second"];

export class OsDisplayModes extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    this.state = null;
    this.busy = false;
    this.error = "";
  }

  async render() {
    this.applyStyles();
    this.element = this.el("section", "os-display-modes");
    this.element.addEventListener("keydown", (event) => this.onKeyDown(event));
    this.element.addEventListener("click", (event) => this.onClick(event));
    const socket = this.appClient?.socket;
    this._onDisplays = () => { if (this.element?.offsetParent !== null) void this.load(); };
    socket?.on?.("displays-changed", this._onDisplays);
    this._socket = socket;
    return this.element;
  }

  destroy() {
    this._socket?.off?.("displays-changed", this._onDisplays);
    super.destroy?.();
  }

  async activate() {
    if (!this.element) return;
    this.busy = false;
    this.error = "";
    this.draw();
    await this.load();
    requestAnimationFrame(() => this.focusCurrent());
  }

  async load() {
    this.state = await this.rpc("OSConfigurationRpc.getDisplayMode").catch((error) => {
      this.log.warn("Display modes unavailable", { error: error?.message });
      this.error = this.t("Could not read the displays.");
      return null;
    });
    const focused = this.element.contains(document.activeElement) ? document.activeElement?.dataset?.key : null;
    this.draw();
    if (focused) this.element.querySelector(`[data-key="${focused}"]`)?.focus();
  }

  title(mode) {
    switch (mode) {
      case "first": return this.state?.laptop ? this.t("Laptop screen only") : this.t("Main display only");
      case "mirror": return this.t("Same picture on all");
      case "extend": return this.t("Extend the desktop");
      default: return this.t("Second display only");
    }
  }

  /** Whether a choice can be made now: another display is there, and the closed lid allows it. */
  offered(mode) {
    return !this.busy && Boolean(this.state?.modes?.includes(mode)) && (!this.state.lidClosed || mode === "second");
  }

  note() {
    if (this.error) return this.error;
    if (!this.state) return "";
    if (!this.state.modes.length) return this.t("Connect another display to use these.");
    return this.state.lidClosed ? this.t("The laptop screen stays off while the lid is closed.") : "";
  }

  draw() {
    const now = this.state?.lidClosed ? "second" : this.state?.mode;
    const tiles = MODES.map((mode) => `
      <button type="button" class="odm-tile" role="radio" data-key="${mode}" data-mode="${mode}" aria-checked="${now === mode}" ${this.offered(mode) ? "" : 'aria-disabled="true"'} tabindex="${(now || "first") === mode ? 0 : -1}">
        <span class="odm-screens odm-${mode}" aria-hidden="true"><i></i><i></i></span>
        <span>${escapeHtml(this.title(mode))}</span>
      </button>`).join("");
    const presenting = Boolean(this.state?.presentation);
    this.element.innerHTML = `<div class="odm-card" role="dialog" aria-modal="true" aria-labelledby="odm-heading">
      <h1 id="odm-heading">${escapeHtml(this.t("Displays"))}</h1>
      <div class="odm-tiles" role="radiogroup" aria-labelledby="odm-heading">${tiles}</div>
      <p class="odm-note" role="status" ${this.note() ? "" : "hidden"}>${escapeHtml(this.note())}</p>
      <button type="button" class="odm-present" role="switch" data-key="present" aria-checked="${presenting}" ${this.state && !this.busy ? "" : 'aria-disabled="true"'}>
        <span class="odm-text"><b>${escapeHtml(this.t("Presentation mode"))}</b><small>${escapeHtml(this.t("The screen stays on and notifications wait."))}</small></span>
        <span class="odm-switch" aria-hidden="true"></span>
      </button>
    </div>`;
  }

  focusCurrent() {
    (this.element.querySelector('.odm-tile[aria-checked="true"]') || this.element.querySelector(this.state?.modes?.length ? ".odm-tile" : ".odm-present"))?.focus();
  }

  onClick(event) {
    const target = event.target.closest?.("button");
    if (!target || target.getAttribute("aria-disabled") === "true") return;
    if (target.dataset.mode) void this.choose(target.dataset.mode);
    else void this.present(target.getAttribute("aria-checked") !== "true");
  }

  onKeyDown(event) {
    if (fieldOwnsKey(event)) return;
    const tiles = [...this.element.querySelectorAll(".odm-tile")];
    const index = tiles.indexOf(document.activeElement);
    if (index < 0) return;
    const rtl = getComputedStyle(this.element).direction === "rtl";
    const key = { ArrowLeft: rtl ? "ArrowDown" : "ArrowUp", ArrowRight: rtl ? "ArrowUp" : "ArrowDown" }[event.key] || event.key;
    const next = nextIndex(key, index, tiles.length);
    if (next === null) return;
    event.preventDefault();
    tiles[Math.max(0, next)].focus();
  }

  async choose(mode) {
    this.busy = true;
    this.error = "";
    const result = await this.rpc("OSConfigurationRpc.setDisplayMode", { mode }).catch((error) => ({ ok: false, error: error?.message }));
    this.busy = false;
    if (result?.ok) { this.close(); return; }
    this.log.warn("Display mode not changed", { mode, error: result?.error });
    await this.load();
    this.error = result?.code === "TOO_MANY_DISPLAYS" ? this.t("The graphics card can't run one more display. Turn another one off first.")
      : this.t("The displays could not be changed. The previous setting is still in use.");
    this.draw();
    this.element.querySelector(`[data-key="${mode}"]`)?.focus();
  }

  async present(on) {
    this.busy = true;
    this.error = "";
    const result = await this.rpc("PowerRpc.setPresentation", { on }).catch((error) => ({ ok: false, error: error?.message }));
    this.busy = false;
    if (!result?.ok) this.log.warn("Presentation mode not changed", { on, error: result?.error });
    await this.load();
    if (!result?.ok) { this.error = this.t("Presentation mode could not be changed."); this.draw(); }
    this.element.querySelector(".odm-present")?.focus();
  }

  close() {
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }


  applyStyles() {
    if (document.getElementById("OsDisplayModes-style")) return;
    const style = document.createElement("style");
    style.id = "OsDisplayModes-style";
    style.textContent = `
      .os-display-modes{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:clamp(12px,4vw,48px);box-sizing:border-box}
      .odm-card{display:flex;flex-direction:column;gap:var(--os-space-3,12px);inline-size:min(640px,100%);max-block-size:100%;overflow:auto;box-sizing:border-box;padding:var(--os-space-5,20px);border-radius:var(--os-card-radius);background:var(--os-surface-overlay,var(--bs-body-bg));backdrop-filter:blur(var(--os-surface-overlay-blur,24px)) saturate(120%);border:1px solid color-mix(in srgb,var(--os-text-primary) 12%,transparent);color:var(--os-text-primary);box-shadow:var(--os-shadow-lg)}
      .odm-card h1{margin:0;font-size:var(--os-text-xl,1.25rem);font-weight:700}
      .odm-tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--os-space-2,8px)}
      .odm-card button{font:inherit;color:inherit;background:color-mix(in srgb,var(--os-text-primary) 5%,transparent);border:1px solid transparent;border-radius:var(--os-radius-md,10px);cursor:pointer;outline:none;transition:background var(--os-motion-duration-fast,120ms) var(--os-motion-easing-standard,ease),transform var(--os-motion-duration-fast,120ms) var(--os-motion-easing-standard,ease)}
      .odm-card button:hover{background:color-mix(in srgb,var(--os-text-primary) 10%,transparent)}
      .odm-card button:active{transform:scale(.98)}
      .odm-card button:focus-visible{box-shadow:var(--os-focus-ring)}
      .odm-card button[aria-disabled="true"]{cursor:default;opacity:.5;transform:none}
      .odm-tile{display:flex;flex-direction:column;align-items:center;gap:var(--os-space-3,12px);padding:var(--os-space-4,16px) var(--os-space-2,8px);font-size:var(--os-text-sm,.85rem);text-align:center}
      .odm-card .odm-tile[aria-checked="true"]{border-color:var(--os-accent,var(--bs-primary));background:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 16%,transparent)}
      .odm-screens{display:flex;gap:4px}
      .odm-screens i{inline-size:32px;block-size:22px;border-radius:var(--os-radius-xs);border:2px solid color-mix(in srgb,var(--os-text-primary) 45%,transparent);box-sizing:border-box}
      .odm-first i:first-child,.odm-second i:last-child,.odm-mirror i,.odm-extend i{background:var(--os-accent,var(--bs-primary));border-color:var(--os-accent,var(--bs-primary))}
      .odm-extend{gap:0}
      .odm-extend i:first-child{border-start-end-radius:0;border-end-end-radius:0}
      .odm-extend i:last-child{border-start-start-radius:0;border-end-start-radius:0}
      .odm-note{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-sm,.85rem)}
      .odm-note[hidden]{display:none}
      .odm-present{display:flex;align-items:center;justify-content:space-between;gap:var(--os-space-3,12px);padding:var(--os-space-3,12px);text-align:start}
      .odm-text{display:flex;flex-direction:column;min-inline-size:0}
      .odm-text small{color:var(--os-text-secondary)}
      .odm-switch{flex:none;display:flex;inline-size:38px;block-size:22px;padding:3px;box-sizing:border-box;border-radius:var(--os-radius-pill);background:color-mix(in srgb,var(--os-text-primary) 25%,transparent)}
      .odm-switch::after{content:"";inline-size:16px;block-size:16px;border-radius:50%;background:var(--bs-white,#fff)}
      .odm-present[aria-checked="true"] .odm-switch{justify-content:flex-end;background:var(--os-accent,var(--bs-primary))}
      @media (max-width:560px){.odm-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
      @media (prefers-reduced-motion:reduce){.odm-card button{transition:none}.odm-card button:active{transform:none}}
    `;
    document.head.append(style);
  }
}
