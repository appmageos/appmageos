// AgentControlBox -- the conversation's one control box: permission profile,
// model (searchable, grouped by account), thinking level and run mode behind ONE button in the
// composer row. It replaces the model picker + profile select + mode select (three controls in a
// row of their own).
//
// The thinking choices are the running model's own (agentControls.thinkingLevelsFor) and are drawn
// again whenever the model changes; picking a model keeps the level when that model offers it,
// else Auto. Every change is the same AiAgentRpc call MageLink Chat makes over its device channel
// (agentControls.js is shared byte for byte), so the two cannot drift.
//
// SHARED: MageLink Chat carries a byte-identical copy of this file (and of agentControls.js),
// checked by MageLink's test/agent-controls-parity.test.js. Change it here first, then copy it
// there. The host is { rpc, t, threadId, log, notify }. See assistant-chat-parity.md.
//
// The popover lives on document.body (position: fixed) and opens above the button when the
// composer sits at the bottom. It closes on Escape, on a press outside (pointerdown AND mousedown:
// WebKitGTK sends no pointerdown on the click that activates its window) and on Tab out.
import { controlView, modelChangeParams, levelChangeParams, applyModelResult } from "./agentControls.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export class AgentControlBox {
  static styles = `
    .agc { position: relative; display: inline-flex; min-inline-size: 0; max-inline-size: 100%; }
    .agc[hidden] { display: none; }
    .agc-trigger { display: inline-flex; align-items: center; gap: 6px; min-inline-size: 0; max-inline-size: 100%; block-size: 32px; padding: 0 8px 0 4px; border: 1px solid transparent; border-radius: var(--os-radius-sm); background: transparent; color: var(--bs-secondary-color); font: inherit; font-size: var(--os-text-xs); cursor: pointer; transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .agc-trigger:hover, .agc.open .agc-trigger { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); color: var(--bs-body-color); }
    .agc-trigger:active { transform: translateY(1px) scale(.99); }
    .agc-trigger:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .agc-trigger:disabled { opacity: .6; cursor: progress; }
    .agc-icon { display: inline-grid; place-items: center; flex: none; inline-size: 22px; block-size: 22px; border-radius: var(--os-radius-sm); color: var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 12%, transparent); transition: transform var(--os-motion-duration-fast); }
    .agc-trigger:hover .agc-icon { transform: scale(1.08); }
    .agc-trigger.unavailable .agc-icon { color: var(--bs-warning); background: color-mix(in srgb, var(--bs-warning) 14%, transparent); }
    .agc-model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; max-inline-size: 200px; }
    .agc-sep { flex: none; inline-size: 1px; block-size: 14px; background: var(--bs-border-color); }
    .agc-perm { display: inline-flex; align-items: center; gap: 4px; min-inline-size: 0; white-space: nowrap; }
    .agc-perm-text { overflow: hidden; text-overflow: ellipsis; max-inline-size: 150px; }
    .agc-trigger[data-mode="auto"] .agc-perm { color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    .agc-trigger[data-mode="locked"] .agc-perm { color: var(--bs-info-text-emphasis, var(--bs-info)); }
    .agc-chev { flex: none; font-size: var(--os-text-2xs); opacity: .7; }
    .agc.compact .agc-model { max-inline-size: 110px; }
    .agc.compact .agc-perm-text, .agc.compact .agc-sep, .agc.compact .agc-chev { display: none; }
    .agc.tiny .agc-model { display: none; }
    .agc-pop { position: fixed; z-index: 2147483000; display: flex; flex-direction: column; gap: 2px; inline-size: min(400px, calc(100vw - 16px)); max-block-size: min(560px, calc(100vh - 16px)); overflow-y: auto; overscroll-behavior: contain; padding: 6px; background: var(--bs-body-bg); color: var(--bs-body-color); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); box-shadow: 0 18px 44px color-mix(in srgb, var(--os-shadow-color) 30%, transparent); font-size: var(--os-text-sm); animation: agc-in var(--os-motion-duration-fast) var(--os-motion-easing-standard); transform-origin: var(--agc-origin, bottom center); }
    .agc-pop[hidden] { display: none; }
    @keyframes agc-in { from { opacity: 0; transform: translateY(var(--agc-shift, 4px)) scale(.98); } to { opacity: 1; transform: none; } }
    @media (prefers-reduced-motion: reduce) { .agc-pop, .agc-trigger, .agc-opt, .agc-seg-btn, .agc-icon { animation: none; transition: none; } }
    .agc-sec { display: flex; flex-direction: column; gap: 4px; padding: 6px 4px; }
    .agc-sec + .agc-sec { border-block-start: 1px solid var(--bs-border-color-translucent); }
    .agc-sec[hidden] { display: none; }
    .agc-h { display: flex; align-items: center; gap: 6px; padding-inline: 4px; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); font-weight: 700; letter-spacing: .02em; text-transform: uppercase; }
    .agc-search { display: flex; align-items: center; gap: 6px; padding: 0 8px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-body-color) 4%, transparent); transition: border-color var(--os-motion-duration-fast); }
    .agc-search:focus-within { border-color: var(--bs-primary); }
    .agc-search[hidden] { display: none; }
    .agc-pop [hidden] { display: none !important; }
    /* The box draws the focus ring (:focus-within); the kit ring on the bare input would double it. */
    .agc-pop .agc-search input:focus, .agc-pop .agc-search input:focus-visible { outline: none !important; box-shadow: none !important; appearance: none; }
    .agc-search input { flex: 1; min-inline-size: 0; block-size: 30px; border: 0; background: transparent; color: inherit; font: inherit; outline: none; }
    .agc-models { display: flex; flex-direction: column; gap: 1px; max-block-size: 240px; overflow-y: auto; overscroll-behavior: contain; }
    .agc-group { display: flex; align-items: center; gap: 6px; padding: 8px 8px 2px; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); }
    .agc-group-label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; }
    .agc-group-rel { flex: none; padding: 1px 6px; border-radius: var(--os-radius-pill, 999px); background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .agc-group-note { padding: 0 8px 2px; color: var(--bs-warning-text-emphasis, var(--bs-warning)); font-size: var(--os-text-2xs); }
    .agc-opt { display: flex; align-items: center; gap: 8px; inline-size: 100%; padding: 6px 8px; border: 0; border-radius: var(--os-radius-sm); background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .agc-opt:hover:not(:disabled), .agc-opt:focus-visible { background: color-mix(in srgb, var(--bs-body-color) 7%, transparent); outline: none; }
    .agc-opt:focus-visible { box-shadow: inset 0 0 0 2px var(--bs-primary); }
    .agc-opt:active:not(:disabled) { transform: scale(.99); }
    .agc-opt[aria-checked="true"] { background: color-mix(in srgb, var(--bs-primary) 12%, transparent); }
    .agc-opt:disabled { opacity: .5; cursor: not-allowed; }
    .agc-opt-text { display: flex; flex-direction: column; flex: 1; min-inline-size: 0; }
    .agc-opt-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
    .agc-opt[aria-checked="true"] .agc-opt-name { font-weight: 650; }
    .agc-opt-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); }
    .agc-check { flex: none; color: var(--bs-primary); visibility: hidden; }
    .agc-opt[aria-checked="true"] .agc-check { visibility: visible; }
    .agc-empty { padding: 12px 8px; color: var(--bs-secondary-color); text-align: center; }
    .agc-seg { display: flex; gap: 2px; padding: 2px; border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); }
    .agc-seg-btn { flex: 1 1 0; display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-inline-size: 0; padding: 5px 6px; border: 0; border-radius: calc(var(--os-radius-sm) - 2px); background: transparent; color: var(--bs-secondary-color); font: inherit; font-size: var(--os-text-xs); white-space: nowrap; cursor: pointer; transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .agc-seg-btn:hover:not(:disabled) { color: var(--bs-body-color); background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .agc-seg-btn:active:not(:disabled) { transform: scale(.96); }
    .agc-seg-btn:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .agc-seg-btn[aria-checked="true"] { background: var(--bs-primary); color: var(--os-on-color, var(--bs-body-bg)); font-weight: 600; }
    .agc-seg-btn[aria-checked="true"][data-value="auto"] { background: var(--bs-warning); color: var(--bs-dark, var(--bs-body-color)); }
    .agc-seg-btn:disabled { opacity: .6; cursor: progress; }
    .agc-hint { padding-inline: 4px; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); line-height: 1.4; }
    .agc-note { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-warning) 12%, transparent); color: var(--bs-warning-text-emphasis, var(--bs-warning)); font-size: var(--os-text-2xs); }
    .agc-update { align-self: flex-start; display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border: 1px solid color-mix(in srgb, var(--bs-primary) 40%, transparent); border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-primary) 10%, transparent); color: var(--bs-primary); font: inherit; font-size: var(--os-text-2xs); cursor: pointer; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .agc-update:hover { background: color-mix(in srgb, var(--bs-primary) 18%, transparent); }
    .agc-update:active { transform: translateY(1px); }
    .agc-update[hidden] { display: none; }
  `;

  /** @param {{ rpc: Function, t: Function, threadId: string, log?: object, notify?: Function }} host */
  constructor(host) {
    this.host = host;
    this.state = { options: null, permission: null, profiles: null };
    this.query = "";
    this.busy = false;
    this.element = null;
    this.trigger = null;
    this.pop = null;
    this._seq = 0;
    this._onOutside = (e) => { if (this.isOpen() && !this.element.contains(e.target) && !this.pop.contains(e.target)) this.close(); };
    this._onViewport = () => { if (this.isOpen()) this._place(); };
  }

  t(key, vars) { return this.host.t(key, vars); }

  mount(parent) {
    if (typeof document !== "undefined" && document.head && !(typeof document.getElementById === "function" && document.getElementById("agent-control-box-style"))) {
      const style = document.createElement("style");
      style.id = "agent-control-box-style";
      style.textContent = AgentControlBox.styles;
      document.head.append(style);
    }
    this.element = document.createElement("div");
    this.element.className = "agc";
    this.element.hidden = true;
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "agc-trigger";
    this.trigger.setAttribute("aria-haspopup", "dialog");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.addEventListener("click", () => this.toggle());
    this.trigger.addEventListener("keydown", (e) => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); this.open(); } });
    this.element.append(this.trigger);
    parent.append(this.element);
    if (typeof ResizeObserver === "function") {
      this._resize = new ResizeObserver(([entry]) => {
        const w = entry.contentRect.width;
        this.element.classList.toggle("compact", w < 520);
        this.element.classList.toggle("tiny", w < 340);
      });
      this._resize.observe(parent);
    }
    this._renderTrigger();
    return this.element;
  }

  view() {
    return controlView({ ...this.state, query: this.query }, (k, v) => this.t(k, v));
  }

  isOpen() { return Boolean(this.pop && !this.pop.hidden); }

  /** Reloads the thread's choices (thread switch, new thread, a change made elsewhere). */
  async refresh() {
    const seq = ++this._seq;
    const threadId = this.host.threadId;
    // Another conversation's choices are never shown or acted on while this one's load: after
    // New chat the box still said Auto for the previous chat, a press on Auto was "no change",
    // and the new chat ran in Ask first (2026-12-09 showcase take: a Projects approval card).
    if (this.state.threadId !== threadId) {
      // The model row stays drawn (no flicker), but nothing is written until the load lands.
      this.state = { ...this.state, permission: null, threadId, loading: true };
      this.render();
    }
    const settle = (p) => Promise.resolve().then(() => p).then((v) => v, (error) => {
      this.host.log?.warn?.("AgentControlBox: could not load", { error: error?.message });
      return { error: error?.message || String(error), code: error?.code };
    });
    const [options, permission, profiles] = await Promise.all([
      settle(this.host.rpc("AiAgentRpc.getThreadModelOptions", { threadId })),
      settle(this.host.rpc("AiAgentRpc.getThreadPermissionState", { threadId })),
      settle(this.host.rpc("AiAgentRpc.listPermissionProfiles", {})),
    ]);
    if (seq !== this._seq) return; // a newer refresh superseded this one
    this.state = { options, permission, profiles, threadId };
    this.render();
  }

  /** agent:thread-model-changed (another window, os-cfg, the Assistant itself). */
  applyRemoteModel(change) {
    if (!change || change.threadId !== this.host.threadId || !this.state.options || this.state.options.error) return;
    this.state.options = applyModelResult(this.state.options, change);
    this.render();
  }

  /** agent:permission-changed for this thread. */
  applyRemotePermission(change) {
    if (change?.threadId === this.host.threadId) this.refresh();
  }

  render() {
    this._renderTrigger();
    if (this.isOpen()) this._renderPop();
  }

  _renderTrigger() {
    if (!this.trigger) return;
    const view = this.view();
    const s = view.summary;
    this.element.hidden = !view.visible;
    if (!view.visible) this.close();
    this.trigger.disabled = this.busy;
    this.trigger.setAttribute("aria-busy", String(this.busy));
    this.trigger.classList.toggle("unavailable", Boolean(s.unavailable));
    this.trigger.dataset.mode = s.mode || "";
    this.trigger.innerHTML = `<span class="agc-icon" aria-hidden="true"><i class="bi ${esc(s.icon)}"></i></span><span class="agc-model">${esc(s.modelLabel)}</span>${s.permissionLabel ? `<span class="agc-sep" aria-hidden="true"></span><span class="agc-perm">${s.modeIcon ? `<i class="bi ${esc(s.modeIcon)}" aria-hidden="true"></i>` : ""}<span class="agc-perm-text">${esc(s.permissionLabel)}</span></span>` : ""}<i class="bi bi-chevron-expand agc-chev" aria-hidden="true"></i>`;
    const label = this.t("Model and permissions for this conversation");
    this.trigger.setAttribute("aria-label", `${label}: ${s.title}`);
    this.trigger.title = s.title || label;
  }

  toggle(open = !this.isOpen()) {
    if (open) this.open();
    else this.close();
  }

  open() {
    if (!this.trigger || this.trigger.disabled || this.element.hidden) return;
    if (!this.pop) this._buildPop();
    this.query = "";
    this.pop.hidden = false;
    this.element.classList.add("open");
    this.trigger.setAttribute("aria-expanded", "true");
    this._renderPop();
    this._place();
    document.addEventListener("pointerdown", this._onOutside, true);
    document.addEventListener("mousedown", this._onOutside, true);
    window.addEventListener("resize", this._onViewport);
    window.addEventListener("scroll", this._onViewport, true);
    const first = this.pop.querySelector(".agc-search:not([hidden]) input") || this.pop.querySelector('.agc-opt[aria-checked="true"]') || this.pop.querySelector(".agc-opt:not(:disabled)");
    first?.focus?.();
  }

  close({ focusTrigger = false } = {}) {
    if (!this.isOpen()) return;
    this.pop.hidden = true;
    this.element?.classList.remove("open");
    this.trigger?.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this._onOutside, true);
    document.removeEventListener("mousedown", this._onOutside, true);
    window.removeEventListener("resize", this._onViewport);
    window.removeEventListener("scroll", this._onViewport, true);
    if (focusTrigger) this.trigger?.focus?.();
  }

  _buildPop() {
    this.pop = document.createElement("div");
    this.pop.className = "agc-pop";
    this.pop.hidden = true;
    this.pop.setAttribute("role", "dialog");
    this.pop.setAttribute("aria-label", this.t("Model and permissions for this conversation"));
    this.pop.innerHTML = `
      <section class="agc-sec" data-sec="model"><div class="agc-h"><i class="bi bi-stars" aria-hidden="true"></i><span></span></div>
        <label class="agc-search"><i class="bi bi-search" aria-hidden="true"></i><input type="search" autocomplete="off" spellcheck="false"></label>
        <div class="agc-models" role="radiogroup"></div></section>
      <section class="agc-sec" data-sec="thinking"><div class="agc-h"><i class="bi bi-lightbulb" aria-hidden="true"></i><span></span></div><div class="agc-seg" role="radiogroup"></div></section>
      <section class="agc-sec" data-sec="mode" data-human-only><div class="agc-h"><i class="bi bi-shield-check" aria-hidden="true"></i><span></span></div><div class="agc-seg" role="radiogroup"></div><div class="agc-hint"></div><div class="agc-note" hidden><i class="bi bi-pause-circle" aria-hidden="true"></i><span></span></div></section>
      <section class="agc-sec" data-sec="profile" data-human-only><div class="agc-h"><i class="bi bi-person-badge" aria-hidden="true"></i><span></span></div><div class="agc-profiles" role="radiogroup"></div><button type="button" class="agc-update" hidden><i class="bi bi-arrow-repeat" aria-hidden="true"></i><span></span></button></section>`;
    const heads = { model: "Model", thinking: "Thinking", mode: "Run mode", profile: "Permission profile" };
    for (const [sec, text] of Object.entries(heads)) {
      const el = this.pop.querySelector(`[data-sec="${sec}"]`);
      el.querySelector(".agc-h span").textContent = this.t(text);
      el.querySelector('[role="radiogroup"]').setAttribute("aria-label", this.t(text));
    }
    this.search = this.pop.querySelector(".agc-search input");
    this.search.placeholder = this.t("Search models");
    this.search.setAttribute("aria-label", this.t("Search models"));
    this.search.addEventListener("input", () => { this.query = this.search.value; this._renderModels(this.view()); });
    const update = this.pop.querySelector(".agc-update");
    update.querySelector("span").textContent = this.t("Profile changed — update?");
    update.addEventListener("click", () => this.setProfile(this.state.permission?.profile?.sourceId || this.state.permission?.profile?.id));
    this.pop.querySelector(".agc-note span").textContent = this.t("Auto paused: asking");
    this.pop.querySelector(".agc-note").title = this.t("Auto mode blocked several actions in a row, so this conversation asks you again. Choose Auto to resume.");
    this.pop.addEventListener("click", (e) => this._onPick(e));
    this.pop.addEventListener("keydown", (e) => this._onKey(e));
    document.body.append(this.pop);
  }

  _renderPop() {
    const view = this.view();
    const sec = (name) => this.pop.querySelector(`[data-sec="${name}"]`);
    sec("model").hidden = !view.model.visible;
    this.pop.querySelector(".agc-search").hidden = !view.model.searchable;
    this._renderModels(view);
    // Thinking: the running model's own levels, drawn again on every model change.
    sec("thinking").hidden = !view.thinking.visible;
    sec("thinking").querySelector(".agc-seg").innerHTML = view.thinking.levels.map((l) =>
      `<button type="button" class="agc-seg-btn" role="radio" data-kind="thinking" data-value="${esc(l.id)}" aria-checked="${l.active}"${this.busy ? " disabled" : ""}>${esc(l.label)}</button>`).join("");
    sec("mode").hidden = !view.mode.visible;
    sec("mode").querySelector(".agc-seg").innerHTML = view.mode.modes.map((m) =>
      `<button type="button" class="agc-seg-btn" role="radio" data-kind="mode" data-value="${esc(m.id)}" aria-checked="${m.active}" title="${esc(m.hint)}"${this.busy ? " disabled" : ""}><i class="bi ${esc(m.icon)}" aria-hidden="true"></i><span>${esc(m.label)}</span></button>`).join("");
    sec("mode").querySelector(".agc-hint").textContent = view.mode.modes.find((m) => m.active)?.hint || "";
    sec("mode").querySelector(".agc-note").hidden = !view.mode.autoFallback;
    sec("profile").hidden = !view.profile.visible;
    sec("profile").querySelector(".agc-profiles").innerHTML = view.profile.items.map((p) =>
      `<button type="button" class="agc-opt" role="radio" data-kind="profile" data-value="${esc(p.id)}" aria-checked="${p.active}"${this.busy ? " disabled" : ""}><span class="agc-opt-text"><span class="agc-opt-name">${esc(p.label)}</span>${p.description ? `<span class="agc-opt-note">${esc(p.description)}</span>` : ""}</span><i class="bi bi-check2 agc-check" aria-hidden="true"></i></button>`).join("");
    sec("profile").querySelector(".agc-update").hidden = !view.profile.updateAvailable;
  }

  _renderModels(view) {
    const box = this.pop.querySelector(".agc-models");
    const rows = [];
    const opt = (attrs, name, note, active, disabled) => `<button type="button" class="agc-opt" role="radio" ${attrs} aria-checked="${active}"${disabled || this.busy ? " disabled" : ""}><span class="agc-opt-text"><span class="agc-opt-name">${esc(name)}</span>${note ? `<span class="agc-opt-note">${esc(note)}</span>` : ""}</span><i class="bi bi-check2 agc-check" aria-hidden="true"></i></button>`;
    if (view.model.defaultRow) rows.push(opt('data-kind="model" data-default="1"', view.model.defaultRow.label, view.model.defaultRow.note, view.model.defaultRow.active, false));
    for (const g of view.model.groups) {
      rows.push(`<div class="agc-group"><i class="bi ${esc(g.icon)}" aria-hidden="true"></i><span class="agc-group-label">${esc(g.label)}</span>${g.relation ? `<span class="agc-group-rel">${esc(g.relation)}</span>` : ""}</div>`);
      if (g.unavailable) rows.push(`<div class="agc-group-note" role="note">${esc(g.unavailable)}</div>`);
      for (const m of g.models) rows.push(opt(`data-kind="model" data-backend="${esc(g.id)}" data-value="${esc(m.id)}"`, m.name, m.note, m.active, m.disabled));
    }
    if (view.model.empty) rows.push(`<div class="agc-empty">${esc(this.t("No model matches"))}</div>`);
    box.innerHTML = rows.join("");
  }

  async _onPick(e) {
    const btn = e.target.closest("button[data-kind]");
    if (!btn || btn.disabled || !this.pop.contains(btn)) return;
    const kind = btn.dataset.kind;
    if (kind === "model") await this.setModel(btn.dataset.default ? null : { backendId: btn.dataset.backend, model: btn.dataset.value });
    else if (kind === "thinking") await this.setLevel(btn.dataset.value);
    else if (kind === "mode") await this.setMode(btn.dataset.value);
    else if (kind === "profile") await this.setProfile(btn.dataset.value);
  }

  /** A model (or the default row: null). Keeps the level when the model offers it, else Auto. */
  async setModel(pick) {
    const options = this.state.options;
    if (!options || options.error || this.state.loading) return;
    const same = pick ? (options.backendId === pick.backendId && options.model === pick.model) : !options.backendId;
    if (same) return;
    const threadId = this.host.threadId;
    await this._write(async () => {
      const result = await this.host.rpc("AiAgentRpc.setThreadModel", modelChangeParams(options, threadId, pick));
      if (this.host.threadId === threadId) this.state.options = applyModelResult(this.state.options, result);
      this.host.notify?.(this.t("Applies from the next reply"), { severity: "info" }); // a note, not an error
    });
  }

  async setLevel(level) {
    const options = this.state.options;
    if (!options || options.error || this.state.loading || options.thinkingLevel === level) return;
    const threadId = this.host.threadId;
    await this._write(async () => {
      const result = await this.host.rpc("AiAgentRpc.setThreadModel", levelChangeParams(options, threadId, level));
      if (this.host.threadId === threadId) this.state.options = applyModelResult(this.state.options, result);
    });
  }

  async setMode(mode) {
    if (!this.state.permission || this.state.permission.mode === mode) return;
    const threadId = this.host.threadId;
    await this._write(async () => {
      const permission = await this.host.rpc("AiAgentRpc.setThreadRunMode", { threadId, mode });
      if (this.host.threadId === threadId) this.state.permission = permission;
    });
  }

  async setProfile(profileId) {
    if (!profileId || !this.state.permission) return;
    const threadId = this.host.threadId;
    await this._write(async () => {
      const permission = await this.host.rpc("AiAgentRpc.setThreadPermissionProfile", { threadId, profileId });
      if (this.host.threadId === threadId) this.state.permission = permission;
    });
  }

  async _write(work) {
    this.busy = true;
    this.render();
    try {
      await work();
    } catch (error) {
      this.host.log?.warn?.("AgentControlBox: change failed", { error: error?.message });
      this.host.notify?.(error?.message || this.t("That did not work"));
    } finally {
      this.busy = false;
      this.render();
      // Keep the keyboard where it was: the pressed control was drawn again.
      if (this.isOpen() && !this.pop.contains(document.activeElement)) this.pop.querySelector('[aria-checked="true"]')?.focus?.();
    }
  }

  _onKey(e) {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close({ focusTrigger: true }); return; }
    const active = document.activeElement;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const list = [...this.pop.querySelectorAll(".agc-models .agc-opt:not(:disabled), .agc-profiles .agc-opt:not(:disabled)")];
      if (!list.length) return;
      e.preventDefault();
      const at = list.indexOf(active);
      const next = active === this.search ? list[0] : list[(at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length];
      next?.focus();
      next?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && active?.classList?.contains("agc-seg-btn")) {
      e.preventDefault();
      const items = [...active.parentElement.querySelectorAll(".agc-seg-btn:not(:disabled)")];
      const rtl = getComputedStyle(this.pop).direction === "rtl";
      const forward = (e.key === "ArrowRight") !== rtl;
      items[Math.max(0, Math.min(items.length - 1, items.indexOf(active) + (forward ? 1 : -1)))]?.focus();
      return;
    }
    // Typing in the model list searches.
    if (this.search && !this.search.closest("[hidden]") && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && active !== this.search && active?.closest?.(".agc-models")) this.search.focus();
  }

  /** Above the button when the composer sits at the bottom, else below. */
  _place() {
    const rect = this.trigger.getBoundingClientRect();
    const pop = this.pop;
    const gap = 6;
    const margin = 8;
    const width = Math.min(400, window.innerWidth - margin * 2);
    const below = window.innerHeight - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const up = above > below;
    pop.style.maxBlockSize = `${Math.max(180, Math.min(560, up ? above : below))}px`;
    pop.style.insetBlockStart = up ? "auto" : `${rect.bottom + gap}px`;
    pop.style.insetBlockEnd = up ? `${window.innerHeight - rect.top + gap}px` : "auto";
    const rtl = getComputedStyle(this.element).direction === "rtl";
    const start = rtl ? window.innerWidth - rect.right : rect.left;
    pop.style.insetInlineStart = `${Math.max(margin, Math.min(start, window.innerWidth - width - margin))}px`;
    pop.style.setProperty("--agc-shift", up ? "4px" : "-4px");
    pop.style.setProperty("--agc-origin", up ? "bottom center" : "top center");
  }

  destroy() {
    this.close();
    this._resize?.disconnect();
    this.pop?.remove();
    this.element?.remove();
  }
}
