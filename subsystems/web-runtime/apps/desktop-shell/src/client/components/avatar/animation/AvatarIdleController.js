// shell/avatar/animation/AvatarIdleController.js
//
// Procedural idle motion for the avatar (spec §25-34). No VRMA animation
// pack is bundled yet (that's Phase 3's `@pixiv/three-vrm-animation` work),
// so this controller drives the VRM humanoid's normalized bones directly
// every frame: it (1) relaxes the default T-pose arms down to the sides
// once when a VRM is attached, then (2) layers a small continuous
// breathing/sway motion on top so the avatar never looks frozen (spec §34
// "gentle breathing, tiny posture movement, occasional weight shift").
//
// Deliberately NOT a THREE.AnimationMixer-based system (that's the real
// Phase 3 `AvatarAnimationController` + VRMA clips) — this is the pragmatic
// bridge described in the task brief: direct bone rotation lerping driven
// from the existing AvatarFrameScheduler tick, nothing more.

const RELAX_DURATION_SECONDS = 0.6; // T-pose -> relaxed blend time

// Target local rotations (radians) for a relaxed standing pose, expressed
// as offsets from the VRM's raw bind pose (T-pose: arms out horizontally).
// Rotating the upper arms down around Z brings them to the sides; a small
// forward bend on the lower arm/elbow avoids a stiff ruler-straight look.
const RELAXED_POSE = Object.freeze({
  leftUpperArm: { x: 0, y: 0, z: 1.15 },
  rightUpperArm: { x: 0, y: 0, z: -1.15 },
  leftLowerArm: { x: 0, y: 0.05, z: 0.12 },
  rightLowerArm: { x: 0, y: -0.05, z: -0.12 },
});

export class AvatarIdleController {
  constructor({ log } = {}) {
    this.log = log || null;
    this._vrm = null;
    this._elapsed = 0;
    this._relaxT = 0; // 0 = T-pose, 1 = fully relaxed
    this._reducedMotion = false;
  }

  /** Call whenever the active VRM changes (including to null on disable/dispose). */
  setVrm(vrm) {
    this._vrm = vrm || null;
    this._elapsed = 0;
    this._relaxT = 0;
  }

  setReducedMotion(reduced) {
    this._reducedMotion = !!reduced;
  }

  /**
   * Called once per scheduled render frame (spec §103, same loop as
   * VrmAvatarRenderer.render). `isMoving` (driven by AvatarRoutineController
   * via AgentAvatarState) swaps the slow breathing sway for a faster
   * footstep-like bob/lean -- there is no real walk-cycle animation clip
   * (Phase 3 was always procedural bone rotation, not VRMA clips), so this
   * is the cheap, honest way to make a cross-desktop walk read as
   * intentional motion rather than the avatar sliding like a cardboard cutout.
   */
  update(deltaSeconds, isMoving = false) {
    const vrm = this._vrm;
    const humanoid = vrm?.humanoid;
    if (!humanoid) return;

    this._elapsed += deltaSeconds;

    // Blend arms from T-pose into the relaxed rest pose once, then hold.
    if (this._relaxT < 1) {
      this._relaxT = Math.min(1, this._relaxT + deltaSeconds / RELAX_DURATION_SECONDS);
    }
    const ease = this._easeInOut(this._relaxT);

    // Reduced motion: hold the relaxed pose still, skip breathing/sway/walk-bob.
    const swayScale = this._reducedMotion ? 0 : 1;
    const t = this._elapsed;
    const walking = swayScale && isMoving;
    const breathe = walking ? 0 : swayScale * Math.sin(t * (2 * Math.PI) / 4.2) * 0.02; // ~4.2s breathing cycle
    // Walking: a quicker up/down bob (~1.6 steps/sec) plus a small forward
    // lean, replacing the idle breathing/weight-shift entirely for the
    // duration of the walk.
    const walkBob = walking ? Math.abs(Math.sin(t * (2 * Math.PI) / 0.62)) * 0.05 : 0;
    const walkLean = walking ? 0.06 : 0;
    const weightShift = walking ? walkBob : swayScale * Math.sin(t * (2 * Math.PI) / 9.5) * 0.035; // slow, occasional-feeling sway when idle
    const headSway = walking ? 0 : swayScale * Math.sin(t * (2 * Math.PI) / 6.3) * 0.03;

    this._applyBone(humanoid, "leftUpperArm", RELAXED_POSE.leftUpperArm, ease);
    this._applyBone(humanoid, "rightUpperArm", RELAXED_POSE.rightUpperArm, ease);
    this._applyBone(humanoid, "leftLowerArm", RELAXED_POSE.leftLowerArm, ease);
    this._applyBone(humanoid, "rightLowerArm", RELAXED_POSE.rightLowerArm, ease);

    const chest = humanoid.getNormalizedBoneNode("chest") || humanoid.getNormalizedBoneNode("upperChest");
    if (chest) {
      chest.rotation.x = breathe + walkLean;
    }
    const spine = humanoid.getNormalizedBoneNode("spine");
    if (spine) {
      spine.rotation.z = weightShift * 0.5;
    }
    const hips = humanoid.getNormalizedBoneNode("hips");
    if (hips) {
      hips.rotation.z = weightShift;
      hips.position.y = walking ? walkBob * 0.4 : 0;
    }
    const head = humanoid.getNormalizedBoneNode("head");
    if (head) {
      head.rotation.y = headSway * 0.4;
      head.rotation.z = headSway * 0.15;
    }
  }

  _applyBone(humanoid, boneName, target, ease) {
    const node = humanoid.getNormalizedBoneNode(boneName);
    if (!node) return;
    node.rotation.x = target.x * ease;
    node.rotation.y = target.y * ease;
    node.rotation.z = target.z * ease;
  }

  _easeInOut(t) {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }
}
