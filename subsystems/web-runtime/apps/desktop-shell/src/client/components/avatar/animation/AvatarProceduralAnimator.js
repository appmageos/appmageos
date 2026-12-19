// src/animation/ProceduralAnimator.js
import * as THREE from "three";
import { pointPose, POINT_DURATION } from "./avatarPoint.js";

export const ANIMATION_CATEGORIES = {
  portal: [
    { id: "portal_in_vortex", name: "🌀 Vortex Spawn (Classic)", duration: 2.0, isOneShot: true },
    { id: "portal_out_vortex", name: "✨ Vortex Warp (Classic)", duration: 1.8, isOneShot: true },
    { id: "portal_in_matrix", name: "⚡ Quantum Matrix Teleport (In)", duration: 1.8, isOneShot: true },
    { id: "portal_out_matrix", name: "💫 Quantum Matrix Dissolve (Out)", duration: 1.8, isOneShot: true },
    { id: "portal_in_rocket", name: "🚀 Hyperspace Rocket Drop (In)", duration: 1.8, isOneShot: true },
    { id: "portal_out_rocket", name: "🔥 Hyperspace Rocket Launch (Out)", duration: 1.8, isOneShot: true },
  ],
  idles: [
    { id: "hover_idle", name: "🛸 Cosmic Levitation (Signature)", duration: 3.6 },
    { id: "idle_sitting", name: "🪑 Desktop Docking Rest (Sitting)", duration: 3.8 },
    { id: "idle_commander", name: "🦾 Confident Commander (Hips)", duration: 3.8 },
    { id: "idle_playful", name: "✨ Playful Float (Bubbly)", duration: 3.2 },
    { id: "idle_powersave", name: "😴 Sleepy Standby (Power-Save)", duration: 4.5 },
    { id: "idle_perch", name: "🪺 Perch Companion (Folded)", duration: 3.5 },
  ],
  flight: [
    { id: "hover_cruise", name: "🚀 Forward Hover Glide (Sonic Wave)", duration: 2.4 },
    { id: "speed_dash", name: "⚡ Supersonic Jet Surge", duration: 1.6 },
    { id: "hover_drift", name: "🔄 Kinetic Lateral Strafe", duration: 2.6 },
    { id: "spin_dash", name: "💫 360° Aerial Pirouette Roll", duration: 2.2, isOneShot: true },
  ],
  cultural: [
    { id: "gesture_vanakkam", name: "🙏 Namaste / Vanakkam (Indian)", duration: 2.8 },
    { id: "gesture_welcome", name: "🤗 Warm Welcome / Open Arms", duration: 2.8 },
    { id: "gesture_bow", name: "🙇 Traditional Respectful Bow (Asian)", duration: 2.6 },
  ],
  dances: [
    { id: "dance_disco", name: "🕺 70s Disco Funk Groove", duration: 3.2 },
    { id: "dance_breakdance", name: "🌪️ Breakdance Air Flare Spin", duration: 2.4 },
    { id: "dance_kpop", name: "💃 K-Pop Idol Body Wave", duration: 3.0 },
  ],
  gestures: [
    { id: "wave", name: "👋 Friendly Double-Wave", duration: 2.2 },
    { id: "thumbs_up", name: "👍 Heroic Thumbs Up", duration: 2.0 },
    { id: "think", name: "🤔 Sherlock Ponder / Think", duration: 3.0 },
    { id: "cheer", name: "🎉 Victory Rocket Jump", duration: 2.2 },
    { id: "clap", name: "👏 Standing Ovation (Clap)", duration: 2.4 },
    { id: "salute", name: "🫡 Vanguard Military Salute", duration: 2.0 },
    { id: "shrug", name: "🤷 Comical Shrug", duration: 2.2 },
    { id: "heart_hands", name: "🫶 Holographic Heart Hands", duration: 2.5 },
    { id: "radar_sweep", name: "📡 Sensor Radar Sweep", duration: 3.2 },
    { id: "pout", name: "😡 Fiery Thruster Stomp", duration: 2.4 },
    { id: "nod", name: "✅ Affirmative Nod (Yes)", duration: 1.4 },
    { id: "shake_head", name: "❌ Head Shake (No)", duration: 1.4 },
    { id: "point_left", name: "👈 Point (screen left)", duration: POINT_DURATION },
    { id: "point_right", name: "👉 Point (screen right)", duration: POINT_DURATION },
  ],
  system: [
    { id: "listen", name: "👂 Attentive Listening", duration: 3.0 },
    { id: "speaking", name: "🗣️ Conversational Gestures", duration: 3.5 },
    { id: "alert_hop", name: "🚨 Notification Alert Hop", duration: 1.8 },
  ]
};

export class AvatarProceduralAnimator {
  constructor({ log } = {}) {
    this.log = log || null;
    this.vrm = null;
    this.currentAnim = "hover_idle";
    this.elapsed = 0;
    this.speed = 1.0;
    this.isOneShot = false;
    this.onComplete = null;
    this.mascotScale = 1.0;
    this.initialHipsPosition = null;
    this.expressionManager = null;
  }

  setExpressionManager(em) {
    this.expressionManager = em;
  }

  setMascotScale(scale = 1.0) {
    this.mascotScale = scale;
    if (this.vrm?.scene && !this.currentAnim?.startsWith("portal_out")) {
      this.vrm.scene.scale.set(this.mascotScale, this.mascotScale, this.mascotScale);
    }
  }

  setVrm(vrm) {
    this.vrm = vrm;
    if (vrm?.humanoid) {
      const hips = vrm.humanoid.getNormalizedBoneNode("hips");
      this.initialHipsPosition = hips ? hips.position.clone() : new THREE.Vector3(0, 0.85, 0);
    }
    if (vrm?.scene) {
      vrm.scene.scale.set(this.mascotScale, this.mascotScale, this.mascotScale);
      vrm.scene.position.set(0, 0, 0);
      vrm.scene.rotation.set(0, 0, 0);
    }
    this.resetBones();
  }

  resetBones() {
    if (!this.vrm?.humanoid) return;
    const bones = [
      "spine", "chest", "upperChest", "neck", "head",
      "leftShoulder", "rightShoulder", "leftUpperArm", "rightUpperArm",
      "leftLowerArm", "rightLowerArm", "leftHand", "rightHand",
      "leftUpperLeg", "rightUpperLeg", "leftLowerLeg", "rightLowerLeg",
      "leftFoot", "rightFoot"
    ];
    for (const name of bones) {
      const node = this.vrm.humanoid.getNormalizedBoneNode(name);
      if (node) {
        node.rotation?.set?.(0, 0, 0);
        node.scale?.set?.(1, 1, 1);
      }
    }
    const hips = this.vrm.humanoid.getNormalizedBoneNode("hips");
    if (hips) {
      hips.rotation?.set?.(0, 0, 0);
      if (this.initialHipsPosition && hips.position?.copy) {
        hips.position.copy(this.initialHipsPosition);
      }
    }
  }

