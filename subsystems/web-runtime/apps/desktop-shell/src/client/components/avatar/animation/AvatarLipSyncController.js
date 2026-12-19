// shell/avatar/animation/AvatarLipSyncController.js
//
// Multi-vowel viseme lip-sync controller (aa, ih, ou, ee, oh).
// Computes dynamic mouth openness and phoneme shaping synchronized with
// speech audio amplitude and frequency streams.

export class AvatarLipSyncController {
  constructor({ log } = {}) {
    this.log = log || null;
    this._vrm = null;
    this._level = 0;
    this._targetLevel = 0;
    this._isSpeaking = false;
    this._elapsed = 0;
    this._track = null;
    this._trackStart = 0;
    this._pose = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    this._now = () => globalThis.performance?.now?.() ?? 0;
  }

  /**
   * Lip sync from the line itself (AvatarVisemeTrack): from `startAt` (a performance.now() time, when the voice
   * becomes audible) the mouth takes the track's pose for each moment, instead of a generic speaking rhythm.
   */
  playTrack(track, startAt) {
    this._track = track?.frames?.length ? track : null;
    this._trackStart = startAt ?? this._now();
  }

  stopTrack() {
    this._track = null;
  }

  /** True while a line is being mouthed: the renderer must keep its full frame rate (lips at 8-20 fps look dubbed). */
  get isActive() {
    return Boolean(this._track) || this._isSpeaking;
  }

  /** The pose for `ms` since the track started, or null once it has ended. */
  trackPose(ms) {
    const track = this._track;
    if (!track) return null;
    const i = Math.floor((ms / 1000) * track.fps);
    if (i >= track.frames.length) return null;
    return i < 0 ? { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 } : track.frames[i];
  }

  setVrm(vrm) {
    this._vrm = vrm || null;
    this.reset();
  }

  reset() {
    this._track = null;
    this._level = 0;
    this._targetLevel = 0;
    this._isSpeaking = false;
    this._elapsed = 0;
    this._applyVisemes(0, 0, 0, 0, 0);
  }

  /**
   * Set the current speech audio amplitude (0.0 to 1.0)
   * @param {number} level
   */
  setAmplitude(level) {
    this._targetLevel = Math.max(0, Math.min(1, level || 0));
    this._isSpeaking = this._targetLevel > 0.02;
  }

  setSpeaking(speaking) {
    this._isSpeaking = Boolean(speaking);
    if (!this._isSpeaking) {
      this._targetLevel = 0;
    }
  }

  update(deltaSeconds) {
    const expr = this._vrm?.expressionManager;
    if (!expr) return;

    this._elapsed += deltaSeconds;

    if (this._track) {
      const target = this.trackPose(this._now() - this._trackStart);
      if (!target) {
        this._track = null;
      } else {
        // Open fast, close a little slower: the eye reads a mouth that snaps shut as a glitch.
        for (const k of Object.keys(this._pose)) {
          const rate = target[k] > this._pose[k] ? 0.7 : 0.45;
          this._pose[k] += (target[k] - this._pose[k]) * rate;
        }
        this._applyVisemes(this._pose.aa, this._pose.ih, this._pose.ou, this._pose.ee, this._pose.oh);
        return;
      }
    }

    // Smooth lerp to target amplitude
    const lerpFactor = this._targetLevel > this._level ? 0.35 : 0.2;
    this._level += (this._targetLevel - this._level) * lerpFactor;

    if (this._level < 0.01 && !this._isSpeaking) {
      this._applyVisemes(0, 0, 0, 0, 0);
      return;
    }

    // Dynamic natural syllabic fluctuation (syllable frequency ~4.5Hz)
    const t = this._elapsed;
    const syllableWave = Math.abs(Math.sin(t * Math.PI * 4.5)) * 0.7 + 0.3;
    const effectiveOpenness = this._level * syllableWave;

    // Distribute phonemes naturally across speech rhythm
    const phonemeCycle = Math.floor((t * 3.5) % 4);
    const aa = phonemeCycle === 0 ? effectiveOpenness : effectiveOpenness * 0.3;
    const oh = phonemeCycle === 1 ? effectiveOpenness * 0.85 : 0;
    const ih = phonemeCycle === 2 ? effectiveOpenness * 0.6 : 0;
    const ee = phonemeCycle === 3 ? effectiveOpenness * 0.7 : 0;
    const ou = effectiveOpenness * 0.25;

    this._applyVisemes(aa, ih, ou, ee, oh);
  }

  _applyVisemes(aa, ih, ou, ee, oh) {
    const expr = this._vrm?.expressionManager;
    if (!expr) return;

    expr.setValue("aa", aa);
    expr.setValue("ih", ih);
    expr.setValue("ou", ou);
    expr.setValue("ee", ee);
    expr.setValue("oh", oh);
  }
}
