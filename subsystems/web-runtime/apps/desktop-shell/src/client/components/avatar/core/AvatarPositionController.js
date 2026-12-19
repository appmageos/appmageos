// shell/avatar/core/AvatarPositionController.js
//
// Validates and clamps avatar desktop position (spec §13, §50-51, §92, §137).
// Phase 1/2 scope: clamping only. Full drag interaction, safe-area exclusion
// (menu/dialog bounds) and monitor-identity persistence land in Phase 5 —
// this controller is written so that work only adds behavior, it does not
// need to change this class's contract.

const DEFAULT_PADDING = 8;
const DEFAULT_FOOTPRINT = { width: 120, height: 200 };

export class AvatarPositionController {
  /**
   * @param {{log?: import("../../../../core/Logger.js").Logger}} [opts]
   */
  constructor({ log } = {}) {
    this.log = log || null;
    this._footprint = { ...DEFAULT_FOOTPRINT };
  }

  get footprint() {
    return { ...this._footprint };
  }

  setFootprint(width, height) {
    if (Number.isFinite(width) && width > 0) this._footprint.width = width;
    if (Number.isFinite(height) && height > 0) this._footprint.height = height;
  }

  /**
   * Clamp a requested {x,y} (top-left of the avatar's bounding footprint)
   * into the current viewport, leaving a safe padding margin. Never lets a
   * position command strand the avatar fully off-screen (§137).
   */
  clamp(position, viewport = null) {
    const vp = viewport || {
      width: (typeof window !== "undefined" && window.innerWidth) || 1920,
      height: (typeof window !== "undefined" && window.innerHeight) || 1080,
    };
    const x = Number.isFinite(position?.x) ? position.x : 0;
    const y = Number.isFinite(position?.y) ? position.y : 0;
    const maxX = Math.max(DEFAULT_PADDING, vp.width - this._footprint.width - DEFAULT_PADDING);
    const maxY = Math.max(DEFAULT_PADDING, vp.height - this._footprint.height - DEFAULT_PADDING);
    const clampedX = Math.min(Math.max(x, DEFAULT_PADDING), maxX);
    const clampedY = Math.min(Math.max(y, DEFAULT_PADDING), maxY);
    if (clampedX !== x || clampedY !== y) {
      this.log?.debug?.("Clamped avatar position", { requested: { x, y }, clamped: { x: clampedX, y: clampedY } });
    }
    return { x: clampedX, y: clampedY, anchor: position?.anchor || "bottom-center" };
  }

  /** Default first-enable position: bottom-right work area (§93). */
  defaultPosition(viewport = null) {
    const vp = viewport || {
      width: (typeof window !== "undefined" && window.innerWidth) || 1920,
      height: (typeof window !== "undefined" && window.innerHeight) || 1080,
    };
    return this.clamp(
      { x: vp.width - this._footprint.width - 32, y: vp.height - this._footprint.height - 32 },
      vp
    );
  }
}