  _setHipsPosition(hips, offsetX = 0, offsetY = 0, offsetZ = 0) {
    if (!hips?.position?.set) return;
    const base = this.initialHipsPosition || new THREE.Vector3(0, 0.85, 0);
    hips.position.set(base.x + offsetX, base.y + offsetY, base.z + offsetZ);
  }

  _resolveAlias(animId) {
    const map = {
      appear: "portal_in_vortex",
      portal_in: "portal_in_vortex",
      disappear: "portal_out_vortex",
      portal_out: "portal_out_vortex",
      idle_natural: "hover_idle",
      idle: "hover_idle",
      idle_confident: "idle_commander",
      idle_cute: "idle_playful",
      idle_sleepy: "idle_powersave",
      walk: "hover_cruise",
      run: "speed_dash",
      jump: "cheer",
      dance: "dance_disco",
      idol_dance: "dance_kpop",
      bow: "gesture_bow",
      vanakkam: "gesture_vanakkam",
      namaste: "gesture_vanakkam",
      welcome: "gesture_welcome",
    };
    return map[animId] || animId;
  }

  play(animId, { oneShot = false, duration = 3.6, onComplete = null } = {}) {
    animId = this._resolveAlias(animId);
    if (animId === "portal_in") animId = "portal_in_vortex";
    if (animId === "portal_out") animId = "portal_out_vortex";

    this.currentAnim = animId;
    this.isOneShot = oneShot;
    this.onComplete = onComplete;
    this.elapsed = 0;

    // Auto-apply contextual expressions for poses & gestures
    if (this.expressionManager) {
      if (animId === "idle_powersave") {
        this.expressionManager.setExpression("Sleepy", 1.0);
      } else if (animId === "pout") {
        this.expressionManager.setExpression("Angry", 1.0);
      } else if (animId === "cheer" || animId === "idle_playful" || animId.startsWith("dance_")) {
        this.expressionManager.setExpression("Excited", 1.0);
      } else if (animId === "think") {
        this.expressionManager.setExpression("Thinking", 1.0);
      } else if (animId === "gesture_vanakkam" || animId === "gesture_bow") {
        this.expressionManager.setExpression("Joy", 1.0);
      } else if (animId === "thumbs_up" || animId === "clap") {
        this.expressionManager.setExpression("Joy", 1.0);
      } else if (animId === "heart_hands") {
        this.expressionManager.setExpression("HeartEyes", 1.0);
      } else if (animId === "nod" || animId === "point_left" || animId === "point_right") {
        this.expressionManager.setExpression("Happy", 1.0);
      } else if (animId === "shake_head") {
        this.expressionManager.setExpression("Surprised", 1.0);
      } else if (animId === "hover_idle" || animId === "idle_sitting" || animId === "idle_commander" || animId === "hover_cruise" || animId === "speed_dash") {
        this.expressionManager.setExpression("Neutral", 1.0);
      }
    }

    if (this.vrm?.scene && !animId.startsWith("portal_out")) {
      this.vrm.scene.scale.set(this.mascotScale, this.mascotScale, this.mascotScale);
    }
  }

  update(deltaSeconds, isMoving = false) {
    if (!this.vrm?.humanoid) return;
    if (isMoving && !this.isOneShot) {
      this._applyHoverCruise(this.vrm.humanoid, this.elapsed);
      return;
    }
    if (!this.vrm?.humanoid) return;
    const humanoid = this.vrm.humanoid;
    this.elapsed += deltaSeconds * this.speed;

    let animDef = null;
    for (const group of Object.values(ANIMATION_CATEGORIES)) {
      const found = group.find((a) => a.id === this.currentAnim);
      if (found) {
        animDef = found;
        break;
      }
    }
    const duration = animDef ? animDef.duration : 3.6;
    const t = this.elapsed;
    const progress = Math.min(1.0, this.elapsed / duration);

    // Handle one-shot completions
    if (this.isOneShot && this.elapsed >= duration) {
      const cb = this.onComplete;
      this.isOneShot = false;
      this.onComplete = null;
      if (this.currentAnim.startsWith("portal_out")) {
        if (this.vrm?.scene) this.vrm.scene.scale.set(0.0001, 0.0001, 0.0001);
      } else {
        this.currentAnim = "hover_idle";
        this.elapsed = 0;
        if (this.vrm?.scene) this.vrm.scene.scale.set(this.mascotScale, this.mascotScale, this.mascotScale);
      }
      cb?.();
      return;
    }

    // Dispatch animation
    switch (this.currentAnim) {
      // 1. Portal Transitions
      case "portal_in_vortex":
      case "portal_in":
        this._applyPortalInVortex(humanoid, progress);
        break;
      case "portal_out_vortex":
      case "portal_out":
        this._applyPortalOutVortex(humanoid, progress);
        break;
      case "portal_in_matrix":
        this._applyPortalInMatrix(humanoid, progress);
        break;
      case "portal_out_matrix":
        this._applyPortalOutMatrix(humanoid, progress);
        break;
      case "portal_in_rocket":
        this._applyPortalInRocket(humanoid, progress);
        break;
      case "portal_out_rocket":
        this._applyPortalOutRocket(humanoid, progress);
        break;

      // 2. Idle Poses & Resting Styles
      case "hover_idle":
        this._applyHoverIdle(humanoid, t);
        break;
      case "idle_sitting":
        this._applyIdleSitting(humanoid, t);
        break;
      case "idle_commander":
        this._applyIdleCommander(humanoid, t);
        break;
      case "idle_playful":
        this._applyIdlePlayful(humanoid, t);
        break;
      case "idle_powersave":
        this._applyIdlePowerSave(humanoid, t);
        break;
      case "idle_perch":
        this._applyIdlePerch(humanoid, t);
        break;

      // 3. Native Mascot Anti-Gravity Flight
      case "hover_cruise":
        this._applyHoverCruise(humanoid, t);
        break;
      case "speed_dash":
        this._applySpeedDash(humanoid, t);
        break;
      case "hover_drift":
        this._applyHoverDrift(humanoid, t);
        break;
      case "spin_dash":
        this._applySpinDash(humanoid, progress);
        break;

      // 4. Cultural Gestures
      case "gesture_vanakkam":
        this._applyGestureVanakkam(humanoid, t);
        break;
      case "gesture_welcome":
        this._applyGestureWelcome(humanoid, t);
        break;
      case "gesture_bow":
        this._applyGestureBow(humanoid, t);
        break;

      // 5. Elaborate Dances
      case "dance_disco":
        this._applyDanceDisco(humanoid, t);
        break;
      case "dance_breakdance":
        this._applyDanceBreakdance(humanoid, t);
        break;
      case "dance_kpop":
        this._applyDanceKPop(humanoid, t);
        break;

      // 6. Expressive Robotic Gestures
      case "wave":
        this._applyWave(humanoid, t);
        break;
      case "thumbs_up":
        this._applyThumbsUp(humanoid, t);
        break;
      case "think":
        this._applyThink(humanoid, t);
        break;
      case "cheer":
        this._applyCheer(humanoid, t);
        break;
      case "clap":
        this._applyClap(humanoid, t);
        break;
      case "salute":
        this._applySalute(humanoid, t);
        break;
      case "shrug":
        this._applyShrug(humanoid, t);
        break;
      case "heart_hands":
        this._applyHeartHands(humanoid, t);
        break;
      case "radar_sweep":
        this._applyRadarSweep(humanoid, t);
        break;
      case "pout":
        this._applyPout(humanoid, t);
        break;
      case "nod":
        this._applyNod(humanoid, t);
        break;
      case "shake_head":
        this._applyShakeHead(humanoid, t);
        break;
      case "point_left":
      case "point_right":
        this._applyPoint(humanoid, t, this.currentAnim === "point_left" ? "left" : "right", duration);
        break;

      // 7. System / AI Interactions
      case "listen":
        this._applyListen(humanoid, t);
        break;
      case "speaking":
        this._applySpeaking(humanoid, t);
        break;
      case "alert_hop":
        this._applyAlertHop(humanoid, t);
        break;

      default:
        this._applyHoverIdle(humanoid, t);
        break;
    }
  }

