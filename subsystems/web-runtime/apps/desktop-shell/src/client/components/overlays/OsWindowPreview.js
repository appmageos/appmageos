import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { cleanWindowTitle } from "./WorkspaceOverviewLayout.js";
import { mirrorRect, cssPerLogicalOf } from "./PreviewMirrorRect.js";

const MAX_TILES = 6;
const CLOSE_DELAY_MS = 280;

/**
 * Live window previews for a dock icon, in the shared system overlay so they show for any dock or panel
 * layout. Each tile's picture is a compositor mirror of that window: Wayfire draws it straight into the frame over
 * the tile, live, at no capture cost. The HTML draws the card, titles, close buttons and hover states.
 *
 * Opened by the dock through `DesktopWindowRpc.openTransientSurface` with component `window_preview`:
 *   anchor: the dock icon in output coordinates; props: { appId, appName, icon, edge, windows: [{ id,
 *   nativeIncarnation, title, active, minimized }], anchorHover }.
 * The dock patches `anchorHover` as the pointer enters and leaves its icon; the card closes once the pointer is on
 * neither. Click a tile to focus that window, its × to close it.
 *
 * The card is a passive surface: it never grabs the keyboard or the whole screen. Only its own rectangle takes
 * pointer input (`setRegion`), so the dock underneath keeps receiving hover and the card can follow it.
 */
