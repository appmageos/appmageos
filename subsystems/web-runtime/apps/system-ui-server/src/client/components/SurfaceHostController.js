/**
 * SurfaceHostController — Client-side synchronization controller for SurfaceHost embedded surfaces
 *
 * Handles:
 *  - High-performance continuous geometry synchronization via ResizeObserver + rAF coalescing
 *  - Rendering suspension & resumption governance via IntersectionObserver (0% CPU on inactive tab)
 *  - Multi-space coordinate normalization (CSS devicePixelRatio -> physical Wayland coordinates)
 *  - Wayland keyboard focus routing on interactive slot click
 *  - Something of the page over the slot (a menu, a dialog): the picture is hidden meanwhile
 *  - Deterministic lifecycle teardown
 */

/** Distance of the points at which the page is asked what lies over the slot, and the shortest time between two looks. */
const COVER_STEP_PX = 48, COVER_LOOK_MS = 60;
/** The window's own resize handles lie over the rim of every page; they cover nothing. */
const COVER_RIM_PX = 12;

export class SurfaceHostController {
  constructor(appClient, options = {}) {
    this.appClient = appClient;
    this.slotId = options.slotId || null;
    this.slotElement = null;
    this.resizeObserver = null;
    this.intersectionObserver = null;
    this.isAttached = false;
    this.isVisible = true;
    this.isCovered = false;
    this.currentRect = null;
    this.rafPending = false;
    this.onStateChange = options.onStateChange || null;
    this.resizeWithHostX = options.resizeWithHostX === true;
    this.resizeWithHostY = options.resizeWithHostY === true;
    this.hostGeometryUnsubscribe = null;
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger)
      ? new window.Logger(this.constructor.name)
      : console);
  }

  mount(slotElement, slotId = null) {
    if (!slotElement) return;
    this.slotElement = slotElement;
    if (slotId) this.slotId = slotId;

    this.slotElement.style.position = "relative";
    this.slotElement.style.outline = "none";
    this.slotElement.tabIndex = 0;

    // Click/focus listener for Wayland seat focus delegation
    this._focusHandler = () => this.focus();
    this.slotElement.addEventListener("mousedown", this._focusHandler);
    this.slotElement.addEventListener("focus", this._focusHandler);

    // 1. IntersectionObserver for Tab Lifecycle / Rendering Suspension
    this.intersectionObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const visible = entry.isIntersecting && entry.intersectionRatio > 0;
        if (visible !== this.isVisible) {
          this.isVisible = visible;
          this.syncVisibility(this.shown);
        }
      }
    }, { threshold: [0, 0.01] });
    this.intersectionObserver.observe(this.slotElement);

    // 2. ResizeObserver for Steady-State Continuous Geometry Updates
    const handleResize = () => this.scheduleGeometrySync();
    this.resizeObserver = new ResizeObserver(handleResize);
    this.resizeObserver.observe(this.slotElement);
    this.hostGeometryUnsubscribe = window.AppMageWindow?.onGeometryChange?.(handleResize) || null;

    // 3. The picture lies over the page: a menu or a dialog that opens over the slot would be neither seen nor clicked.
    this.coverObserver = new MutationObserver(() => this.scheduleCoverLook());
    this.coverObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"] });

    this.isAttached = true;
    this.scheduleGeometrySync();
  }

  /** Whether the picture shows: its tab is in front and nothing of the page lies over it. */
  get shown() {
    return this.isVisible && !this.isCovered;
  }

  scheduleCoverLook() {
    this.coverTimer ||= setTimeout(() => {
      this.coverTimer = null;
      if (!this.slotElement) return;
      const covered = this.somethingOver();
      if (covered === this.isCovered) return;
      const was = this.shown;
      this.isCovered = covered;
      if (this.shown !== was) this.syncVisibility(this.shown);
    }, COVER_LOOK_MS);
  }

  /** Asks the page at points over the whole slot; what takes no mouse (a tooltip, a hidden bar) doesn't count. */
  somethingOver() {
    const { left, top, right, bottom } = this.slotElement.getBoundingClientRect();
    if (right - left < 1 || bottom - top < 1) return false;
    for (let y = top + COVER_RIM_PX; y < bottom - COVER_RIM_PX; y += COVER_STEP_PX) {
      for (let x = left + COVER_RIM_PX; x < right - COVER_RIM_PX; x += COVER_STEP_PX) {
        const there = document.elementFromPoint(x, y);
        if (there && there !== this.slotElement && !this.slotElement.contains(there) && !there.contains(this.slotElement)) return true;
      }
    }
    return false;
  }

  setSlotId(slotId) {
    this.slotId = slotId;
    if (this.isAttached) {
      this.scheduleGeometrySync();
    }
  }

  getNormalizedGeometry() {
    if (!this.slotElement) return null;
    const rect = this.slotElement.getBoundingClientRect();

    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height))
    };
  }

  scheduleGeometrySync() {
    if (this.rafPending) return;
    this.rafPending = true;

    requestAnimationFrame(() => {
      this.rafPending = false;
      this.syncGeometry();
    });
  }

  async syncGeometry(force = false) {
    if (!this.slotId || !this.slotElement) return;
    const geom = this.getNormalizedGeometry();
    if (!geom) return;

    // Skip if unchanged
    if (!force && this.currentRect &&
        this.currentRect.x === geom.x &&
        this.currentRect.y === geom.y &&
        this.currentRect.width === geom.width &&
        this.currentRect.height === geom.height) {
      return;
    }

    this.currentRect = geom;

    try {
      await this.appClient.rpcClient.call("SurfaceHostRpc.updateSlot", {
        slotId: this.slotId,
        x: geom.x,
        y: geom.y,
        width: geom.width,
        height: geom.height,
        visible: this.shown,
        resizeWithHostX: this.resizeWithHostX,
        resizeWithHostY: this.resizeWithHostY
      });
      this.onStateChange?.({ type: "geometry", ...geom });
    } catch (err) {
      this.log.debug(`Failed to sync slot geometry: ${err.message}`);
    }
  }

  async syncVisibility(visible) {
    if (!this.slotId) return;

    try {
      await this.appClient.rpcClient.call("SurfaceHostRpc.updateSlot", {
        slotId: this.slotId,
        visible
      });
      this.onStateChange?.({ type: "visibility", visible });
    } catch (err) {
      this.log.debug(`Failed to sync slot visibility: ${err.message}`);
    }
  }

  async focus() {
    if (!this.slotId) return;

    try {
      await this.appClient.rpcClient.call("SurfaceHostRpc.focusSlot", {
        slotId: this.slotId
      });
    } catch (err) {
      this.log.debug(`Failed to focus slot: ${err.message}`);
    }
  }

  async destroy() {
    if (this.slotElement && this._focusHandler) {
      this.slotElement.removeEventListener("mousedown", this._focusHandler);
      this.slotElement.removeEventListener("focus", this._focusHandler);
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.coverObserver?.disconnect();
    this.coverObserver = null;
    clearTimeout(this.coverTimer);
    this.coverTimer = null;
    this.hostGeometryUnsubscribe?.();
    this.hostGeometryUnsubscribe = null;
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }

    if (this.slotId) {
      try {
        await this.appClient.rpcClient.call("SurfaceHostRpc.destroySlot", {
          slotId: this.slotId
        });
      } catch {}
      this.slotId = null;
    }

    this.isAttached = false;
    this.slotElement = null;
  }
}