  // ==========================================
  // DUAL-FREQUENCY SONIC WAVE THRUSTER ENGINE
  // ==========================================
  _applySonicThrusterWave(humanoid, t, intensity = 1.0, isResting = false) {
    const lUpperLeg = humanoid.getNormalizedBoneNode("leftUpperLeg");
    const lLowerLeg = humanoid.getNormalizedBoneNode("leftLowerLeg");
    const rUpperLeg = humanoid.getNormalizedBoneNode("rightUpperLeg");
    const rLowerLeg = humanoid.getNormalizedBoneNode("rightLowerLeg");

    if (isResting) {
      if (lUpperLeg) {
        lUpperLeg.scale?.set?.(1.0, 1.0, 1.0);
        lUpperLeg.rotation?.set?.(0, 0, 0);
      }
      if (lLowerLeg) lLowerLeg.scale?.set?.(0.0001, 0.0001, 0.0001);
      if (rUpperLeg) rUpperLeg.scale?.set?.(0.0001, 0.0001, 0.0001);
      if (rLowerLeg) rLowerLeg.scale?.set?.(0.0001, 0.0001, 0.0001);
      return;
    }

    if (lUpperLeg) lUpperLeg.scale?.set?.(1.0, 1.0, 1.0);

    const gyroPitch = Math.sin(t * 1.8) * 0.12 * intensity;
    const gyroRoll = Math.cos(t * 1.5) * 0.10 * intensity;

    const wavePhase = Math.sin(t * 8.0) * intensity;
    const sonicScale = 1.0 + wavePhase * 0.28;
    const sonicDisplacementY = wavePhase * 0.035;

    if (lUpperLeg) {
      lUpperLeg.rotation?.set?.(gyroPitch, 0, gyroRoll);
    }
    if (lLowerLeg) {
      lLowerLeg.scale?.set?.(sonicScale, 1.0, sonicScale);
      lLowerLeg.position?.set?.(0, -0.12 + sonicDisplacementY, 0);
      lLowerLeg.rotation?.set?.(-gyroPitch * 0.5, 0, -gyroRoll * 0.5);
    }
    if (rUpperLeg) {
      rUpperLeg.rotation?.set?.(gyroPitch, 0, -gyroRoll);
    }
    if (rLowerLeg) {
      rLowerLeg.scale?.set?.(sonicScale, 1.0, sonicScale);
    }
  }

  // ==========================================
  // 1. PORTAL TRANSITIONS
  // ==========================================