export class OsWindowPreview extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.request = null;
    this.windows = [];
    this.cardHover = false;
    this.anchorHover = true;
    this.closeTimer = null;
    this.mirrorToken = 0;
    this.layoutToken = 0;
    this.readViewportGeometry = config.readViewportGeometry || (() => ({ insets: { top: 0, bottom: 0, left: 0, right: 0 } }));
    // This page's CSS pixel size (OsSystemOverlay.computeViewportScale): mirrors are placed in logical pixels.
    this.readViewportScale = config.readViewportScale || (() => null);
    // The output this page is on: the mirrors are drawn on it, not on whichever output is active.
    this.readOverlayOutput = config.readOverlayOutput || (() => null);
    this.requestClose = config.requestClose || (() => window.dispatchEvent(new CustomEvent("desktop-close-overlays")));
    this.setRegion = config.setRegion || (() => {});
  }

  async render() {
    this.applyStyles();
    this.element = this.el("div", "os-window-preview");
    this.element.setAttribute("role", "listbox");
    this.element.setAttribute("aria-label", this.t("Open windows"));
    this.element.addEventListener("pointerenter", () => { this.cardHover = true; this.cancelClose(); });
    this.element.addEventListener("pointerleave", () => { this.cardHover = false; this.scheduleClose(); });
    return this.element;
  }

  /** Output-local logical origin of this overlay's viewport (it starts after the panels' reserved edges). */
  origin() {
    const insets = this.readViewportGeometry()?.insets || {};
    return { x: Number(insets.left) || 0, y: Number(insets.top) || 0 };
  }

  activate(request) {
    if (!this.element || !request) return;
    const sameCard = this.request?.requestId === request.requestId && this.request?.generation === request.generation;
    this.request = request;
    const props = request.props || {};
    this.anchorHover = props.anchorHover !== false;
    if (sameCard && (props.windows || []).length === this.windows.length) {
      // A patch from the dock (pointer on/off its icon): only the close decision changes.
      if (this.anchorHover) this.cancelClose(); else this.scheduleClose();
      return;
    }
    this.windows = OsWindowPreview.inCreationOrder(props.windows || []).slice(0, MAX_TILES);
    this.cardHover = false;
    this.renderCard();
    if (!this.anchorHover) this.scheduleClose();
  }

  deactivate() {
    this.cancelClose();
    this.layoutToken++;
    this.clearMirrors();
    this.setRegion(null);
    this.request = null;
    this.windows = [];
    if (this.element) this.element.innerHTML = "";
  }

  renderCard() {
    const props = this.request.props || {};
    const vertical = props.edge === "left" || props.edge === "right";
    this.element.classList.toggle("vertical", vertical);
    const slot = OsWindowPreview.tileSize(window.innerWidth, window.innerHeight, this.windows.length, vertical);
    this.element.style.setProperty("--wp-title-max", `${slot.width - 54}px`);
    this.element.innerHTML = this.windows.map((win, index) => `
      <div class="wp-tile${win.active ? " active" : ""}${win.minimized ? " minimized" : ""}" role="option" tabindex="-1" data-index="${index}" aria-selected="${Boolean(win.active)}">
        <div class="wp-head">
          <img class="wp-icon" alt="" src="/assets/icons?name=${encodeURIComponent(props.icon || props.appId || "application-x-executable")}" onerror="this.onerror=null;this.src='/assets/icons?name=application-x-executable'">
          <span class="wp-title" data-i18n-skip>${this.escape(this.cleanTitle(win.title) || props.appName || this.t("Window"))}</span>
          <button type="button" class="wp-close" data-close="${index}" aria-label="${this.t("Close window")}"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="wp-slot" style="inline-size:${slot.width}px;block-size:${slot.height}px">
          <i class="bi bi-window wp-placeholder"></i>
        </div>
      </div>`).join("");
    this.element.querySelectorAll(".wp-tile").forEach(tile => tile.addEventListener("click", event => {
      if (event.target.closest(".wp-close")) return;
      this.act(Number(tile.dataset.index), "activate");
    }));
    this.element.querySelectorAll(".wp-close").forEach(button => button.addEventListener("click", event => {
      event.stopPropagation();
      this.act(Number(button.dataset.close), "close");
    }));
    this.place();
    this.element.classList.remove("shown");
    // Like GNOME, each tile takes its window's shape: measure the windows, size the tiles, then fade the card in.
    const layout = ++this.layoutToken;
    this.measureWindows().then(sizes => {
      if (layout !== this.layoutToken || !this.request) return;
      const fitted = OsWindowPreview.slotSizes(sizes, slot, window.innerWidth, window.innerHeight, vertical);
      this.element.querySelectorAll(".wp-slot").forEach((node, i) => {
        node.style.inlineSize = `${fitted.widths[i]}px`;
        node.style.blockSize = `${fitted.height}px`;
        node.closest(".wp-tile").style.setProperty("--wp-title-max", `${Math.max(60, fitted.widths[i] - 54)}px`);
      });
      this.place();
      this.reveal();
    });
  }

  /** Window sizes (logical px) by tile, from the compositor; null where unknown. Gives up after 300 ms. */
  async measureWindows() {
    const targets = this.mirrorTargets();
    const measure = Promise.all(targets.map(target => this.rpc("DesktopWindowRpc.setPreviewMirror", {
      ...target, measureOnly: true
    }).then(result => (result?.success ? result.size : null), () => null)));
    const timeout = new Promise(resolve => setTimeout(() => resolve(this.windows.map(() => null)), 300));
    return Promise.race([measure, timeout]);
  }

  reveal() {
    requestAnimationFrame(() => {
      this.element.classList.add("shown");
      // Mirrors are drawn by the compositor and do not follow CSS transitions: set them once the card has settled.
      setTimeout(() => {
        if (!this.request) return;
        this.registerRegion();
        this.showMirrors();
      }, 140);
    });
  }

  /** Puts the card next to the dock icon, on the side away from the dock's edge, kept inside the viewport. */
  place() {
    // The dock's anchor is in output-local logical pixels; this page lays out in its own CSS pixels.
    const anchor = this.request.resolvedAnchor || {};
    const o = this.origin();
    const k = cssPerLogicalOf(this.readViewportScale?.());
    const a = { x: ((anchor.x || 0) - o.x) * k, y: ((anchor.y || 0) - o.y) * k, w: (anchor.width || 0) * k, h: (anchor.height || 0) * k };
    const edge = this.request.props?.edge || "top";
    const card = this.element.getBoundingClientRect();
    const gap = 10;
    let x;
    let y;
    if (edge === "left" || edge === "right") {
      x = edge === "left" ? a.x + a.w + gap : a.x - card.width - gap;
      y = a.y + a.h / 2 - card.height / 2;
    } else {
      x = a.x + a.w / 2 - card.width / 2;
      y = edge === "bottom" ? a.y - card.height - gap : Math.max(a.y + a.h + gap, gap);
    }
    x = Math.max(8, Math.min(x, window.innerWidth - card.width - 8));
    y = Math.max(8, Math.min(y, window.innerHeight - card.height - 8));
    // A screen coordinate: physical in every language.
    this.element.style.left = `${Math.round(x)}px`;
    this.element.style.insetBlockStart = `${Math.round(y)}px`;
    this.element.dataset.edge = edge;
    this.registerRegion();
  }

  /** The card's rectangle, in this viewport's coordinates, is the only part of the overlay that takes the pointer. */
  registerRegion() {
    const r = this.element.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) this.setRegion({ x: Math.floor(r.left), y: Math.floor(r.top), width: Math.ceil(r.width), height: Math.ceil(r.height) });
  }

  async showMirrors() {
    if (!this.request) return;
    const token = ++this.mirrorToken;
    const o = this.origin();
    const k = cssPerLogicalOf(this.readViewportScale?.());
    const targets = this.mirrorTargets();
    await Promise.all([...this.element.querySelectorAll(".wp-tile")].map(async tile => {
      const index = Number(tile.dataset.index);
      const slot = tile.querySelector(".wp-slot");
      const r = slot.getBoundingClientRect();
      try {
        const result = await this.rpc("DesktopWindowRpc.setPreviewMirror", {
          ...targets[index],
          rect: mirrorRect(r, o, k),
          fps: 20
        });
        if (result?.success && token === this.mirrorToken) slot.classList.add("live");
      } catch (error) {
        this.log.debug("Window preview mirror unavailable", { error: error.message });
      }
    }));
    if (token !== this.mirrorToken || !this.request) this.clearMirrors();
  }

  clearMirrors() {
    this.mirrorToken++;
    this.rpc("DesktopWindowRpc.clearPreviewMirrors", { prefix: "window-preview:" }).catch(() => {});
  }

  async act(index, action) {
    const win = this.windows[index];
    if (!win?.id || !win.nativeIncarnation) return;
    try {
      await this.rpc("DesktopWindowRpc.performAction", { id: String(win.id), expectedIncarnation: String(win.nativeIncarnation), action });
    } catch (error) {
      this.log.warn("Window preview action failed", { action, code: error.code || "CONTROL_FAILED" });
    }
    if (action === "activate" || this.windows.length <= 1) {
      this.close();
      return;
    }
    // Closed one of several: drop its tile and lay the rest out again.
    this.clearMirrors();
    this.windows.splice(index, 1);
    this.renderCard();
  }

  scheduleClose() {
    if (this.closeTimer || this.cardHover) return;
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      if (!this.cardHover && !this.anchorHover) this.close();
    }, CLOSE_DELAY_MS);
  }

  cancelClose() {
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  close() {
    const target = this.request ? { requestId: this.request.requestId, generation: this.request.generation } : null;
    this.deactivate();
    Promise.resolve(this.requestClose(target)).catch(() => {});
  }

  /**
   * Thumbnail size, like GNOME's dock previews: about a fifth of the screen width at 16:9 (≈420×236 on a 1080p
   * screen), shrunk only as far as needed for every tile to fit along the dock's axis.
   */
  static tileSize(viewportWidth, viewportHeight, count, vertical = false) {
    const chrome = 8 + 31;             // tile padding + title row
    const gap = 4;
    const ideal = Math.round(Math.min(440, Math.max(240, viewportWidth * 0.22)));
    const n = Math.max(1, count);
    let width = ideal;
    if (vertical) {
      const fitHeight = (viewportHeight - 32 - gap * (n - 1)) / n - chrome;
      width = Math.min(width, Math.floor(fitHeight * 16 / 9));
    } else {
      width = Math.min(width, Math.floor((viewportWidth - 32 - gap * (n - 1)) / n - 8));
    }
    width = Math.max(140, width);
    return { width, height: Math.round(width * 9 / 16) };
  }

  /**
   * Per-tile slot sizes: one height for the card, each width from its window's aspect ratio (16:9 when unknown,
   * clamped to 0.75..2.2), all scaled down together when they would not fit along the dock's axis. The mirror
   * fills each slot edge to edge.
   */
  static slotSizes(sizes, base, viewportWidth, viewportHeight, vertical = false) {
    const inset = 0;
    let height = base.height;
    const aspects = sizes.map(size => {
      const aspect = size && size.width > 0 && size.height > 0 ? size.width / size.height : 16 / 9;
      return Math.min(2.2, Math.max(0.75, aspect));
    });
    const widthsFor = h => aspects.map(aspect => Math.round((h - inset) * aspect) + inset);
    let widths = widthsFor(height);
    if (!vertical) {
      const chrome = 10 + aspects.length * 8 + Math.max(0, aspects.length - 1) * 4;
      const room = viewportWidth - 32 - chrome;
      const total = widths.reduce((sum, w) => sum + w, 0);
      if (total > room) {
        // Scale the picture area only; the insets stay. One px per tile absorbs rounding.
        const content = aspects.reduce((sum, aspect) => sum + (height - inset) * aspect, 0);
        const k = (room - aspects.length * (inset + 1)) / content;
        height = Math.max(80, inset + Math.floor((height - inset) * k));
        widths = widthsFor(height);
      }
    } else {
      widths = widths.map(w => Math.min(w, viewportWidth - 64));
    }
    return { height, widths };
  }

  /**
   * Windows sorted by the shell's creation sequence (list order when it is missing). The compositor's view ids also
   * grow with creation, so the n-th window here is the n-th view of the app: that is how windows with identical
   * titles get their own picture.
   */
  static inCreationOrder(windows) {
    return windows.map((win, position) => ({ win, position }))
      .sort((a, b) => (a.win.sequence ?? Infinity) - (b.win.sequence ?? Infinity) || a.position - b.position)
      .map(entry => entry.win);
  }

  // A dock icon groups by installed app. Compositor mirrors follow each
  // window's native identity, except for shared shell hosts whose titles
  // identify the logical app. Measurement and rendering must agree.
  mirrorTargets() {
    const groups = new Map();
    const output = this.readOverlayOutput?.() || null;
    return this.windows.map((win, position) => {
      const native = win.nativeAppId;
      const shared = native === "com.appmage.shell.apphost" || native === "com.appmage.shell.desktop";
      const appId = (!shared && native) || win.appId || this.request.props?.appId;
      const key = appId?.toLowerCase();
      if (!groups.has(key)) groups.set(key, { count: 0, titles: new Map() });
      const group = groups.get(key);
      const title = this.cleanTitle(win.title) || undefined;
      const index = group.titles.get(title) || 0;
      group.titles.set(title, index + 1);
      return { id: `window-preview:${position}`, appId, title, index, appIndex: group.count++, ...(output ? { output } : {}) };
    });
  }

  /** In-shell app windows are titled "<title> | <instance> - AppMageOS - <appId>"; show only the title. */
  cleanTitle(title) {
    return cleanWindowTitle(title);
  }

  escape(value) {
    return String(value ?? "").replace(/[&<>"']/gu, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  }

  applyStyles() {
    if (document.getElementById("OsWindowPreview-style")) return;
    const style = document.createElement("style");
    style.id = "OsWindowPreview-style";
    style.textContent = `
      .container-window-preview{inset:0!important;inline-size:auto!important;block-size:auto!important;transform:none!important;opacity:1!important;visibility:visible!important;pointer-events:none;z-index:20500}
      .os-window-preview{position:absolute;display:flex;gap:4px;padding:5px;border-radius:var(--os-radius-md);pointer-events:auto;
        background:color-mix(in srgb,var(--bs-body-bg,#12161f) 86%,transparent);backdrop-filter:blur(20px) saturate(120%);
        border:1px solid color-mix(in srgb,var(--bs-body-color,#fff) 12%,transparent);box-shadow:0 18px 48px color-mix(in srgb, var(--os-shadow-color) 38%, transparent);
        opacity:0;transform:translateY(-4px) scale(.98);transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
      .os-window-preview[data-edge=bottom]{transform:translateY(4px) scale(.98)}
      .os-window-preview.vertical{flex-direction:column}
      .os-window-preview.shown{opacity:1;transform:none}
      .wp-tile{display:flex;flex-direction:column;gap:5px;padding:4px;border-radius:var(--os-radius-sm);cursor:pointer;outline:none;
        transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard),box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
      .wp-tile:hover,.wp-tile:focus-visible{background:color-mix(in srgb,var(--bs-body-color,#fff) 9%,transparent)}
      .wp-tile:active{background:color-mix(in srgb,var(--bs-body-color,#fff) 14%,transparent)}
      .wp-tile.active{box-shadow:inset 0 -2px 0 var(--os-icon-accent,var(--os-accent,var(--bs-primary,#7c5cff)))}
      .wp-tile.minimized .wp-title{opacity:.65}
      .wp-head{display:flex;align-items:center;gap:7px;min-inline-size:0;block-size:26px;padding-inline:3px 0}
      .wp-icon{inline-size:16px;block-size:16px;object-fit:contain;flex:none}
      .wp-title{flex:1;min-inline-size:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:calc(var(--os-text-base) * 0.893);font-weight:600;max-inline-size:var(--wp-title-max,200px)}
      .wp-close{flex:none;display:grid;place-items:center;inline-size:24px;block-size:24px;padding:0;border-radius:50%;cursor:pointer;
        border:1px solid color-mix(in srgb,var(--bs-body-color,#fff) 22%,transparent);
        background:color-mix(in srgb,var(--bs-body-color,#fff) 14%,transparent);color:var(--bs-body-color,#fff);
        font-size:var(--os-text-2xs);line-height:1;-webkit-text-stroke:.6px currentColor;
        transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard),border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
      .wp-tile:hover .wp-close{background:color-mix(in srgb,var(--bs-body-color,#fff) 22%,transparent)}
      .wp-close:hover{background:#d93a2b;border-color:#d93a2b;color:var(--os-on-color);transform:scale(1.08)}
      .wp-close:active{background:#b02a1d;border-color:#b02a1d;transform:scale(.96)}
      .wp-close:focus-visible{outline:2px solid var(--os-accent,var(--bs-primary,#7c5cff));outline-offset:2px}
      .wp-slot{position:relative;display:grid;place-items:center;border-radius:var(--os-radius-xs);overflow:hidden;
        background:color-mix(in srgb,var(--os-scrim-color) 24%,transparent)}
      .wp-slot.live{background:transparent}
      .wp-placeholder{font-size:calc(var(--os-text-base) * 2);opacity:.35}
      .wp-slot.live .wp-placeholder{visibility:hidden}
      @media(prefers-reduced-motion:reduce){.os-window-preview,.wp-tile,.wp-close{transition:none}}
    `;
    document.head.append(style);
  }
}
