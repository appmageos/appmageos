import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase, fieldOwnsKey } from "@appmage/app-sdk/component";
import { wallpaperBackground } from "../../DesktopWallpaperBackground.js";
import { WorkspaceSwipe } from "./WorkspaceSwipe.js";
import { mirrorRect, cssPerLogicalOf } from "./PreviewMirrorRect.js";
import { findOutput, knownOutputs, workspacesFor } from "@appmage/app-sdk/presets";
import { overviewStateKey, withCurrent, windowLabel, windowAppId, windowLocalRect, stageLayout, spreadWindows, fullyVisible, canAddWorkspace, THUMB_FRAME } from "./WorkspaceOverviewLayout.js";

const WIDGET_META = {
  clock: ["clock", "Clock & Weather"], calendar: ["calendar3", "Calendar"],
  world: ["globe2", "World Clocks"], news: ["newspaper", "News"],
  system: ["speedometer2", "System Status"], notes: ["sticky", "Sticky note"],
  timer: ["hourglass-split", "Timer"], quicklinks: ["lightning-charge", "Quick Links"]
};
const DRAG_THRESHOLD = 8;
// The page fades in this long; live pictures (which do not follow CSS) are placed once it has (was 200 ms
// fade + 200 ms wait, which read as sluggish).
const OPEN_SETTLE_MS = 100;
// A burst of compositor events (a window mapping, then sizing) becomes one new layout.
const STATE_SETTLE_MS = 80;
const SWIPE_SETTLE_MS = 180;

/**
 * The workspace overview, after GNOME's Activities: the current workspace large with its own wallpaper
 * and desktop widgets, every window on it spread out so none overlap, each a live picture with its app icon and
 * title under it; the neighbouring workspaces peek in at the sides and a strip of all workspaces sits under the
 * search field. Click a window to go to it, a workspace to switch to it, drag a window onto a workspace to move it
 * there. Typing filters the windows; Enter goes to the only match or hands the text to the launcher's search.
 *
 * Pictures are compositor mirrors (DesktopWindowRpc.setPreviewMirror), drawn by appmage-remote above this page at
 * output-local coordinates: each page rectangle is shifted by the overlay's origin (the compositor's work area).
 * Workspace pictures are windows-only: the page draws each workspace's own wallpaper and widgets underneath,
 * because the desktop-background web view only ever shows the current workspace. A mirror ignores CSS clipping
 * and transforms, so pictures are placed only where they fit wholly in the page, after the opening animation.
 */
