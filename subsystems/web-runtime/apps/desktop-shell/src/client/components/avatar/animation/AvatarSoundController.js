// shell/avatar/animation/AvatarSoundController.js
//
// Sound-effect layer for routine/gesture feedback (footstep tick on
// each wander step, a soft chime on gesture start) -- gated entirely by
// `ai.avatar.soundEnabled` (see AvatarSettingsPanel.js), off by default-safe
// if the setting is missing.
//
// Plays through native PipeWire via AudioEngineRpc.playEvent (a system sound event: the style's
// sounds, the notification volume and Settings › Sound apply) instead of WebAudio
// oscillators, eliminating lingering GStreamer pipelines/threads in WebKit.
export class AvatarSoundController {
  constructor({ log, rpc } = {}) {
    this.log = log || null;
    this.rpc = rpc || null;
    this.enabled = false;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  /** @param {"step"|"gesture"|"arrive"} name */
  play(name) {
    if (!this.enabled || !this.rpc) return;
    const event = name === "arrive" ? "complete" : "appmage-avatar-cue";
    this.rpc("AudioEngineRpc.playEvent", { event, volume: name === "arrive" ? 0.5 : 1 }).catch(err => {
      this.log?.debug?.("Avatar sound effect playback failed", { operation: "play", name, error: err?.message });
    });
  }

  dispose() {}
}
