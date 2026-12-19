// shell/avatar/routines/AvatarNavigationContext.js
//
// The avatar's "eyes" onto the desktop: what's running and where, so a
// routine can pick a destination that doesn't walk the avatar through a
// window or off-screen (spec ai-agent-architecture.md §7 -- "give the
// routine knowledge of what's running and positioned where"). Read-only,
// no side effects, safe to poll on a slow interval.
//
// Deliberately a thin wrapper over the RPC that already exists for this
// (DesktopWindowRpc.listWindows(), the same one the dock/taskbar use) --
// not a new server-side capability, just a client-side read of it.
const PANEL_RESERVED_TOP_PX = 56; // clear of top panel bar + margin
const DOCK_RESERVED_BOTTOM_PX = 64; // clear of bottom dock bar + margin
const EDGE_MARGIN_PX = 16;
const WINDOW_MARGIN_PX = 24; // safe distance buffer from active window frames

export class AvatarNavigationContext {
  /**
   * @param {{ rpc: Function, log?: object }} deps
   */
  constructor({ rpc, log }) {
    this.rpc = rpc;
    this.log = log || null;
  }

  /**
   * Visible (non-minimized) window rects, expanded by safe margin.
   */
  async getObstacles() {
    try {
      const windows = await this.rpc("DesktopWindowRpc.listWindows");
      if (!Array.isArray(windows)) return { rects: [], hasUnknownGeometry: false };
      const visible = windows.filter((w) => !w.minimized);
      const hasUnknownGeometry = visible.some((w) => !(w.width > 0 && w.height > 0));
      const rects = visible
        .filter((w) => w.width > 0 && w.height > 0)
        .map((w) => ({
          left: w.x - WINDOW_MARGIN_PX,
          top: w.y - WINDOW_MARGIN_PX,
          right: w.x + w.width + WINDOW_MARGIN_PX,
          bottom: w.y + w.height + WINDOW_MARGIN_PX,
          title: w.title || w.appId || "Window",
        }));
      return { rects, hasUnknownGeometry };
    } catch (err) {
      this.log?.debug?.("Failed to read window layout for avatar navigation", { operation: "getObstacles", error: err?.message });
      return { rects: [], hasUnknownGeometry: true };
    }
  }

  getViewport() {
    return {
      width: (typeof window !== "undefined" && window.innerWidth) || 1920,
      height: (typeof window !== "undefined" && window.innerHeight) || 1080,
    };
  }

  /**
   * Samples candidate points within walkable area, avoiding all visible window rects.
   */
  async pickWanderPoint(footprint, obstaclesResult = null) {
    const viewport = this.getViewport();
    const { rects, hasUnknownGeometry } = obstaclesResult || (await this.getObstacles());
    const maxX = Math.max(EDGE_MARGIN_PX, viewport.width - footprint.width - EDGE_MARGIN_PX);
    const minY = PANEL_RESERVED_TOP_PX;
    const maxY = Math.max(minY, viewport.height - footprint.height - DOCK_RESERVED_BOTTOM_PX);

    // 1. Try free space random sampling with clearance scoring
    let bestCandidate = null;
    let maxClearance = -1;

    for (let attempt = 0; attempt < 32; attempt += 1) {
      const x = EDGE_MARGIN_PX + Math.random() * Math.max(0, maxX - EDGE_MARGIN_PX);
      const y = minY + Math.random() * Math.max(0, maxY - minY);
      const candidate = { left: x, top: y, right: x + footprint.width, bottom: y + footprint.height };

      const blocked = rects.some((o) => this._rectsOverlap(candidate, o));
      if (!blocked) {
        // Calculate distance to closest obstacle
        let minObstacleDist = 9999;
        for (const o of rects) {
          const dx = Math.max(0, Math.max(o.left - candidate.right, candidate.left - o.right));
          const dy = Math.max(0, Math.max(o.top - candidate.bottom, candidate.top - o.bottom));
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < minObstacleDist) minObstacleDist = dist;
        }
        if (minObstacleDist > maxClearance) {
          maxClearance = minObstacleDist;
          bestCandidate = { x, y };
        }
      }
    }

    if (bestCandidate) return bestCandidate;

    // 2. Fallback to smart unoccluded corner/gutter parking
    return this.getSmartParkingSpot(footprint, rects);
  }

  /**
   * Smart corner/edge spot that tests candidate corners and picks the least obstructed.
   */
  getSmartParkingSpot(footprint, obstacles = []) {
    const viewport = this.getViewport();
    const corners = [
      // Bottom Right (primary standard default)
      { x: Math.max(EDGE_MARGIN_PX, viewport.width - footprint.width - 24), y: Math.max(PANEL_RESERVED_TOP_PX, viewport.height - footprint.height - DOCK_RESERVED_BOTTOM_PX) },
      // Bottom Left
      { x: EDGE_MARGIN_PX + 24, y: Math.max(PANEL_RESERVED_TOP_PX, viewport.height - footprint.height - DOCK_RESERVED_BOTTOM_PX) },
      // Top Right (below top panel)
      { x: Math.max(EDGE_MARGIN_PX, viewport.width - footprint.width - 24), y: PANEL_RESERVED_TOP_PX + 16 },
      // Top Left
      { x: EDGE_MARGIN_PX + 24, y: PANEL_RESERVED_TOP_PX + 16 }
    ];

    for (const corner of corners) {
      const box = { left: corner.x, top: corner.y, right: corner.x + footprint.width, bottom: corner.y + footprint.height };
      if (!obstacles.some((o) => this._rectsOverlap(box, o))) {
        return corner;
      }
    }

    return corners[0];
  }

  getParkingSpot(footprint) {
    return this.getSmartParkingSpot(footprint);
  }

  _rectsOverlap(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
}
