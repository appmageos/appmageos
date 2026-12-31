import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsBrowserNavGroup } from "./OsBrowserNavGroup.js";
import { BrowserLoadProgress } from "../BrowserLoadProgress.js";

// Load-bar timing: trickle step, how long a full bar holds before fading, the fade
// itself (matches --os-motion-duration-slow), the grace for a possibly-stale Finished,
// and how long a chrome navigation may go without any WebKit event (same-document jump).
const PROGRESS_TIMING = { trickleMs: 250, finishHoldMs: 200, fadeMs: 320, graceMs: 250, silenceMs: 3000 };

// Profile colours: the Default profile uses the theme accent; others get a
// stable colour from their ID (no stored colour exists yet).
const PROFILE_COLORS = ["var(--bs-teal, #14b8a6)", "var(--bs-orange, #f97316)", "var(--bs-pink, #ec4899)",
  "var(--bs-cyan, #0ea5e9)", "var(--bs-green, #22c55e)", "var(--bs-indigo, #6366f1)", "var(--bs-yellow, #eab308)"];
export function browserProfileColor(id) {
  if (!id || id === "default") return "var(--os-accent, #3b82f6)";
  let hash = 0;
  for (const char of String(id)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return PROFILE_COLORS[hash % PROFILE_COLORS.length];
}
// Below this toolbar width the chip shows the avatar only.
const PROFILE_CHIP_COMPACT_WIDTH = 720;

/**
 * Navigation toolbar component for AppMageOS Web Browser.
 * Isolated component communicating exclusively via OsBrowserBus.
 */
export class OsBrowserToolbar extends DesktopComponentBase {
  static styles = `
    .oba-toolbar { display: flex; align-items: center; gap: var(--os-space-xs, 6px); padding: 3px var(--os-space-sm, 10px); block-size: 38px; border-block-end: var(--os-border-width, 1px) solid var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); position: relative; z-index: 10; flex-shrink: 0; box-sizing: border-box; }
    /* Match GTK's integer rows without clipping the shared font-based minimum. */
    .oba-toolbar.os-toolbar { min-block-size: round(up, var(--os-toolbar-height, 38px), 1px); }
    .oba-nav-group { display: flex; align-items: center; gap: 2px; }
    .oba-btn { inline-size: 28px; block-size: 28px; border: 0; border-radius: var(--os-radius-sm, 6px); color: var(--os-text-primary, var(--bs-body-color)); background: transparent; display: grid; place-items: center; cursor: pointer; transition: background var(--os-t-fast, var(--os-motion-duration-fast)), color var(--os-t-fast, var(--os-motion-duration-fast)); font-size: var(--os-text-sm, 13px); flex-shrink: 0; -webkit-app-region: no-drag; }
    @media (hover: hover) { .oba-btn:hover { background: var(--os-hover-bg, rgba(255,255,255,0.08)); } }
    .oba-btn:active { transform: scale(0.96); }
    .oba-btn:disabled { opacity: 0.35; cursor: not-allowed; pointer-events: none; }
    .oba-btn:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .oba-btn[data-active="true"] { background: var(--os-active-bg, rgba(255,255,255,0.12)); color: var(--os-accent, var(--bs-primary)); }
    .oba-btn.has-downloads { position: relative; }
    .oba-btn.has-downloads::after { content: ""; position: absolute; inset-block-start: 4px; inset-inline-end: 4px;
      inline-size: 6px; block-size: 6px; border-radius: 50%; background: var(--os-accent, #3b82f6); }
    /* A running download stays visible after its panel is dismissed. */
    .oba-btn.is-downloading::before { content: ""; position: absolute; inset-block-end: 2px; inset-inline: 4px; block-size: 3px; border-radius: var(--os-radius-pill, 9999px);
      background: linear-gradient(to right, var(--os-accent, #3b82f6) var(--oba-download-progress, 0%), var(--os-surface-3, rgba(127, 127, 127, 0.35)) 0); }
    .oba-btn.is-downloading:dir(rtl)::before { transform: scaleX(-1); }

    .oba-progress-bar { position: absolute; inset-block-end: 0; inset-inline: 0; block-size: 2.5px; background: var(--os-accent, #3b82f6); transform-origin: left center; transform: scaleX(0); transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard), opacity var(--os-motion-duration-slow) var(--os-motion-easing-standard); opacity: 0; z-index: 20; }
    .oba-progress-bar[data-loading="true"] { opacity: 1; }
    /* transform-origin has no logical keyword: grow from the inline start in RTL too. */
    .oba-progress-bar:dir(rtl) { transform-origin: right center; }
    /* Profile chip (Chrome-like): avatar + name, avatar only when narrow. */
    .oba-toolbar[data-profile-tint="true"] { background: color-mix(in srgb, var(--oba-profile-color) 5%, var(--os-surface-1, var(--bs-secondary-bg))); border-block-end-color: color-mix(in srgb, var(--oba-profile-color) 45%, var(--os-border-color, transparent)); }
    .oba-profile-chip { display: inline-flex; align-items: center; gap: 6px; block-size: 28px; max-inline-size: 168px; padding-block: 0; padding-inline: 3px 10px; margin-inline-start: 2px; border: var(--os-border-width, 1px) solid color-mix(in srgb, var(--oba-profile-color) 38%, transparent); border-radius: var(--os-radius-pill, 9999px); background: color-mix(in srgb, var(--oba-profile-color) 14%, transparent); color: var(--os-text-primary, var(--bs-body-color)); font: inherit; font-size: var(--os-text-xs, 12px); font-weight: 600; cursor: pointer; flex-shrink: 0; -webkit-app-region: no-drag; transition: background var(--os-t-fast, 140ms), border-color var(--os-t-fast, 140ms), transform var(--os-t-fast, 140ms); }
    @media (hover: hover) { .oba-profile-chip:hover { background: color-mix(in srgb, var(--oba-profile-color) 24%, transparent); border-color: color-mix(in srgb, var(--oba-profile-color) 60%, transparent); } }
    .oba-profile-chip:active { transform: scale(0.96); }
    .oba-profile-chip:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .oba-profile-chip[aria-expanded="true"] { background: color-mix(in srgb, var(--oba-profile-color) 28%, transparent); }
    .oba-profile-avatar { display: grid; place-items: center; inline-size: 22px; block-size: 22px; border-radius: var(--os-radius-full, 50%); background: var(--oba-profile-color); color: var(--os-text-on-accent, #fff); font-size: var(--os-text-2xs, 11px); font-weight: 700; line-height: 1; flex-shrink: 0; }
    .oba-profile-name { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .oba-profile-chip[data-compact="true"] { padding-inline: 2px; border-color: transparent; background: transparent; }
    .oba-profile-chip[data-compact="true"] .oba-profile-name { display: none; }
    @media (prefers-reduced-motion: reduce) { .oba-profile-chip { transition: none; } .oba-profile-chip:active { transform: none; } }
    .oba-omnibox-slot { flex: 1 1 100%; inline-size: 100%; min-inline-size: 120px; display: flex; align-items: center; }
  `;

  constructor(config = {}) {
    super(config);
    this.bus = config.bus;
    this.activeTabId = config.activeTabId || null;
    this.isLoading = false;
    // { id, name } of this window's profile; null in private windows, which keep their own indicator.
    this.profile = config.profile || null;
    this.loadProgress = new BrowserLoadProgress();
    this.progressTiming = { ...PROGRESS_TIMING, ...(config.progressTiming || {}) };
    this._tabTimers = new Map();
    this.applyStyles("OsBrowserToolbar-style", this.constructor.styles);
  }

  async render() {
    this.container = this.el("div", "oba-toolbar");

    this.progressBar = this.el("div", "oba-progress-bar");
    this.progressBar.setAttribute("role", "progressbar");
    this.progressBar.setAttribute("aria-label", this.t("Loading"));
    this.progressBar.setAttribute("aria-valuemin", "0");
    this.progressBar.setAttribute("aria-valuemax", "100");
    this._paintProgress(this.loadProgress.get(this.activeTabId), { snap: true });
    this.container.appendChild(this.progressBar);

    // Left nav group: its own class, emitting intent (back-requested/
    // forward-requested/reload-requested/stop-requested/home-requested)
    // rather than calling the bus itself -- this toolbar is the one that
    // owns the bus reference and turns intent into the actual command,
    // same shape as Find/Downloads/Home already used before this button
    // group was split out.
this.navGroupComponent = await this.initializeChild(new OsBrowserNavGroup({ appClient: this.appClient }));
    const navGroupEl = await this.navGroupComponent.render();
    this.navGroupComponent.on("back-requested", () => this.emit("back-requested"));
    this.navGroupComponent.on("forward-requested", () => this.emit("forward-requested"));
    this.navGroupComponent.on("reload-requested", () => this.emit("reload-requested"));
    this.navGroupComponent.on("stop-requested", () => this.bus?.stop(this.activeTabId));
    // Resolves through OsBrowserApp's configured homepage setting rather
    // than navigating directly to a hardcoded URL here -- confirmed live
    // 2026-08-26 this button and the "Home" menu item each hardcoded a
    // *different* URL (duckduckgo.com here vs. about:newtab in the menu),
    // neither of which was ever the actual Settings-configured homepage.
    this.navGroupComponent.on("home-requested", () => this.emit("home-requested"));
    // Back-compat accessors: other code (shortcut handlers, tests) still
    // reaches for toolbar.btnBack/btnForward/btnReload/btnHome directly.
    this.btnBack = this.navGroupComponent.btnBack;
    this.btnForward = this.navGroupComponent.btnForward;
    this.btnReload = this.navGroupComponent.btnReload;
    this.btnHome = this.navGroupComponent.btnHome;

    // Center slot for Omnibox
    this.omniboxSlot = this.el("div", "oba-omnibox-slot");

    // Right actions group
    this.actionsGroup = this.el("div", "oba-nav-group");
    this.btnFind = this.button("oba-btn", '<i class="bi bi-search"></i>', () => { this.log.debug("[trace] btnFind clicked"); this.emit("toggle-find"); });
    this.btnFind.title = this.t("Find in page (Ctrl+F)");

    this.btnDownloads = this.button("oba-btn", '<i class="bi bi-arrow-down-circle"></i>', () => this.emit("toggle-downloads"));
    this.btnDownloads.title = this.t("Downloads (Ctrl+J)");

    this.actionsGroup.append(this.btnFind, this.btnDownloads);
    if (this.profile) this.actionsGroup.append(this._renderProfileChip(this.profile));

    this.container.append(navGroupEl, this.omniboxSlot, this.actionsGroup);
    // On a phone the address bar keeps the room; forward, home, find and downloads move
    // behind the toolbar's "More" button.
    this.container.classList.add("os-toolbar");
    for (const button of [this.btnForward, this.btnHome, this.btnFind, this.btnDownloads]) button?.setAttribute("data-os-adaptive", "secondary");
    this._wireBus();
    return this.container;
  }

  _renderProfileChip({ id, name }) {
    const color = browserProfileColor(id);
    this.container.style.setProperty?.("--oba-profile-color", color);
    if (id !== "default") this.container.dataset.profileTint = "true";
    const chip = this.profileChip = this.el("button", "oba-profile-chip");
    chip.type = "button";
    chip.dataset.profileId = id;
    chip.style.setProperty?.("--oba-profile-color", color);
    chip.setAttribute("aria-haspopup", "menu");
    chip.setAttribute("aria-expanded", "false");
    const label = String(this.t("Profile: {{name}}", { name })).replace(/\{\{?name\}?\}/g, () => name);
    chip.setAttribute("aria-label", label);
    chip.title = label;
    const avatar = this.el("span", "oba-profile-avatar");
    avatar.setAttribute("aria-hidden", "true");
    if (id === "default") avatar.innerHTML = '<i class="bi bi-person-fill"></i>';
    else avatar.textContent = (String(name).match(/[\p{L}\p{N}]/u)?.[0] || "?").toLocaleUpperCase();
    const text = this.el("span", "oba-profile-name", { name });
    text.setAttribute("data-i18n-skip", "");
    chip.append(avatar, text);
    chip.addEventListener("click", () => this.emit("profile-menu-requested", { anchorEl: chip }));
    this.setProfileCompact(false);
    if (typeof ResizeObserver === "function") {
      this._profileResize = new ResizeObserver(([entry]) => this.setProfileCompact(entry.contentRect.width < PROFILE_CHIP_COMPACT_WIDTH));
      this._profileResize.observe(this.container);
    }
    return chip;
  }

  setProfileCompact(compact) {
    if (this.profileChip) this.profileChip.dataset.compact = String(Boolean(compact));
  }

  setProfileMenuOpen(open) {
    this.profileChip?.setAttribute("aria-expanded", String(Boolean(open)));
  }

  setActiveTab(tabId) {
    if (tabId === this.activeTabId) return;
    this.activeTabId = tabId;
    if (!this.progressBar) return;
    // Show this tab's own state at once, with no slide from the previous tab's bar.
    this._stopActiveProgressTimers();
    if (this.loadProgress.get(tabId).phase === "done") this.loadProgress.settle(tabId);
    const state = this.loadProgress.get(tabId);
    this._paintProgress(state, { snap: true });
    if (state.phase === "loading") this._scheduleTrickle();
  }

  setNavState(canGoBack, canGoForward, isLoading) {
    this.isLoading = Boolean(isLoading);
    this.navGroupComponent.setNavState(canGoBack, canGoForward, isLoading);
  }

  /** Back-compat: paint a value for the active tab through the same model. */
  setProgress(progress) {
    if (this.activeTabId == null) return;
    this._applyProgress(this.loadProgress.progress(this.activeTabId, progress));
  }

  _tabTimer(tabId) {
    let timers = this._tabTimers.get(tabId);
    if (!timers) this._tabTimers.set(tabId, timers = {});
    return timers;
  }

  _applyProgress(change) {
    if (!change) return;
    const { tabId } = change;
    const timers = this._tabTimer(tabId);
    if (change.pending && !timers.pending) {
      timers.pending = setTimeout(() => { timers.pending = null; this._applyProgress(this.loadProgress.resolvePending(tabId)); }, this.progressTiming.graceMs);
    }
    if (change.client) {
      clearTimeout(timers.silence);
      timers.silence = setTimeout(() => { timers.silence = null; this._applyProgress(this.loadProgress.resolveSilent(tabId)); }, this.progressTiming.silenceMs);
    }
    if (change.finished || change.reset) {
      clearTimeout(timers.pending); timers.pending = null;
    }
    if (change.finished) { clearTimeout(timers.silence); timers.silence = null; }
    if (tabId !== this.activeTabId) {
      // A background tab finishing needs no animation; it shows idle when selected.
      if (change.finished) this.loadProgress.settle(tabId);
      return;
    }
    if (change.reset || change.finished) this._stopActiveProgressTimers();
    if (change.reset) this._paintProgress({ phase: "loading", value: 0 }, { snap: true });
    const state = this.loadProgress.get(tabId);
    this._paintProgress(state);
    if (state.phase === "loading") this._scheduleTrickle();
    if (change.finished) {
      // Full bar, then fade out, then back to 0 with no transition for the next load.
      this._progressTimer = setTimeout(() => {
        this.progressBar.dataset.loading = "false";
        this.progressBar.setAttribute("aria-hidden", "true");
        this._progressTimer = setTimeout(() => {
          this._progressTimer = null;
          this.loadProgress.settle(tabId);
          if (tabId === this.activeTabId) this._paintProgress(this.loadProgress.get(tabId), { snap: true });
        }, this.progressTiming.fadeMs);
      }, this.progressTiming.finishHoldMs);
    }
  }

  _scheduleTrickle() {
    if (this._trickleTimer) return;
    this._trickleTimer = setTimeout(() => {
      this._trickleTimer = null;
      const change = this.loadProgress.tick(this.activeTabId);
      if (change) this._paintProgress(change.state);
      if (this.loadProgress.get(this.activeTabId).phase === "loading") this._scheduleTrickle();
    }, this.progressTiming.trickleMs);
  }

  _stopActiveProgressTimers() {
    clearTimeout(this._progressTimer); this._progressTimer = null;
    clearTimeout(this._trickleTimer); this._trickleTimer = null;
  }

  // Transform and opacity only, so the bar never shifts layout. `snap` writes the
  // state with the transition off, forces a reflow, then turns the transition back on.
  _paintProgress(state, { snap = false } = {}) {
    const bar = this.progressBar;
    if (!bar) return;
    const visible = state.phase === "loading" || state.phase === "done";
    const value = Math.max(0, Math.min(1, Number(state.value) || 0));
    if (snap) bar.style.transition = "none";
    bar.style.transform = `scaleX(${value})`;
    bar.dataset.loading = visible ? "true" : "false";
    bar.setAttribute("aria-valuenow", String(Math.round(value * 100)));
    if (visible) bar.removeAttribute("aria-hidden");
    else bar.setAttribute("aria-hidden", "true");
    if (snap) {
      void bar.offsetWidth;
      bar.style.transition = "";
    }
  }

  _wireBus() {
    this.bus?.on("tab:loading", ({ tabId, isLoading, canGoBack, canGoForward }) => {
      if (tabId === this.activeTabId) {
        this.setNavState(canGoBack, canGoForward, isLoading);
      }
    });

    this.bus?.on("tab:navigation-start", ({ tabId, navigation }) => {
      this._applyProgress(this.loadProgress.begin(tabId, { navigation }));
    });
    this.bus?.on("tab:progress", ({ tabId, progress, navigation }) => {
      this._applyProgress(this.loadProgress.progress(tabId, progress, navigation));
    });
    this.bus?.on("tab:loading", ({ tabId, isLoading, navigation }) => {
      this._applyProgress(this.loadProgress.loading(tabId, isLoading, navigation));
    });
  }

  destroy() {
    this._profileResize?.disconnect();
    this._stopActiveProgressTimers();
    for (const timers of this._tabTimers.values()) { clearTimeout(timers.pending); clearTimeout(timers.silence); }
    this._tabTimers.clear();
    super.destroy();
  }
}
