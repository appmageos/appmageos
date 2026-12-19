// AppMage Experience SDK -- ExperienceAudio (item 4 of the 2026-09-16
// UX/behavior completion pass: "Audio must respect the OS").
//
// POLICY (enforced here, not left to each project to remember):
//   - no unexpected loud autoplay: every Sound this class creates starts
//     with `autoplay: false` -- a project must explicitly call play() in
//     response to something (mount, an interaction, a stage change), never
//     get sound "for free" just by existing. Browsers/WebKit also refuse
//     to produce audio before a user gesture/explicit unlock, which is a
//     second, platform-level backstop for the same rule.
//   - obey OS volume/mute: this class owns ONE master gain
//     (ctx.audio.setMasterVolume/mute/unmute) that every Sound it creates
//     is scaled against, so a project's individual cue volumes never
//     bypass a session-wide mute. Real OS-level mixer/DND integration
//     (reading the actual system volume/mute state) is NOT wired here --
//     no such read API is exposed to this sandboxed WebView today; this is
//     the seam a future native bridge would set setMasterVolume(0) through
//     when the OS is muted/DND, not a promise that it already does.
//   - an Experience that needs no sound stays silent: this class does
//     nothing until a project calls create()/play() -- no ambient track
//     starts itself, no engine-level default sound exists.
//
// USAGE (from an entrypoint's mount(ctx)):
//   ctx.audio.play("ui-select", { url: "assets/sounds/select.mp3", volume: 0.4 });
//   ctx.audio.play("ambient", { url: "assets/sounds/hum.mp3", loop: true, volume: 0.15 });
//   ctx.audio.play("beacon", { url: "...", spatial: true, entity: someEntity });
class ExperienceAudio {
  constructor(ctx) {
    this._ctx = ctx;
    this._sounds = new Map(); // logicalId -> Sound
    this._requestedVolume = new Map(); // logicalId -> last per-sound volume passed to play()
    this._masterVolume = 1;
    this._muted = false;
  }

  /**
   * Creates (if needed) and plays a named sound cue. `spatial: true` +
   * `entity` attaches it to that entity's mesh position (Babylon's built-in
   * 3D panning) -- "spatial audio when it adds value" (item 4), never
   * forced. Re-calling with the same `id` restarts that same Sound rather
   * than leaking a new one every call.
   */
  play(id, { url, volume = 1, loop = false, spatial = false, entity, autoplay = true } = {}) {
    if (!url) return { ok: false, reason: "url_required" };
    let sound = this._sounds.get(id);
    if (!sound) {
      const Sound = this._ctx.babylon.Sound;
      sound = new Sound(id, url, this._ctx.scene, null, {
        loop,
        autoplay: false, // policy: this class decides when playback actually starts, never the Sound constructor itself
        spatialSound: Boolean(spatial),
      });
      if (spatial && entity?.mesh) sound.attachToMesh(entity.mesh);
      this._sounds.set(id, sound);
    }
    this._requestedVolume.set(id, volume);
    sound.setVolume(this._effectiveVolume(volume));
    if (autoplay && !this._muted) sound.play();
    return { ok: true };
  }

  stop(id) {
    this._sounds.get(id)?.stop();
  }

  /**
   * Session-wide master volume (0-1) -- every sound's effective volume is
   * `perSoundVolume * master`. Applies immediately to already-playing
   * sounds created via this class's own `play()` (each tracked with the
   * per-sound volume it was last given) and to every future `play()` call.
   */
  setMasterVolume(v) {
    this._masterVolume = Math.max(0, Math.min(1, Number(v) || 0));
    for (const [id, sound] of this._sounds) {
      const requested = this._requestedVolume.get(id) ?? 1;
      sound.setVolume(this._effectiveVolume(requested));
    }
  }

  mute() {
    this._muted = true;
    for (const sound of this._sounds.values()) sound.pause();
  }

  unmute() {
    this._muted = false;
  }

  get isMuted() {
    return this._muted;
  }

  _effectiveVolume(perSoundVolume) {
    return Math.max(0, Math.min(1, perSoundVolume)) * this._masterVolume;
  }

  dispose() {
    for (const sound of this._sounds.values()) sound.dispose();
    this._sounds.clear();
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.ExperienceAudio = ExperienceAudio;
