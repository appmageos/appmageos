// Spark points at something on screen (apps chapter, 2026-12-10): which way, and the arm pose that does it.
//
// Sides are the viewer's (screen) left and right. Spark faces the camera (+Z; its right arm is on -X, the screen's
// left), and its arms rest pointing down, so pointing to the screen's left raises the right arm outward (negative z
// rotation) and turns the head toward -X (negative y); the screen's right is the mirror image with the left arm.
// Pure: the layer picks the side and the procedural animator applies the pose each frame.

export const POINT_GESTURES = Object.freeze(["point_left", "point_right"]);
export const POINT_DURATION = 2.6;

/**
 * The point gesture to play: `side` ("left"/"right", the screen's) wins; else a target `x` (share of the desktop) is
 * compared with Spark's own centre `centreX` (share); with neither, Spark points toward the middle of the screen.
 */
export function pointGesture({ side, x } = {}, centreX = 0.5) {
  if (side === "left" || side === "right") return `point_${side}`;
  if (Number.isFinite(x)) return x < centreX ? "point_left" : "point_right";
  return centreX > 0.5 ? "point_left" : "point_right";
}

const smooth = v => { const c = Math.min(1, Math.max(0, v)); return c * c * (3 - 2 * c); };

/**
 * Bone rotations ([x, y, z] radians, normalized bones) for pointing toward `side` at time `t` of a `duration` s
 * gesture: the arm rises in 0.35 s, holds out to the side a little above the shoulder with two small emphasis taps,
 * and lowers over the last 0.45 s; the head and body turn toward the target, the other arm stays at rest.
 */
export function pointPose(side, t, duration = POINT_DURATION) {
  const s = side === "left" ? -1 : 1; // -1: Spark's right arm, toward -X (the screen's left)
  const w = smooth(t / 0.35) * (1 - smooth((t - (duration - 0.45)) / 0.45));
  const tap = Math.max(0, Math.sin(Math.min(1, Math.max(0, (t - 0.5) / 1.2)) * Math.PI * 4)) * 0.06; // two light jabs
  const arm = side === "left" ? "right" : "left";
  const rest = side === "left" ? "left" : "right";
  return {
    weight: w,
    bones: {
      [`${arm}UpperArm`]: [-0.3 * w, 0, s * (1.62 + tap) * w],
      [`${arm}LowerArm`]: [-0.08 * w, 0, s * 0.06 * w],
      [`${arm}Hand`]: [0, 0, s * 0.1 * w],
      [`${rest}UpperArm`]: [0, 0, -s * 0.12 * w],
      [`${rest}LowerArm`]: [0, 0, 0],
      head: [0.04 * w, s * 0.38 * w, 0],
      spine: [0, s * 0.14 * w, 0],
    },
  };
}