  // A. Vortex Singularity Spawn
  _applyPortalInVortex(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const ease = 1 - Math.pow(1 - p, 3);
    const scale = THREE.MathUtils.lerp(0.01, 1.0, ease) + Math.sin(p * Math.PI) * 0.12;

    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scale, scale, scale);
    }

    const spin = Math.pow(1 - p, 2.5) * Math.PI * 4;
    const verticalDrop = (1 - p) * -0.40;
    this._setHipsPosition(hips, 0, verticalDrop, 0);

    if (hips) hips.rotation.set(0, spin, 0);
    if (spine) spine.rotation.set(Math.sin(p * Math.PI) * -0.15, 0, 0);

    const armSpread = THREE.MathUtils.lerp(0.2, 1.15, p);
    if (lArm) lArm.rotation.set(0, 0, armSpread);
    if (rArm) rArm.rotation.set(0, 0, -armSpread);

    this._applySonicThrusterWave(humanoid, this.elapsed, 2.5);
  }

  // B. Vortex Singularity Warp
  _applyPortalOutVortex(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const spin = Math.pow(p, 2.5) * Math.PI * 6;
    const lift = Math.pow(p, 2.2) * 0.50;
    const scale = Math.max(0.0001, Math.pow(1 - p, 2.0));

    this._setHipsPosition(hips, 0, lift, 0);
    if (hips) hips.rotation.set(-0.25 * p, spin, 0);

    if (rArm) rArm.rotation.set(0, -0.6, 0.45);
    if (rForearm) rForearm.rotation.set(0, -1.3, 0);
    if (rHand) rHand.rotation.set(0, 0, Math.sin(p * 20) * 0.4);

    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scale, scale, scale);
    }

    this._applySonicThrusterWave(humanoid, this.elapsed, 3.0);
  }

  // C. Quantum Matrix Teleport
  _applyPortalInMatrix(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const scaleY = Math.min(1.0, p * 1.5);
    const scaleXZ = Math.pow(p, 0.7);
    const jitter = (1 - p) * Math.sin(p * 45) * 0.025;

    this._setHipsPosition(hips, jitter, (1 - p) * -0.25, jitter);

    if (lArm) lArm.rotation.set(0, 0, 1.15);
    if (rArm) rArm.rotation.set(0, 0, -1.15);

    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scaleXZ, scaleY, scaleXZ);
    }

    this._applySonicThrusterWave(humanoid, this.elapsed, 2.2);
  }

  // D. Quantum Matrix Dissolve
  _applyPortalOutMatrix(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const jitter = p * Math.sin(p * 50) * 0.035;

    const scaleXZ = Math.max(0.0001, 1 - p * 1.1);
    const scaleY = Math.max(0.0001, 1 + p * 0.4);

    this._setHipsPosition(hips, jitter, p * 0.15, jitter);

    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scaleXZ, scaleY, scaleXZ);
    }

    this._applySonicThrusterWave(humanoid, this.elapsed, 2.8);
  }

  // E. Hyperspace Rocket Drop
  _applyPortalInRocket(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const drop = Math.pow(1 - p, 3) * 0.85;
    this._setHipsPosition(hips, 0, drop, 0);

    const scale = Math.min(1.0, p * 2.0);
    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scale, scale, scale);
    }

    if (head) head.rotation.set(-0.25 * (1 - p), 0, 0);
    if (lArm) lArm.rotation.set(0, 0.4 * (1 - p), 1.15);
    if (rArm) rArm.rotation.set(0, -0.4 * (1 - p), -1.15);

    this._applySonicThrusterWave(humanoid, this.elapsed, 3.2);
  }

  // F. Hyperspace Rocket Launch
  _applyPortalOutRocket(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const lift = Math.pow(p, 2.8) * 1.5;
    const scale = Math.max(0.0001, 1 - Math.pow(p, 2.2));

    this._setHipsPosition(hips, 0, lift, 0);

    if (head) head.rotation.set(-0.45 * p, 0, 0);
    if (lArm) lArm.rotation.set(0, 0.85 * p, 0.45);
    if (rArm) rArm.rotation.set(0, -0.85 * p, -0.45);

    if (this.vrm?.scene) {
      this.vrm.scene.scale.set(scale, scale, scale);
    }

    this._applySonicThrusterWave(humanoid, this.elapsed, 4.0);
  }

  // ==========================================
  // 2. IDLE POSES & RESTING STYLES
  // ==========================================

  // A. Cosmic Levitation (Signature Active Idle)
  _applyHoverIdle(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const floatY = Math.sin(t * 1.5) * 0.045 + Math.sin(t * 3.0) * 0.012;
    const floatX = Math.cos(t * 0.75) * 0.022;
    const floatZ = Math.sin(t * 0.75) * 0.015;
    this._setHipsPosition(hips, floatX, floatY, floatZ);

    const tiltX = Math.cos(t * 1.5) * 0.04;
    const tiltZ = -Math.sin(t * 0.75) * 0.04;
    if (hips) hips.rotation.set(tiltX, 0, tiltZ);
    if (spine) spine.rotation.set(-tiltX * 0.5, 0, -tiltZ * 0.5);
    if (head) head.rotation.set(Math.sin(t * 0.9) * 0.04, Math.sin(t * 0.5) * 0.08, 0);

    const armWave = Math.sin(t * 1.5 + 0.5) * 0.05;
    if (lArm) lArm.rotation.set(0, 0.05, 0.05 + armWave);
    if (rArm) rArm.rotation.set(0, -0.05, -0.05 - armWave);
    if (lForearm) lForearm.rotation.set(0, 0.05, 0.05);
    if (rForearm) rForearm.rotation.set(0, -0.05, -0.05);
    if (lHand) lHand.rotation.set(0, Math.sin(t * 1.2) * 0.08, 0);
    if (rHand) rHand.rotation.set(0, -Math.sin(t * 1.2) * 0.08, 0);

    this._applySonicThrusterWave(humanoid, t, 1.0, false);
  }

  // B. Mascot Desktop Docking Rest / Sitting (Bottom Disks Hidden!)
  _applyIdleSitting(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    // Low gentle hover dock (Y = 0.52m)
    const floatY = -0.32 + Math.sin(t * 0.8) * 0.015;
    this._setHipsPosition(hips, 0, floatY, 0);

    if (hips) hips.rotation.set(0.04, 0, 0);
    if (head) head.rotation.set(0.02, Math.sin(t * 0.6) * 0.12, 0);

    // Hands resting politely on front chassis / lap
    if (lArm) lArm.rotation.set(-0.20, 0.30, -1.35);
    if (rArm) rArm.rotation.set(-0.20, -0.30, 1.35);
    if (lForearm) lForearm.rotation.set(0.30, 0.80, 0.20);
    if (rForearm) rForearm.rotation.set(0.30, -0.80, -0.20);
    if (lHand) lHand.rotation.set(0.10, 0.20, -0.10);
    if (rHand) rHand.rotation.set(0.10, -0.20, 0.10);

    // HIDES floating bottom disks!
    this._applySonicThrusterWave(humanoid, t, 0.0, true);
  }

  // C. Confident Commander (Hands Firmly Holding Hips / Spherical Chassis)
  _applyIdleCommander(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.2) * 0.03, 0);

    if (hips) hips.rotation.set(-0.04, 0, 0);
    if (spine) spine.rotation.set(-0.06, 0, 0);
    if (head) head.rotation.set(0.04, Math.sin(t * 0.4) * 0.14, 0);

    // Arms firmly grasping the sides of the spherical body (hips)
    if (lArm) lArm.rotation.set(-0.10, 0.15, -0.90);
    if (rArm) rArm.rotation.set(-0.10, -0.15, 0.90);
    if (lForearm) lForearm.rotation.set(0.20, 0.50, 0.15);
    if (rForearm) rForearm.rotation.set(0.20, -0.50, -0.15);
    if (lHand) lHand.rotation.set(0.10, 0.20, 0.10);
    if (rHand) rHand.rotation.set(0.10, -0.20, -0.10);

    this._applySonicThrusterWave(humanoid, t, 0.85, false);
  }

  // D. Playful Float
  _applyIdlePlayful(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const floatY = Math.abs(Math.sin(t * 2.5)) * 0.055 - 0.02;
    const floatRotZ = Math.sin(t * 1.25) * 0.08;
    this._setHipsPosition(hips, 0, floatY, 0);

    if (hips) hips.rotation.set(0, 0, floatRotZ);
    if (head) head.rotation.set(0, 0, -floatRotZ * 1.5 + Math.sin(t * 2.0) * 0.05);

    if (lArm) lArm.rotation.set(-0.15, 0.15, -0.45 + Math.sin(t * 2.5) * 0.1);
    if (rArm) rArm.rotation.set(-0.15, -0.15, 0.45 - Math.sin(t * 2.5) * 0.1);
    if (lForearm) lForearm.rotation.set(0.10, 0.30, 0.10);
    if (rForearm) rForearm.rotation.set(0.10, -0.30, -0.10);
    if (lHand) lHand.rotation.set(Math.sin(t * 3.0) * 0.25, 0, Math.cos(t * 3.0) * 0.25);
    if (rHand) rHand.rotation.set(Math.sin(t * 3.0) * -0.25, 0, -Math.cos(t * 3.0) * 0.25);

    this._applySonicThrusterWave(humanoid, t, 1.3, false);
  }

  // E. Sleepy Standby (Bottom Disks Hidden!)
  _applyIdlePowerSave(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const snore = Math.sin(t * 0.8);
    const floatY = -0.18 + snore * 0.025;
    this._setHipsPosition(hips, 0, floatY, 0);

    if (hips) hips.rotation.set(0.18 + snore * 0.04, 0, 0);
    if (spine) spine.rotation.set(0.12, 0, 0);
    if (head) head.rotation.set(-0.25 + snore * 0.08, 0, 0.06); // Drooped head forward

    if (lArm) lArm.rotation.set(0, 0.05, -0.15);
    if (rArm) rArm.rotation.set(0, -0.05, 0.15);
    if (lForearm) lForearm.rotation.set(0.10, 0.20, 0.05);
    if (rForearm) rForearm.rotation.set(0.10, -0.20, -0.05);

    // HIDES floating bottom disks!
    this._applySonicThrusterWave(humanoid, t, 0.0, true);
  }

  // F. Perch Companion
  _applyIdlePerch(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.0) * 0.02, 0);
    if (head) head.rotation.set(0.04, Math.sin(t * 0.6) * 0.14, 0);

    if (lArm) lArm.rotation.set(-0.10, 0.20, -0.65);
    if (rArm) rArm.rotation.set(-0.10, -0.20, 0.65);
    if (lForearm) lForearm.rotation.set(0.20, 0.60, 0.15);
    if (rForearm) rForearm.rotation.set(0.20, -0.60, -0.15);

    this._applySonicThrusterWave(humanoid, t, 0.75, false);
  }

  // ==========================================
  // 3. NATIVE MASCOT ANTI-GRAVITY LOCOMOTION
  // ==========================================

  // A. Forward Hover Glide (With Visible Sonic Acoustic Propulsion Wave)
  _applyHoverCruise(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const floatY = Math.sin(t * 3.5) * 0.035;
    const swayZ = Math.sin(t * 1.75) * 0.04;
    this._setHipsPosition(hips, 0, floatY, 0);

    // 16° Aerodynamic Forward Lean
    if (hips) hips.rotation.set(-0.28, 0, swayZ);
    if (head) head.rotation.set(0.22, 0, -swayZ);

    // Aerodynamic swept-back trailing arms
    if (lArm) lArm.rotation.set(0.25, -0.35, -0.45);
    if (rArm) rArm.rotation.set(0.25, 0.35, 0.45);
    if (lForearm) lForearm.rotation.set(0.15, -0.20, -0.10);
    if (rForearm) rForearm.rotation.set(0.15, 0.20, 0.10);

    // Active 8Hz sonic wave propulsion
    this._applySonicThrusterWave(humanoid, t, 2.2, false);
  }

  // B. Supersonic Jet Surge
  _applySpeedDash(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const jitter = Math.sin(t * 22.0) * 0.012;
    this._setHipsPosition(hips, 0, jitter, 0);

    if (hips) hips.rotation.set(-0.48, 0, jitter * 2.0);
    if (head) head.rotation.set(0.38, 0, 0);

    if (lArm) lArm.rotation.set(0.40, -0.45, -0.35);
    if (rArm) rArm.rotation.set(0.40, 0.45, 0.35);
    if (lForearm) lForearm.rotation.set(0.20, -0.25, -0.10);
    if (rForearm) rForearm.rotation.set(0.20, 0.25, 0.10);

    this._applySonicThrusterWave(humanoid, t, 3.2, false);
  }

  // C. Kinetic Lateral Strafe
  _applyHoverDrift(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const swayX = Math.sin(t * 2.0) * 0.12;
    const bankZ = -Math.cos(t * 2.0) * 0.35;
    this._setHipsPosition(hips, swayX, Math.sin(t * 4.0) * 0.02, 0);

    if (hips) hips.rotation.set(-0.15, Math.sin(t * 2.0) * 0.15, bankZ);
    if (head) head.rotation.set(0, -Math.sin(t * 2.0) * 0.25, -bankZ * 0.5);

    if (lArm) lArm.rotation.set(0, 0.2, 1.25 - bankZ * 0.5);
    if (rArm) rArm.rotation.set(0, -0.2, -1.25 - bankZ * 0.5);

    this._applySonicThrusterWave(humanoid, t, 1.6, false);
  }

  // D. 360° Aerial Pirouette Roll
  _applySpinDash(humanoid, p) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    const spin = p * Math.PI * 4;
    const jump = Math.sin(p * Math.PI) * 0.22;
    this._setHipsPosition(hips, 0, jump, 0);

    if (hips) hips.rotation.set(0, spin, Math.sin(p * Math.PI * 2) * 0.15);

    const armSpread = Math.sin(p * Math.PI) * 0.4 + 0.8;
    if (lArm) lArm.rotation.set(0, 0, armSpread);
    if (rArm) rArm.rotation.set(0, 0, -armSpread);

    this._applySonicThrusterWave(humanoid, this.elapsed, 2.2, false);
  }

  // ==========================================
  // 4. CULTURAL RESPECT GESTURES
  // ==========================================

  // A. Indian Namaste / Vanakkam (Palms Cleanly Joined in Anjali Mudra)
  _applyGestureVanakkam(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const nodCycle = Math.sin(t * 2.2);
    this._setHipsPosition(hips, 0, Math.sin(t * 2.2) * 0.015, 0);

    // Respectful forward nod
    if (hips) hips.rotation.set(0.08, 0, 0);
    if (spine) spine.rotation.set(0.04, 0, 0);
    if (head) head.rotation.set(0.12 + nodCycle * 0.06, 0, 0);

    // Both arms swing forward in front of chest in respectful Anjali Mudra
    if (lArm) lArm.rotation.set(-0.60, 0.20, -0.85);
    if (rArm) rArm.rotation.set(-0.60, -0.20, 0.85);
    if (lForearm) lForearm.rotation.set(-0.90, 0.50, 0.15);
    if (rForearm) rForearm.rotation.set(-0.90, -0.50, -0.15);
    if (lHand) lHand.rotation.set(-0.20, 0.50, -0.30);
    if (rHand) rHand.rotation.set(-0.20, -0.50, 0.30);

    this._applySonicThrusterWave(humanoid, t, 0.7, false);
  }

  // B. Warm Welcome / Open Arms (Hug Stance)
  _applyGestureWelcome(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    this._setHipsPosition(hips, 0, Math.sin(t * 2.0) * 0.02, 0);
    if (head) head.rotation.set(-0.05, 0, 0);

    // Warm wide open arms welcoming stance with positive forward pitch
    if (lArm) lArm.rotation.set(-0.40, 0, 0.65);
    if (rArm) rArm.rotation.set(-0.40, 0, -0.65);
    if (lForearm) lForearm.rotation.set(-0.30, 0, 0.25);
    if (rForearm) rForearm.rotation.set(-0.30, 0, -0.25);
    if (lHand) lHand.rotation.set(-0.15, 0.25, -0.15);
    if (rHand) rHand.rotation.set(-0.15, -0.25, 0.15);

    this._applySonicThrusterWave(humanoid, t, 0.8, false);
  }

  // C. East Asian Traditional Respectful Bow (Bending Forward with Positive X)
  _applyGestureBow(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const bowCycle = Math.sin(t * 2.0);
    const bowAngle = THREE.MathUtils.lerp(0.0, 0.58, Math.max(0, bowCycle));
    this._setHipsPosition(hips, 0, -bowAngle * 0.06, 0);

    // FORWARD bow (Positive X rotation in Three.js tilts toward +Z / camera!)
    if (hips) hips.rotation.set(bowAngle * 0.7, 0, 0);
    if (spine) spine.rotation.set(bowAngle * 0.3, 0, 0);
    if (head) head.rotation.set(bowAngle * 0.2, 0, 0);

    // Arms placed neatly in front across front chassis/lap during bow
    if (lArm) lArm.rotation.set(-bowAngle * 0.5, 0.20, -0.45);
    if (rArm) rArm.rotation.set(-bowAngle * 0.5, -0.20, 0.45);
    if (lForearm) lForearm.rotation.set(0.15, 0.30, 0.10);
    if (rForearm) rForearm.rotation.set(0.15, -0.30, -0.10);
    if (lHand) lHand.rotation.set(0.05, 0.10, -0.05);
    if (rHand) rHand.rotation.set(0.05, -0.10, 0.05);

    this._applySonicThrusterWave(humanoid, t, 0.6, false);
  }

  // ==========================================
  // 5. ELABORATE DANCES
  // ==========================================

  // A. 70s Disco Funk Groove (Fluid Sinusoidal Pointing)
  _applyDanceDisco(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const beat = t * 3.5;
    const pointCycle = Math.sin(beat);
    const isLeft = pointCycle > 0;
    const pointFactor = Math.abs(pointCycle);

    this._setHipsPosition(hips, Math.sin(beat) * 0.04, Math.abs(Math.sin(beat * 2.0)) * 0.05, 0);
    if (hips) hips.rotation.set(-0.06, 0, Math.sin(beat) * 0.12);
    if (head) head.rotation.set(0, Math.sin(beat) * 0.20, 0);

    if (isLeft) {
      if (lArm) lArm.rotation.set(-0.45 * pointFactor, 0.20, 1.85 * pointFactor);
      if (lForearm) lForearm.rotation.set(-0.20, 0.30, 0.10);
      if (rArm) rArm.rotation.set(0.15, -0.15, 0.65);
      if (rForearm) rForearm.rotation.set(0.10, -0.30, -0.10);
    } else {
      if (rArm) rArm.rotation.set(-0.45 * pointFactor, -0.20, -1.85 * pointFactor);
      if (rForearm) rForearm.rotation.set(-0.20, -0.30, -0.10);
      if (lArm) lArm.rotation.set(0.15, 0.15, -0.65);
      if (lForearm) lForearm.rotation.set(0.10, 0.30, 0.10);
    }

    this._applySonicThrusterWave(humanoid, t, 1.8, false);
  }

  // B. Breakdance Air Flare Spin (Full Arm Clearance)
  _applyDanceBreakdance(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const spin = t * 7.0;
    const flareTilt = 0.45;
    this._setHipsPosition(hips, Math.cos(spin) * 0.06, Math.sin(t * 14.0) * 0.03, Math.sin(spin) * 0.06);

    if (hips) hips.rotation.set(Math.sin(spin) * flareTilt, 0, Math.cos(spin) * flareTilt);
    if (spine) spine.rotation.set(0, spin * 0.5, 0);
    if (head) head.rotation.set(-Math.sin(spin) * 0.2, 0, -Math.cos(spin) * 0.2);

    // Windmill flare arms positioned safely outside rotating hull
    if (lArm) lArm.rotation.set(-0.25, 0, 1.85 + Math.sin(spin) * 0.3);
    if (rArm) rArm.rotation.set(-0.25, 0, -1.85 - Math.sin(spin) * 0.3);
    if (lForearm) lForearm.rotation.set(-0.25, 0.25, 0.10);
    if (rForearm) rForearm.rotation.set(-0.25, -0.25, -0.10);

    this._applySonicThrusterWave(humanoid, t, 3.5, false);
  }

  // C. K-Pop Idol Body Wave
  _applyDanceKPop(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const wavePhase = t * 3.5;
    const bodyWave = Math.sin(wavePhase) * 0.18;
    this._setHipsPosition(hips, Math.sin(wavePhase * 0.5) * 0.05, Math.abs(Math.sin(wavePhase)) * 0.04, 0);

    if (hips) hips.rotation.set(bodyWave, 0, Math.sin(wavePhase * 0.5) * 0.14);
    if (spine) spine.rotation.set(-bodyWave * 1.2, 0, -Math.sin(wavePhase * 0.5) * 0.1);
    if (head) head.rotation.set(bodyWave * 0.8, 0, 0);

    // Idol chest wave frames
    if (lArm) lArm.rotation.set(-0.30, 0.25, 0.65 + bodyWave);
    if (rArm) rArm.rotation.set(-0.30, -0.25, -0.65 - bodyWave);
    if (lForearm) lForearm.rotation.set(-0.80, 0.60, 0.20);
    if (rForearm) rForearm.rotation.set(-0.80, -0.60, -0.20);

    this._applySonicThrusterWave(humanoid, t, 2.0, false);
  }

  // ==========================================
  // 6. EXPRESSIVE ROBOTIC GESTURES
  // ==========================================

  // A. Friendly Double-Wave (Left Arm Relaxed, Right Arm Waving)
  _applyWave(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 3.0) * 0.03, 0);
    if (head) head.rotation.set(0, -0.15, 0.08);

    // Left arm relaxed at side in idle float
    if (lArm) lArm.rotation.set(0, 0, 0);
    if (lForearm) lForearm.rotation.set(0, 0, 0);

    // Right arm high in greeting & waving forward
    if (rArm) rArm.rotation.set(-0.30, 0, -2.15);
    if (rForearm) rForearm.rotation.set(-0.35, 0, -0.25);
    if (rHand) rHand.rotation.set(0, 0, Math.sin(t * 8.0) * 0.45);

    this._applySonicThrusterWave(humanoid, t, 1.0, false);
  }

  // Point toward the screen's left or right (avatarPoint.js has the pose and why its signs are what they are)
  _applyPoint(humanoid, t, side, duration) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    this._setHipsPosition(hips, 0, Math.sin(t * 1.6) * 0.02, 0);
    for (const [bone, [x, y, z]] of Object.entries(pointPose(side, t, duration).bones)) {
      humanoid.getNormalizedBoneNode(bone)?.rotation?.set?.(x, y, z);
    }
    this._applySonicThrusterWave(humanoid, t, 0.8, false);
  }

  // B. Heroic Thumbs Up (Left Arm Relaxed, Right Arm Extended Forward with Thumb Facing Upwards)
  _applyThumbsUp(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.025, 0);
    if (head) head.rotation.set(-0.06 * Math.sin(t * 3.0), 0, 0);

    // Left arm completely relaxed at side in idle float
    if (lArm) lArm.rotation.set(0, 0, 0);
    if (lForearm) lForearm.rotation.set(0, 0, 0);

    // Right arm thrust straight forward towards camera, thumb pointing straight UPWARDS (+Y)
    if (rArm) rArm.rotation.set(-1.15, 0.05, -0.15);
    if (rForearm) rForearm.rotation.set(-0.25, 0, 0);
    if (rHand) rHand.rotation.set(-0.20, 0, 0);

    this._applySonicThrusterWave(humanoid, t, 0.9, false);
  }

  // C. Sherlock Think (Right Hand to Chin, Left Arm Supporting Elbow)
  _applyThink(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");

    const orbit = t * 0.8;
    this._setHipsPosition(hips, Math.cos(orbit) * 0.02, Math.sin(t * 1.2) * 0.025, Math.sin(orbit) * 0.015);

    if (head) head.rotation.set(-0.08, -0.15, -0.08);

    // Left arm folded across lower chassis supporting the right elbow
    if (lArm) lArm.rotation.set(-0.50, 0, -0.85);
    if (lForearm) lForearm.rotation.set(-0.60, 0, -0.40);
    if (lHand) lHand.rotation.set(0, 0.20, 0);

    // Right hand placed under chin/visor
    if (rArm) rArm.rotation.set(-0.95, 0, 0.95);
    if (rForearm) rForearm.rotation.set(-1.20, 0, 0.50);
    if (rHand) rHand.rotation.set(0.10, -0.30, 0.15);

    this._applySonicThrusterWave(humanoid, t, 0.7, false);
  }

  // D. Victory Rocket Jump (Arms in High Wide 'V')
  _applyCheer(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const hop = Math.abs(Math.sin(t * 4.0)) * 0.18;
    this._setHipsPosition(hips, 0, hop, 0);

    if (head) head.rotation.set(-0.15, 0, 0);

    // Wide high V formation
    if (lArm) lArm.rotation.set(-0.20, 0, 2.25);
    if (rArm) rArm.rotation.set(-0.20, 0, -2.25);
    if (lForearm) lForearm.rotation.set(-0.20, 0, 0.15);
    if (rForearm) rForearm.rotation.set(-0.20, 0, -0.15);

    this._applySonicThrusterWave(humanoid, t, 2.4, false);
  }

  // E. Standing Ovation (Full Touch Clapping at Chest Center)
  _applyClap(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    this._setHipsPosition(hips, 0, Math.sin(t * 2.0) * 0.02, 0);

    const clapCycle = Math.sin(t * 8.0);
    const clapAngle = Math.max(0, clapCycle) * 0.15;

    // Both hands clap rhythmically in front of chest with positive surface clearance
    if (lArm) lArm.rotation.set(-0.55, 0.20, -0.85 - clapAngle);
    if (rArm) rArm.rotation.set(-0.55, -0.20, 0.85 + clapAngle);
    if (lForearm) lForearm.rotation.set(-0.85, 0.45, 0.15);
    if (rForearm) rForearm.rotation.set(-0.85, -0.45, -0.15);
    if (lHand) lHand.rotation.set(-0.15, 0.40, -0.20);
    if (rHand) rHand.rotation.set(-0.15, -0.40, 0.20);

    this._applySonicThrusterWave(humanoid, t, 1.1, false);
  }

  // F. Vanguard Military Salute (Disciplined Left Arm, Crisp Right Snap to Brow)
  _applySalute(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.015, 0);
    if (head) head.rotation.set(-0.04, 0.04, 0);

    // Left arm disciplined by side
    if (lArm) lArm.rotation.set(0, 0, 0);
    if (lForearm) lForearm.rotation.set(0, 0, 0);

    // Right arm snaps cleanly to right visor brow with natural crisp salute angle
    if (rArm) rArm.rotation.set(-0.35, 0.10, -1.30);
    if (rForearm) rForearm.rotation.set(-0.90, -0.20, 0.60);
    if (rHand) rHand.rotation.set(0.00, -0.20, 0.30);

    this._applySonicThrusterWave(humanoid, t, 0.8, false);
  }

  // G. Comical Shrug
  _applyShrug(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const spine = humanoid.getNormalizedBoneNode("spine");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 2.0) * 0.02, 0);
    if (spine) spine.rotation.set(-0.08, 0, 0.08);
    if (head) head.rotation.set(0.08, 0, -0.18);

    // Open palms wide and forward
    if (lArm) lArm.rotation.set(-0.25, 0.30, -0.85);
    if (rArm) rArm.rotation.set(-0.25, -0.30, 0.85);
    if (lForearm) lForearm.rotation.set(-0.95, 0.45, 0.15);
    if (rForearm) rForearm.rotation.set(-0.95, -0.45, -0.15);

    this._applySonicThrusterWave(humanoid, t, 0.9, false);
  }

  // H. Holographic Heart Hands
  _applyHeartHands(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const lHand = humanoid.getNormalizedBoneNode("leftHand");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    const swayZ = Math.sin(t * 1.5) * 0.06;
    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.03, 0);
    if (hips) hips.rotation.set(0, 0, swayZ);

    if (lArm) lArm.rotation.set(-0.35, 0.35, -1.20);
    if (rArm) rArm.rotation.set(-0.35, -0.35, 1.20);
    if (lForearm) lForearm.rotation.set(-1.20, 0.65, 0.20);
    if (rForearm) rForearm.rotation.set(-1.20, -0.65, -0.20);
    if (lHand) lHand.rotation.set(-0.25, 0.35, -0.25);
    if (rHand) rHand.rotation.set(-0.25, -0.35, 0.25);

    this._applySonicThrusterWave(humanoid, t, 0.9, false);
  }

  // I. Sensor Radar Sweep (Forward Facing, Sweep Head)
  _applyRadarSweep(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 2.4) * 0.025, 0);

    // Keep body forward facing, sweep head sensors smoothly
    if (hips) hips.rotation.set(0, 0, 0);
    if (head) head.rotation.set(0, Math.sin(t * 2.0) * 0.45, 0);

    if (lArm) lArm.rotation.set(0, 0.05, 0.05);
    if (rArm) rArm.rotation.set(0, -0.05, -0.05);
    if (lForearm) lForearm.rotation.set(0, 0.05, 0.05);
    if (rForearm) rForearm.rotation.set(0, -0.05, -0.05);

    this._applySonicThrusterWave(humanoid, t, 1.4, false);
  }

  // J. Fiery Pout / Thruster Stomp
  _applyPout(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const jitter = Math.sin(t * 16.0) * 0.015;
    this._setHipsPosition(hips, jitter, jitter, 0);

    if (head) head.rotation.set(-0.12, 0.35, -0.05);

    // Hands firmly planted on hips
    if (lArm) lArm.rotation.set(-0.10, 0.20, -0.95);
    if (rArm) rArm.rotation.set(-0.10, -0.20, 0.95);
    if (lForearm) lForearm.rotation.set(0.30, 0.60, 0.20);
    if (rForearm) rForearm.rotation.set(0.30, -0.60, -0.20);

    this._applySonicThrusterWave(humanoid, t, 2.0, false);
  }

  // K. Affirmative Nod
  _applyNod(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.02, 0);
    if (head) head.rotation.set(Math.sin(t * 6.0) * 0.25, 0, 0);
    if (lArm) lArm.rotation.set(0, 0.05, 0.05);
    if (rArm) rArm.rotation.set(0, -0.05, -0.05);

    this._applySonicThrusterWave(humanoid, t, 0.8, false);
  }

  // L. Head Shake (No)
  _applyShakeHead(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.02, 0);
    if (head) head.rotation.set(0, Math.sin(t * 6.5) * 0.35, 0);
    if (lArm) lArm.rotation.set(0, 0.05, 0.05);
    if (rArm) rArm.rotation.set(0, -0.05, -0.05);

    this._applySonicThrusterWave(humanoid, t, 0.8, false);
  }

  // ==========================================
  // 7. SYSTEM / AI INTERACTIONS
  // ==========================================

  // A. Attentive Listening
  _applyListen(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");
    const rHand = humanoid.getNormalizedBoneNode("rightHand");

    this._setHipsPosition(hips, 0, Math.sin(t * 1.5) * 0.02, 0.06);
    if (head) head.rotation.set(-0.08, -0.15, -0.10);
    if (lArm) lArm.rotation.set(0, 0.05, 0.05);

    // Right hand cupped beside ear disk
    if (rArm) rArm.rotation.set(-0.35, -0.20, -1.85);
    if (rForearm) rForearm.rotation.set(-1.10, -0.50, -0.30);
    if (rHand) rHand.rotation.set(-0.20, -0.30, 0.20);

    this._applySonicThrusterWave(humanoid, t, 0.7, false);
  }

  // B. Conversational Gestures (Forward Facing)
  _applySpeaking(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    this._setHipsPosition(hips, 0, Math.sin(t * 2.0) * 0.03, 0);
    if (hips) hips.rotation.set(0, 0, 0);
    if (head) head.rotation.set(Math.sin(t * 3.0) * 0.05, Math.sin(t * 1.5) * 0.08, 0);

    const leftEmphasis = Math.sin(t * 2.5) * 0.25;
    const rightEmphasis = Math.sin(t * 2.5 + Math.PI) * 0.25;

    if (lArm) lArm.rotation.set(-0.35, 0.25, -1.05 + leftEmphasis * 0.25);
    if (rArm) rArm.rotation.set(-0.35, -0.25, 1.05 - rightEmphasis * 0.25);
    if (lForearm) lForearm.rotation.set(-0.75, 0.50, 0.15);
    if (rForearm) rForearm.rotation.set(-0.75, -0.50, -0.15);

    this._applySonicThrusterWave(humanoid, t, 1.2, false);
  }

  // C. Notification Alert Hop (Forward Facing, Arms Upward in Alert)
  _applyAlertHop(humanoid, t) {
    const hips = humanoid.getNormalizedBoneNode("hips");
    const head = humanoid.getNormalizedBoneNode("head");
    const lArm = humanoid.getNormalizedBoneNode("leftUpperArm");
    const rArm = humanoid.getNormalizedBoneNode("rightUpperArm");
    const lForearm = humanoid.getNormalizedBoneNode("leftLowerArm");
    const rForearm = humanoid.getNormalizedBoneNode("rightLowerArm");

    const hop = Math.abs(Math.sin(t * 6.0)) * 0.12;
    this._setHipsPosition(hips, 0, hop, 0);

    if (hips) hips.rotation.set(0, 0, 0);
    if (head) head.rotation.set(-0.12, 0, 0);

    // Both arms elevate in a bright alert reaction pose
    if (lArm) lArm.rotation.set(-0.15, 0.10, -2.10);
    if (rArm) rArm.rotation.set(-0.15, -0.10, 2.10);
    if (lForearm) lForearm.rotation.set(-0.20, 0.15, 0.10);
    if (rForearm) rForearm.rotation.set(-0.20, -0.15, -0.10);

    this._applySonicThrusterWave(humanoid, t, 2.2, false);
  }
}