export class OsWorkspaceOverview extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.targets = [];
    this.layout = {};
    this.wallpaper = null;
    this.apps = new Map();
    this.query = "";
    this.selected = -1;
    this.mirrorIds = new Set();
    this._mirrorToken = 0;
    this._openToken = 0;
    this._switchToken = 0;
    this.drag = null;
    this.swipe = new WorkspaceSwipe({
      step: () => this.swipeStep(),
      canGo: dir => Boolean(this.targets[this.currentIndex + dir]),
      begin: () => this.beginSwipe(),
      move: offset => this.moveStage(offset),
      end: dir => this.endSwipe(dir)
    });
    this.readViewportGeometry = config.readViewportGeometry || (() => ({ insets: { top: 0, bottom: 0, left: 0, right: 0 } }));
    // This page's CSS pixel size (OsSystemOverlay.computeViewportScale): mirrors are placed in logical pixels.
    this.readViewportScale = config.readViewportScale || (() => null);
    this.onResize = () => {
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this.renderOverview(), 120);
    };
  }

  /** Output-local logical origin of this overlay's viewport (the compositor's work area). */
  origin() {
    const insets = this.readViewportGeometry()?.insets || {};
    return { x: Number(insets.left) || 0, y: Number(insets.top) || 0 };
  }

  async render() {
    this.applyStyles();
    this.element = this.el("section", "os-workspace-overview");
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", this.t("Workspace overview"));
    this.element.tabIndex = -1;
    this.element.addEventListener("keydown", event => this.onKeyDown(event));
    this.element.addEventListener("click", event => this.onClick(event));
    this.element.addEventListener("pointerdown", event => this.onPointerDown(event));
    // Two-finger touchpad scroll sideways: the workspaces follow the fingers.
    this.element.addEventListener("wheel", event => {
      if (!this.drag && this.swipe.wheel(event)) event.preventDefault();
    }, { passive: false });
    this.element.addEventListener("input", event => {
      if (event.target?.classList?.contains("wo-search-input")) this.setQuery(event.target.value);
    });
    return this.element;
  }

  async activate() {
    if (!this.element) return;
    this.element.classList.remove("shown");
    this.query = "";
    this.selected = -1;
    this.element.innerHTML = `<div class="wo-loading"><span class="spinner-border" aria-hidden="true"></span>${this.t("Loading workspaces…")}</div>`;
    // Every opening reads everything again; a close (or a newer opening) while reading wins.
    const opening = ++this._openToken;
    // Where an opening spends its time (just overview-perf reads these): start, data read, first frame shown,
    // live pictures placed. Milliseconds from performance.now().
    this.timings = { start: performance.now() };
    const [state, layout, wallpapers, apps, workspaceSettings] = await Promise.all([
      this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => ({ targets: [] })),
      this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" }).catch(() => ({})),
      this.rpc("WallpaperRpc.getWallpapers").catch(() => null),
      this.rpc("DesktopAppRegistryRpc.listApps").catch(() => null),
      this.rpc("OSConfigurationRpc.getSettings", { name: "workspaces" }).catch(() => null)
    ]);
    // Workspace Settings can show the same desktop items on every workspace (OsDesktopCanvas.isOnCurrentWorkspace).
    this.localizeDesktop = workspaceSettings?.localizeDesktop !== false;
    // The names Workspace Settings gives each workspace, in grid order (row by row).
    this.workspaceNames = Array.isArray(workspaceSettings?.names) ? workspaceSettings.names : [];
    if (opening !== this._openToken || !this.element) return;
    this.targets = this.workspacesHere(state);
    this._stateSequence = Number(state?.sequence);
    this.layout = layout || {};
    this.wallpaper = wallpapers ? { bg: wallpapers.desktop, layout: wallpapers.desktopConfig?.layout || "cover" } : null;
    const appList = Array.isArray(apps) ? apps : apps?.apps;
    if (Array.isArray(appList)) {
      this.apps = new Map();
      for (const app of appList) if (app?.id) this.apps.set(app.id, app);
    }
    window.removeEventListener("resize", this.onResize);
    window.addEventListener("resize", this.onResize);
    this.renderOverview({ mirrors: false });
    this.timings.dataReady = performance.now();
    requestAnimationFrame(() => {
      if (opening !== this._openToken) return;
      this.timings.firstFrame = performance.now();
      this.element?.classList.add("shown");
      this.element?.querySelector(".wo-search-input")?.focus();
      // Mirrors do not follow CSS transitions: place them once the page has settled.
      this._settleTimer = setTimeout(() => this.showMirrors(), OPEN_SETTLE_MS);
    });
  }

  /** The workspaces of the monitor this page is on; each on its own, they are named after it. */
  workspacesHere(state) {
    const targets = workspacesFor(state, this.readOverlayOutput?.());
    const several = new Set((state?.targets || []).map(target => target?.output)).size > 1;
    this.monitorName = several && state?.workspaceMode === "each" ? findOutput(knownOutputs(), targets[0]?.output)?.description || targets[0]?.output || "" : "";
    return targets;
  }

  deactivate() {
    this._openToken++;
    this.swipe?.cancel();
    clearTimeout(this._swipeTimer);
    window.removeEventListener("resize", this.onResize);
    clearTimeout(this._resizeTimer);
    clearTimeout(this._settleTimer);
    clearTimeout(this._stateTimer);
    this.endDrag();
    this.clearMirrors();
    this.element?.classList.remove("shown");
    // Nothing from this opening may show in the next one: the next opening reads the compositor again.
    this.targets = [];
    this.scene = null;
    this.selected = -1;
    this.query = "";
    if (this.element) this.element.innerHTML = "";
  }

  close() {
    this.deactivate();
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  /**
   * A compositor state that arrived while the overview is open (OsSystemOverlay forwards compositor-state-changed):
   * a window opened, closed, moved or changed its title, or the desktop changed. The overview is laid out again so
   * it never shows, or tries to picture, windows that are gone. States older than the one shown, and
   * states while a window is being dragged, are ignored. Returns whether a new layout was scheduled.
   */
  noteState(state) {
    if (!Array.isArray(state?.targets) || !this.element?.classList.contains("shown") || this.drag) return false;
    const sequence = Number(state.sequence);
    if (Number.isFinite(sequence) && Number.isFinite(this._stateSequence) && sequence < this._stateSequence) return false;
    if (Number.isFinite(sequence)) this._stateSequence = sequence;
    const targets = this.workspacesHere(state);
    if (overviewStateKey(targets) === overviewStateKey(this.targets)) return false;
    this.targets = targets;
    clearTimeout(this._stateTimer);
    this._stateTimer = setTimeout(() => this.relayout(), STATE_SETTLE_MS);
    return true;
  }

  /** Lays the open overview out again, keeping the query, the selected window and the search field's focus. */
  relayout() {
    if (!this.element?.classList.contains("shown")) return;
    const searching = this.element.contains(document.activeElement) && document.activeElement?.classList?.contains("wo-search-input");
    const selectedView = this.windows?.[this.selected]?.viewId;
    this.renderOverview({ mirrors: false });
    const index = selectedView === undefined ? -1 : this.windows.findIndex(item => item.viewId === selectedView);
    if (this.selected >= 0) this.select(index >= 0 ? index : Math.min(this.selected, this.windows.length - 1));
    if (searching) this.element.querySelector(".wo-search-input")?.focus();
    this.showMirrors();
  }

  // ---- swiping between workspaces (WorkspaceSwipe) -------------------------------------------

  /** How far the stage moves to bring a neighbour to the centre: the distance between their cards. */
  swipeStep() {
    const geo = this.scene?.geo;
    const current = geo?.current;
    const next = geo?.cards?.find(card => card.offset === 1) || geo?.cards?.find(card => card.offset === -1);
    return Math.max(1, next && current ? Math.abs(next.x - current.x) : current?.width || window.innerWidth);
  }

  /** Live pictures do not follow CSS: they go while the stage moves, the page's own drawing follows the fingers. */
  beginSwipe() {
    clearTimeout(this._swipeTimer);
    this.clearMirrors();
    this.element?.querySelectorAll(".wo-window.live").forEach(node => node.classList.remove("live"));
    const stage = this.element?.querySelector(".wo-stage");
    stage?.classList.remove("settling");
  }

  moveStage(offset) {
    const stage = this.element?.querySelector(".wo-stage");
    if (stage) stage.style.translate = `${Math.round(offset)}px 0`;
  }

  /** Snaps to the neighbour the swipe chose (and makes it current) or back. */
  endSwipe(dir) {
    const stage = this.element?.querySelector(".wo-stage");
    stage?.classList.add("settling");
    this.moveStage(-dir * this.swipeStep());
    clearTimeout(this._swipeTimer);
    this._swipeTimer = setTimeout(async () => {
      if (!this.element?.classList.contains("shown")) return;
      if (dir) {
        await this.switchWorkspace(this.currentIndex + dir);
      } else {
        stage?.classList.remove("settling");
        if (stage) stage.style.translate = "";
        this.showMirrors();
      }
    }, SWIPE_SETTLE_MS);
  }

  get currentIndex() {
    return Math.max(0, this.targets.findIndex(target => target.current));
  }

  /** The current workspace's windows, each with its slot in the page, in reading order. */
  get windows() {
    return this.scene?.windows || [];
  }

  /** Computes where everything goes for the page as it is now. */
  computeScene(width = window.innerWidth, height = window.innerHeight) {
    const current = this.targets[this.currentIndex] || {};
    const output = { width: Math.max(1, Number(current.logicalWidth) || 1920), height: Math.max(1, Number(current.logicalHeight) || 1080) };
    const geo = stageLayout({
      width, height, aspect: output.width / output.height, count: this.targets.length, currentIndex: this.currentIndex,
      addTile: canAddWorkspace(this.targets)
    });
    const raw = (current.windows || []).map(win => ({ ...win, ...windowLocalRect(win, current, current, output) }));
    const slots = spreadWindows(raw, { width: geo.current.width, height: geo.current.height }, {
      maxScale: geo.current.width / output.width, gap: Math.round(Math.max(12, geo.current.width * 0.02)), label: 30, padding: 20
    });
    const windows = raw.map((win, i) => ({
      win, viewId: Number(win.id), title: windowLabel(win, this.appName(windowAppId(win))) || this.t("Window"),
      appId: windowAppId(win), slot: { x: geo.current.x + slots[i].x, y: geo.current.y + slots[i].y, width: slots[i].width, height: slots[i].height }
    })).sort((a, b) => a.slot.y - b.slot.y || a.slot.x - b.slot.x);
    return { width, height, output, geo, windows };
  }

  renderOverview({ mirrors = true } = {}) {
    if (!this.element) return;
    this.scene = this.computeScene();
    const { geo, windows, output } = this.scene;
    const bg = this.wallpaper ? wallpaperBackground(this.wallpaper.bg, this.wallpaper.layout, 0) : "";
    const box = rect => `left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px`;
    const cards = geo.cards.map((rect, index) => {
      if (Math.abs(rect.offset) > 1) return "";
      const target = this.targets[index];
      const current = rect.offset === 0;
      const label = this.workspaceLabel(index, target);
      const sketch = this.workspaceSketch(target, output, { windows: !current });
      return `<div class="wo-card${current ? " current" : " neighbour"}" data-index="${index}" role="button" tabindex="-1" aria-label="${this.escape(label)}"
        style="${escapeHtml(box(rect))};background:${escapeHtml(bg || "var(--wo-fallback-bg)")}">${sketch}</div>`;
    }).join("");
    // The thumbnail's button is its picture plus a frame: the compositor draws the live picture over the picture's
    // rectangle only (a mirror ignores CSS), so the frame, the current workspace's accent and the name under it
    // stay visible (Desktop 1's number was hidden under its picture).
    const framed = rect => box({ x: rect.x - THUMB_FRAME, y: rect.y - THUMB_FRAME, width: rect.width + 2 * THUMB_FRAME, height: rect.height + 2 * THUMB_FRAME });
    const thumbs = geo.thumbs.map((rect, index) => {
      const target = this.targets[index];
      return `<button type="button" class="wo-thumb${target?.current ? " current" : ""}" data-index="${index}" aria-label="${this.escape(this.workspaceLabel(index, target))}"
        aria-current="${target?.current ? "true" : "false"}" style="${escapeHtml(framed(rect))}"><span class="wo-thumb-picture" style="background:${escapeHtml(bg || "var(--wo-fallback-bg)")}">${this.workspaceSketch(target, output, { windows: true, widgets: false })}</span><span class="wo-thumb-label"><span data-i18n-skip>${this.escape(this.workspaceName(index, target))}</span></span></button>`;
    }).join("");
    const add = geo.add ? `<button type="button" class="wo-new" style="${escapeHtml(framed(geo.add))}"><span class="wo-thumb-picture"><i class="bi bi-plus-lg" aria-hidden="true"></i></span><span class="wo-thumb-label"><span>${this.t("New workspace")}</span></span></button>` : "";
    const nav = [["prev", -1, "chevron-left", this.t("Previous workspace")], ["next", 1, "chevron-right", this.t("Next workspace")]]
      .filter(([key]) => geo[key])
      .map(([key, dir, icon, label]) => `<button type="button" class="wo-nav" data-dir="${dir}" aria-label="${this.escape(label)}" title="${this.escape(label)}" style="${escapeHtml(box(geo[key]))}"><i class="bi bi-${icon}" aria-hidden="true"></i></button>`)
      .join("");
    // An empty workspace says so, under its picture (the picture covers anything drawn on the card).
    const caption = windows.length ? "" : `<div class="wo-caption" style="${escapeHtml(box(geo.caption))}">${this.t("No windows")}</div>`;
    const wins = windows.map((item, i) => {
      const icon = this.iconUrl(item.appId);
      const appName = this.appName(item.appId) || item.appId;
      const s = item.slot;
      return `<button type="button" class="wo-window${i === this.selected ? " selected" : ""}" data-window="${i}" data-view="${escapeHtml(item.viewId)}"
          aria-label="${this.escape(appName && appName !== item.title ? `${item.title}, ${appName}` : item.title)}" style="${escapeHtml(box(s))}">
          <img class="wo-window-placeholder" alt="" src="${icon}" data-img-fallback="icon">
        </button>
        <div class="wo-window-label" data-window="${i}" style="left:${escapeHtml(s.x + s.width / 2)}px;top:${escapeHtml(s.y + s.height + 6)}px;max-width:${Math.max(120, s.width + 40)}px">
          <img alt="" src="${icon}" data-img-fallback="icon"><span data-i18n-skip>${this.escape(item.title)}</span>
        </div>`;
    }).join("");
    this.element.innerHTML = `
      <div class="wo-search" style="${escapeHtml(box(geo.search))}"><i class="bi bi-search" aria-hidden="true"></i>
        <input type="search" class="wo-search-input" placeholder="${this.t("Type to search")}" aria-label="${this.t("Search windows, apps and files")}" value="${this.escape(this.query)}"></div>
      <div class="wo-thumbs" role="group" aria-label="${this.t("Workspaces")}">${this.monitorName ? `<span class="wo-monitor" data-i18n-skip>${this.escape(this.monitorName)}</span>` : ""}${thumbs}${add}</div>
      <div class="wo-stage">${cards}
      <div class="wo-windows" role="listbox" aria-label="${this.t("Windows on this workspace")}">${wins}</div></div>
      ${nav}${caption}
      <div class="wo-hint" aria-live="polite"></div>`;
    this.applyQuery();
    if (mirrors) this.showMirrors();
  }

  /**
   * The name shown under a workspace's thumbnail: the one given in Workspace Settings, else "Workspace <n>"
   * (translated; the saved default names are English).
   */
  workspaceName(index, target) {
    const columns = Number(target?.gridWidth) || this.targets.length || 1;
    const cell = (Number(target?.workspaceY) || 0) * columns + (Number(target?.workspaceX) || 0);
    const saved = String(this.workspaceNames?.[cell] ?? "").trim();
    return saved && saved !== `Workspace ${cell + 1}` ? saved : this.t("Workspace {n}", { n: index + 1 });
  }

  /** Screen reader name: the visible name first, then its windows; which one is current is aria-current. */
  workspaceLabel(index, target) {
    const count = (target?.windows || []).length;
    return `${this.workspaceName(index, target)}, ${count === 1 ? this.t("1 window") : this.t("{count} windows", { count })}`;
  }

  /** That workspace's own desktop widgets, and (when its windows are not live) a box per window, in percent. */
  workspaceSketch(target, output, { windows = false, widgets = true } = {}) {
    if (!target) return "";
    const key = `${target.workspaceX},${target.workspaceY}`;
    const current = this.targets[this.currentIndex] || {};
    const items = [];
    if (widgets) {
      const here = item => this.localizeDesktop === false || (item.workspace || "0,0") === key;
      for (const widget of (this.layout.widgets || []).filter(here)) {
        items.push(this.widgetPreview(widget, output.width, output.height));
      }
    }
    if (windows) {
      for (const win of target.windows || []) {
        const rect = windowLocalRect(win, target, current, output);
        items.push(`<span class="wo-mini-window" style="${this.boxStyle(rect, output.width, output.height)}"></span>`);
      }
    }
    return `<span class="wo-sketch">${items.join("")}</span>`;
  }

  widgetPreview(widget, width, height) {
    const [icon, fallback] = WIDGET_META[widget.type] || ["grid", widget.type || "Widget"];
    const color = widget.type === "notes" ? (widget.color || "yellow") : "glass";
    return `<span class="wo-mini-widget widget-${this.escape(color)}" style="${this.boxStyle(widget, width, height)}"><i class="bi bi-${escapeHtml(icon)}"></i><b data-i18n-skip>${this.escape(widget.title || fallback)}</b></span>`;
  }

  boxStyle(item, width, height) {
    const left = Math.max(0, Math.min(96, Number(item.x || 0) / width * 100));
    const top = Math.max(0, Math.min(92, Number(item.y || 0) / height * 100));
    const boxWidth = Math.max(4, Math.min(100 - left, Number(item.w || item.width || 280) / width * 100));
    const boxHeight = Math.max(4, Math.min(100 - top, Number(item.h || item.height || 180) / height * 100));
    return `left:${left.toFixed(2)}%;top:${top.toFixed(2)}%;width:${boxWidth.toFixed(2)}%;height:${boxHeight.toFixed(2)}%`;
  }

  appName(appId) {
    return this.apps.get(appId)?.name || "";
  }

  iconUrl(appId) {
    const app = this.apps.get(appId);
    return `/assets/icons?name=${encodeURIComponent(app?.icon || appId || "application-x-executable")}`;
  }

  // ---- live pictures -------------------------------------------------------------------------

  /**
   * The mirrors this page wants, each {id, rect (output-local), ...source}: a live picture per matching window,
   * the windows of each workspace in the strip, and of each neighbour card that fits wholly in the page.
   */
  wantedMirrors() {
    if (!this.scene) return [];
    const o = this.origin();
    const { geo, width, height } = this.scene;
    // Page CSS pixels to the compositor's logical pixels, inside each box (PreviewMirrorRect).
    const k = cssPerLogicalOf(this.readViewportScale?.());
    const at = rect => mirrorRect(rect, o, k);
    const wanted = [];
    this.windows.forEach((item, i) => {
      if (!this.matches(item) || this.drag?.index === i) return;
      if (!fullyVisible(item.slot, width, height)) return;
      wanted.push({ id: `overview:win:${item.viewId}:`, viewId: item.viewId, rect: at(item.slot), fps: 30 });
    });
    // A compositor plugin that does not name these picture modes would draw the current desktop's background
    // surface into every workspace picture: keep the page's own sketch instead.
    const modes = this.targets[this.currentIndex]?.mirrorModes || [];
    if (!modes.includes("windowsOnly") || !modes.includes("desktop")) return wanted;
    const source = target => ({ workspace: { x: target.workspaceX, y: target.workspaceY }, output: target.output });
    // Each workspace's real desktop (wallpaper, widgets, icons): live for the current one, else as it was last
    // left; the compositor keeps it under the window pictures. Refused for a desktop not left since login: the
    // page's sketch shows through.
    geo.thumbs.forEach((rect, index) => {
      const target = this.targets[index];
      if (!target) return;
      wanted.push({ id: `overview:thumb-desk:${index}:`, ...source(target), desktop: true, rect: at(rect), fps: 2 });
      wanted.push({ id: `overview:thumb:${index}:`, ...source(target), windowsOnly: true, rect: at(rect), fps: 5 });
    });
    geo.cards.forEach((rect, index) => {
      const target = this.targets[index];
      if (!target || Math.abs(rect.offset) > 1 || !fullyVisible(rect, width, height)) return;
      wanted.push({ id: `overview:desk:${index}:`, ...source(target), desktop: true, rect: at(rect), fps: rect.offset === 0 ? 10 : 2 });
      if (rect.offset !== 0) wanted.push({ id: `overview:ws:${index}:`, ...source(target), windowsOnly: true, rect: at(rect), fps: 10 });
    });
    return wanted;
  }

  async showMirrors() {
    if (!this.element?.isConnected || !this.element.classList.contains("shown")) return;
    const token = ++this._mirrorToken;
    const wanted = this.wantedMirrors();
    const keep = new Set(wanted.map(mirror => mirror.id));
    this._wantedIds = keep;
    await Promise.all([...this.mirrorIds].filter(id => !keep.has(id)).map(id => {
      this.mirrorIds.delete(id);
      return this.rpc("DesktopWindowRpc.clearPreviewMirrors", { prefix: id }).catch(() => {});
    }));
    await Promise.all(wanted.map(async ({ id, ...input }) => {
      try {
        const result = await this.rpc("DesktopWindowRpc.setPreviewMirror", { id, ...input });
        if (!result?.success || result.result === "error" || result.error) {
          // Logged so a missing picture can be explained from shell-desktop.log (2026-12-16).
          const level = /no picture of that desktop/u.test(String(result?.error || "")) ? "debug" : "warn";
          this.log[level]("Overview mirror refused", { id, code: result?.code, error: result?.error });
          return;
        }
        // Answered after the overview closed, or after a newer placement that no longer wants it: a picture left
        // behind would float over the desktop with nothing to remove it.
        if (!this.element?.classList.contains("shown") || (token !== this._mirrorToken && !this._wantedIds?.has(id))) {
          await this.rpc("DesktopWindowRpc.clearPreviewMirrors", { prefix: id }).catch(() => {});
          return;
        }
        this.mirrorIds.add(id);
        if (token === this._mirrorToken && input.viewId) {
          this.element?.querySelector(`.wo-window[data-view="${input.viewId}"]`)?.classList.add("live");
        }
      } catch (error) {
        // A desktop not left since login has no picture yet (the RPC throws it): the page's sketch shows instead.
        const level = /no picture of that desktop/u.test(String(error?.message || "")) ? "debug" : "warn";
        this.log[level]("Overview mirror unavailable", { id, error: error?.message });
      }
    }));
    if (token !== this._mirrorToken || !this.element?.isConnected) return;
    if (this.timings && !this.timings.mirrorsPlaced) this.timings.mirrorsPlaced = performance.now();
  }

  clearMirrors() {
    this._mirrorToken++;
    this.mirrorIds.clear();
    this.rpc("DesktopWindowRpc.clearPreviewMirrors", { prefix: "overview:" }).catch(() => {});
  }

  // ---- search --------------------------------------------------------------------------------

  matches(item) {
    const q = this.query.trim().toLowerCase();
    if (!q) return true;
    return [item.title, item.appId, this.appName(item.appId)].some(text => String(text || "").toLowerCase().includes(q));
  }

  setQuery(value) {
    this.query = String(value || "");
    this.applyQuery();
    this.showMirrors();
  }

  applyQuery() {
    const matching = [];
    this.windows.forEach((item, i) => {
      const on = this.matches(item);
      if (on) matching.push(i);
      this.element?.querySelectorAll(`[data-window="${i}"]`).forEach(node => node.classList.toggle("dim", !on));
    });
    if (this.query.trim() && !matching.includes(this.selected)) this.select(matching[0] ?? -1);
    const hint = this.element?.querySelector(".wo-hint");
    if (hint) {
      hint.textContent = this.query.trim()
        ? (matching.length === 1 ? this.t("Enter goes to this window") : this.t("Enter searches apps, files and settings"))
        : "";
    }
  }

  /** Enter in the search: the one matching window, else the launcher's search with the same text. */
  submitSearch() {
    const matching = this.windows.map((item, i) => (this.matches(item) ? i : -1)).filter(i => i >= 0);
    if (matching.length === 1) return this.focusWindow(matching[0]);
    if (this.selected >= 0 && this.query.trim() === "") return this.focusWindow(this.selected);
    return this.handOffToLauncher(this.query.trim());
  }

  handOffToLauncher(query) {
    this.deactivate();
    // Same interactive lane: the launcher replaces the overview.
    return this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: "launcher", lane: "interactive", source: { coordinateSpace: "screen" }, anchor: {}, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
      props: query ? { query } : {}
    }).catch(error => this.log.warn("Launcher hand-off failed", { error: error.message }));
  }

  // ---- actions -------------------------------------------------------------------------------

  async focusWindow(index) {
    const item = this.windows[index];
    if (!item) return;
    this.clearMirrors();
    await this.rpc("DesktopWindowRpc.focusCompositorView", { viewId: item.viewId }).catch(error => this.log.warn("Focus failed", { error: error.message }));
    this.close();
  }

  /** Makes workspace @index current; the overview stays open on it. */
  /**
   * Makes workspace @index current, like GNOME: the real workspace switches at once, behind the overview and
   * without the slide (instant), and the overview shows it in the same frame; the compositor's answer then
   * confirms (or corrects) what is shown. Closing leaves you there.
   */
  async switchWorkspace(index, { selectLast = false } = {}) {
    const target = this.targets[index];
    if (!target) return;
    const switching = !target.current;
    const move = { start: performance.now() };
    if (switching) this.targets = withCurrent(this.targets, index);
    this.renderOverview({ mirrors: false });
    this.select(this.windows.length ? (selectLast ? this.windows.length - 1 : 0) : -1);
    move.rendered = performance.now();
    globalThis.requestAnimationFrame?.(() => { move.painted = performance.now(); });
    this.lastMove = move;
    this.showMirrors();
    if (!switching) return;
    const token = ++this._switchToken;
    const result = await this.rpc("DesktopWindowRpc.setWorkspace", {
      x: target.workspaceX, y: target.workspaceY, output: target.output, instant: true
    }).catch(error => {
      this.log.warn("Workspace switch failed", { error: error?.message });
      return null;
    });
    move.confirmed = performance.now();
    if (token !== this._switchToken || !this.element?.classList.contains("shown")) return;
    const state = result?.state || await this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => null);
    if (state?.targets) this.noteState(state);
  }

  async moveWindow(index, workspaceIndex) {
    const item = this.windows[index];
    const target = this.targets[workspaceIndex];
    if (!item || !target || target.current) return false;
    const result = await this.rpc("DesktopWindowRpc.moveViewToWorkspace", { viewId: item.viewId, x: target.workspaceX, y: target.workspaceY }).catch(() => null);
    const state = await this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => null);
    if (state?.targets) this.targets = this.workspacesHere(state);
    this.selected = -1;
    this.renderOverview();
    return Boolean(result?.success);
  }

  /**
   * "New workspace": one more column through the same action as Workspace Settings and the Assistant
   * (DesktopWindowRpc.configureWorkspaceGrid {add: 1}), then goes to it; the overview stays open on it.
   */
  async addWorkspace() {
    if (this._adding || !canAddWorkspace(this.targets)) return false;
    this._adding = true;
    const was = this.targets[this.currentIndex] || {};
    const columns = Number(was.gridWidth) || this.targets.length;
    try {
      const result = await this.rpc("DesktopWindowRpc.configureWorkspaceGrid", { add: 1 }).catch(error => {
        this.log.warn("Adding a workspace failed", { error: error?.message });
        return null;
      });
      if (!this.element?.classList.contains("shown")) return false;
      const state = result ? await this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => null) : null;
      const targets = this.workspacesHere(state);
      const index = targets.findIndex(target => target.workspaceX === columns && target.workspaceY === (Number(was.workspaceY) || 0));
      if (!result || result.success === false || index < 0) {
        const hint = this.element.querySelector(".wo-hint");
        if (hint) hint.textContent = this.t("Could not add a workspace");
        return false;
      }
      if (Number.isFinite(Number(state.sequence))) this._stateSequence = Number(state.sequence);
      this.targets = targets;
      await this.switchWorkspace(index);
      return true;
    } finally {
      this._adding = false;
    }
  }

  select(index) {
    this.selected = index;
    this.element?.querySelectorAll(".wo-window").forEach(node => node.classList.toggle("selected", Number(node.dataset.window) === index));
    if (index >= 0) this.element?.querySelector(`.wo-window[data-window="${index}"]`)?.scrollIntoView?.({ block: "nearest" });
  }

  onClick(event) {
    if (this._suppressClick) {
      this._suppressClick = false;
      return undefined;
    }
    const target = event.target;
    const win = target?.closest?.(".wo-window");
    if (win) return this.focusWindow(Number(win.dataset.window));
    if (target?.closest?.(".wo-new")) return this.addWorkspace();
    const nav = target?.closest?.(".wo-nav");
    if (nav) return this.switchWorkspace(this.currentIndex + Number(nav.dataset.dir));
    const workspace = target?.closest?.(".wo-thumb, .wo-card.neighbour");
    if (workspace) return this.switchWorkspace(Number(workspace.dataset.index));
    if (target?.closest?.(".wo-search")) return;
    // The current workspace's empty space, or anywhere else: leave the overview to the current workspace.
    this.close();
  }

  // ---- drag a window onto a workspace --------------------------------------------------------

  onPointerDown(event) {
    // A finger on the workspace area (not on a window, which it drags) swipes between workspaces.
    if (event.pointerType === "touch" && !event.target?.closest?.(".wo-window, .wo-search, .wo-thumb, .wo-new, .wo-nav")) {
      const startY = event.clientY;
      this.swipe.touchStart(event.clientX);
      this._onSwipeMove = e => { if (this.swipe.touchMove(e.clientX, e.clientY, startY)) this._suppressClick = true; };
      this._onSwipeUp = () => {
        window.removeEventListener("pointermove", this._onSwipeMove);
        window.removeEventListener("pointerup", this._onSwipeUp);
        window.removeEventListener("pointercancel", this._onSwipeUp);
        this.swipe.touchEnd();
      };
      window.addEventListener("pointermove", this._onSwipeMove);
      window.addEventListener("pointerup", this._onSwipeUp);
      window.addEventListener("pointercancel", this._onSwipeUp);
      return;
    }
    const win = event.target?.closest?.(".wo-window");
    if (!win || event.button !== 0) return;
    this.drag = { index: Number(win.dataset.window), startX: event.clientX, startY: event.clientY, moved: false, pointerId: event.pointerId };
    this._onPointerMove = e => this.onPointerMove(e);
    this._onPointerUp = e => this.onPointerUp(e);
    window.addEventListener("pointermove", this._onPointerMove);
    window.addEventListener("pointerup", this._onPointerUp);
  }

  onPointerMove(event) {
    const drag = this.drag;
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
    if (!drag.moved) {
      drag.moved = true;
      const item = this.windows[drag.index];
      this.rpc("DesktopWindowRpc.clearPreviewMirrors", { prefix: `overview:win:${item.viewId}:` }).catch(() => {});
      this.mirrorIds.delete(`overview:win:${item.viewId}:`);
      this.element.querySelectorAll(`[data-window="${drag.index}"]`).forEach(node => node.classList.add("dragging"));
      drag.ghost = this.el("div", "wo-ghost");
      drag.ghost.innerHTML = `<img alt="" src="${this.iconUrl(item.appId)}"><span data-i18n-skip>${this.escape(item.title)}</span>`;
      this.element.append(drag.ghost);
    }
    drag.ghost.style.left = `${event.clientX}px`;
    drag.ghost.style.top = `${event.clientY}px`;
    const over = this.dropTarget(event.clientX, event.clientY);
    this.element.querySelectorAll(".drop-over").forEach(node => node.classList.remove("drop-over"));
    over?.classList.add("drop-over");
  }

  dropTarget(x, y) {
    const node = document.elementFromPoint?.(x, y)?.closest?.(".wo-thumb, .wo-card.neighbour");
    return node && !this.targets[Number(node.dataset.index)]?.current ? node : null;
  }

  async onPointerUp(event) {
    const drag = this.drag;
    if (!drag) return;
    const over = drag.moved ? this.dropTarget(event.clientX, event.clientY) : null;
    this.endDrag();
    if (!drag.moved) return;
    // The click that follows a drop is not a click on what lies under the pointer.
    this._suppressClick = true;
    setTimeout(() => { this._suppressClick = false; }, 0);
    if (over) await this.moveWindow(drag.index, Number(over.dataset.index));
    else this.renderOverview();
  }

  endDrag() {
    if (this._onPointerMove) window.removeEventListener("pointermove", this._onPointerMove);
    if (this._onPointerUp) window.removeEventListener("pointerup", this._onPointerUp);
    this._onPointerMove = this._onPointerUp = null;
    this.drag?.ghost?.remove();
    this.element?.querySelectorAll(".drop-over, .dragging").forEach(node => node.classList.remove("drop-over", "dragging"));
    this.drag = null;
  }

  // ---- keyboard ------------------------------------------------------------------------------

  onKeyDown(event) {
    const inSearch = event.target?.classList?.contains("wo-search-input");
    if (event.key === "Escape") {
      event.preventDefault();
      if (this.query) {
        this.query = "";
        const input = this.element.querySelector(".wo-search-input");
        if (input) input.value = "";
        return this.setQuery("");
      }
      return this.close();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      // A workspace, "New workspace" or a previous/next button reached with Tab does what a click does.
      const button = event.target?.closest?.(".wo-thumb, .wo-new, .wo-nav");
      if (button) return this.onClick({ target: button });
      if (inSearch && this.query.trim()) return this.submitSearch();
      if (this.selected >= 0) return this.focusWindow(this.selected);
      return this.close();
    }
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const next = this.currentIndex + (event.key === "PageDown" ? 1 : -1);
      if (next >= 0 && next < this.targets.length) this.switchWorkspace(next);
      return;
    }
    if (["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key) && !(fieldOwnsKey(event) && (event.target.value || event.shiftKey || event.ctrlKey))) {
      event.preventDefault();
      this.step(["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1);
    }
  }

  /** Moves the selection through the windows; past the first or last, to the previous or next workspace. */
  step(delta) {
    const next = this.selected + delta;
    if (next >= 0 && next < this.windows.length) return this.select(next);
    const workspace = this.currentIndex + delta;
    if (workspace >= 0 && workspace < this.targets.length) return this.switchWorkspace(workspace, { selectLast: delta < 0 });
    return undefined;
  }

  escape(value) { return escapeHtml(value); }

  applyStyles() {
    if (document.getElementById("OsWorkspaceOverview-style")) return;
    const style = document.createElement("style");
    style.id = "OsWorkspaceOverview-style";
    // The backdrop is opaque: backdrop-filter cannot blur other Wayland surfaces (the page only sees its own pixels),
    // and a see-through one let the desktop's clock and icons show behind the thumbnails. It is
    // a dark stage in light and dark themes alike (the scrim token, lifted a little by the theme's surface), so the
    // workspaces' wallpapers read as pictures; the text on it stays light.
    // Nothing that carries a mirror is transformed or animated once shown: mirrors do not follow CSS.
    style.textContent = `
      .os-workspace-overview{--wo-fallback-bg:linear-gradient(145deg,#30415b,#111722);--wo-accent:var(--os-accent,#5aa9ff);--wo-on-accent:var(--os-on-accent,#fff);position:fixed;inset:0;overflow:hidden;color:var(--os-on-color, #fff);background:linear-gradient(color-mix(in srgb,var(--os-surface-3,#1e2633) 20%,transparent),color-mix(in srgb,var(--os-surface-3,#1e2633) 20%,transparent)),var(--os-scrim-color,#000);outline:none;opacity:0;transition:opacity ${OPEN_SETTLE_MS}ms var(--os-motion-easing-standard,ease)}
      .os-workspace-overview.shown{opacity:1}
      .wo-loading{display:grid;place-items:center;align-content:center;gap:12px;block-size:100%}
      .wo-search{position:absolute;z-index:1;display:flex;align-items:center;gap:10px;padding:0 18px;box-sizing:border-box;border-radius:var(--os-radius-pill,999px);background:color-mix(in srgb,var(--os-on-color, #fff) 12%,transparent);border:1px solid color-mix(in srgb,var(--os-on-color, #fff) 10%,transparent);transition:background var(--os-motion-duration-fast,120ms)}
      .wo-search:focus-within{background:color-mix(in srgb,var(--os-on-color, #fff) 18%,transparent);border-color:var(--wo-accent)}
      .wo-search i{opacity:.75}.wo-search-input{flex:1;min-inline-size:0;border:0;background:transparent;color:inherit;font-size:1.05rem;outline:none}
      /* One focus look for the search: the pill's (:focus-within, while typing with either input). The field inside
         draws no ring of its own (a square purple ring inside the highlighted pill). */
      .wo-search-input:focus,.wo-search-input:focus-visible{outline:none;box-shadow:none}.wo-search-input::placeholder{color:color-mix(in srgb,var(--os-on-color, #fff) 60%,transparent)}
      /* A thumbnail is a frame around its picture (the live picture covers only the picture), its name under it.
         The keyboard ring is the shared one (framework-base.css), drawn outside the frame. The search, the
         thumbnails and "New workspace" come before the full-page stage in the page, so they are lifted above it
         (z-index): under it, a click or a drop on them landed on the stage and closed the overview (2026-12-16). */
      .wo-thumb,.wo-new{position:absolute;z-index:1;padding:0;margin:0;border:1px solid color-mix(in srgb,var(--os-on-color, #fff) 22%,transparent);border-radius:var(--os-radius-lg, 10px);box-sizing:border-box;cursor:pointer;color:var(--os-on-color, #fff);font:inherit;background:color-mix(in srgb,var(--os-on-color, #fff) 8%,transparent);box-shadow:var(--os-shadow-lg, 0 8px 22px rgba(0,0,0,.5));transition:border-color var(--os-motion-duration-fast,120ms),background-color var(--os-motion-duration-fast,120ms)}
      .wo-thumb:hover,.wo-new:hover{border-color:color-mix(in srgb,var(--os-on-color, #fff) 55%,transparent);background-color:color-mix(in srgb,var(--os-on-color, #fff) 16%,transparent)}
      .wo-thumb.current{border-color:var(--wo-accent);background:var(--wo-accent)}
      .wo-thumb-picture{position:absolute;inset:${THUMB_FRAME - 1}px;border-radius:var(--os-radius-sm, 6px);overflow:hidden;background-size:cover;background-position:center}
      .wo-thumb-label{position:absolute;inset-block-start:calc(100% + 6px);inset-inline:-12px;display:flex;justify-content:center;pointer-events:none}
      .wo-thumb-label span{max-inline-size:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 10px;border-radius:var(--os-radius-pill,999px);font-size:.78rem;font-weight:600;color:color-mix(in srgb,var(--os-on-color, #fff) 82%,transparent)}
      .wo-thumb.current .wo-thumb-label span{background:var(--wo-accent);color:var(--wo-on-accent)}
      .wo-new{border-style:dashed;background:transparent;box-shadow:none}
      .wo-new .wo-thumb-picture{display:grid;place-items:center;font-size:1.6rem;color:color-mix(in srgb,var(--os-on-color, #fff) 70%,transparent)}
      .wo-nav{position:absolute;display:grid;place-items:center;padding:0;border:1px solid color-mix(in srgb,var(--os-on-color, #fff) 22%,transparent);border-radius:50%;background:color-mix(in srgb,var(--os-on-color, #fff) 10%,transparent);color:var(--os-on-color, #fff);font-size:1.2rem;cursor:pointer;transition:background-color var(--os-motion-duration-fast,120ms),border-color var(--os-motion-duration-fast,120ms)}
      .wo-nav:hover{background-color:color-mix(in srgb,var(--os-on-color, #fff) 20%,transparent);border-color:color-mix(in srgb,var(--os-on-color, #fff) 55%,transparent)}
      .wo-caption{position:absolute;display:flex;align-items:center;justify-content:center;font-size:.95rem;color:color-mix(in srgb,var(--os-on-color, #fff) 65%,transparent);pointer-events:none}
      .wo-stage{position:absolute;inset:0}
      .wo-stage.settling{transition:translate ${SWIPE_SETTLE_MS}ms cubic-bezier(.2,.8,.2,1)}
      @media (prefers-reduced-motion:reduce){.wo-stage.settling{transition:none}}
      .wo-card{position:absolute;border-radius:var(--os-card-radius);overflow:hidden;box-shadow:var(--os-shadow-xl, 0 18px 50px rgba(0,0,0,.5))}
      .wo-card.neighbour{cursor:pointer;opacity:.9;transition:opacity var(--os-motion-duration-fast,120ms)}
      .wo-card.neighbour:hover{opacity:1}
      .drop-over{outline:3px solid var(--wo-accent);outline-offset:2px}
      .wo-sketch{position:absolute;inset:0}
      .wo-mini-window,.wo-mini-widget{position:absolute;box-sizing:border-box;border-radius:var(--os-radius-xs, 4px);overflow:hidden}
      .wo-mini-window{border:1px solid color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent);background:rgba(22,29,43,.7)}
      .wo-mini-widget{display:flex;align-items:center;justify-content:center;gap:5px;padding:4px;background:rgba(18,24,36,.55);border:1px solid color-mix(in srgb, var(--os-on-color, #fff) 18%, transparent);font-size:clamp(6px,.72vw,11px)}
      .wo-thumb .wo-mini-widget{display:none}
      .wo-mini-widget b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .widget-yellow{background:#fff1a8;color:#2b2412}.widget-blue{background:#bfe3ff;color:#102438}.widget-green{background:#c8f3c9;color:#102a16}.widget-pink{background:#ffc7df;color:#381424}.widget-neutral{background:#f1f3f5;color:#202733}
      .wo-window{position:absolute;display:grid;place-items:center;padding:0;border:0;border-radius:var(--os-radius-sm, 6px);background:rgba(20,26,38,.85);cursor:pointer;box-shadow:var(--os-shadow-lg, 0 10px 28px rgba(0,0,0,.45));outline:3px solid transparent;outline-offset:4px;transition:outline-color var(--os-motion-duration-fast,120ms)}
      .wo-window.live{background:transparent;box-shadow:none}
      .wo-window.live .wo-window-placeholder{visibility:hidden}
      .wo-window-placeholder{inline-size:min(64px,40%);block-size:auto;opacity:.85}
      .wo-window:hover,.wo-window:focus-visible,.wo-window.selected{outline-color:color-mix(in srgb,var(--os-on-color, #fff) 70%,transparent)}
      .wo-window.selected{outline-color:var(--wo-accent)}
      .wo-window.dim,.wo-window-label.dim{opacity:.25}
      .wo-window.dragging{opacity:.35}
      .wo-window-label{position:absolute;transform:translateX(-50%);display:flex;align-items:center;gap:6px;padding:2px 10px;border-radius:var(--os-radius-pill,999px);background:color-mix(in srgb, var(--os-scrim-color, #000) 55%, transparent);font-size:.82rem;white-space:nowrap;pointer-events:none}
      .wo-window-label img{inline-size:18px;block-size:18px}
      .wo-window-label span{overflow:hidden;text-overflow:ellipsis}
      .wo-ghost{position:fixed;z-index:10;transform:translate(-50%,-50%);display:flex;align-items:center;gap:8px;padding:8px 14px;border-radius:var(--os-radius-lg, 10px);background:rgba(20,26,38,.92);box-shadow:var(--os-shadow-lg, 0 10px 30px rgba(0,0,0,.5));pointer-events:none}
      .wo-ghost img{inline-size:28px;block-size:28px}
      .wo-monitor{align-self:center;max-inline-size:16ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.85rem;opacity:.75}
      .wo-hint{position:absolute;inset:auto 0 12px 0;text-align:center;font-size:.85rem;opacity:.75;pointer-events:none}
      @media(prefers-reduced-motion:reduce){.os-workspace-overview,.wo-thumb,.wo-new,.wo-nav,.wo-window,.wo-card.neighbour{transition:none}}
    `;
    document.head.append(style);
  }
}
