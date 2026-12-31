import { Logger } from "@appmage/app-sdk";
const APP_ID = "org.appmage.Media";
const known = (v) => Boolean(v) && !/^unknown (artist|album)$/iu.test(String(v).trim());

export class MediaSessionCoordinator {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ playbackState, playbackController, appClient = null }) {
    this.state = playbackState;
    this.controller = playbackController;
    this.appClient = appClient;
    this._lastReport = "";
    this._unsubscribeState = null;
    this._unsubscribeTime = null;
  }

  attach() {
    this._setupMediaSessionHandlers();
    this._unsubscribeState = this.state.subscribeState(() => this._onStateChange());
    this._unsubscribeTime = this.state.subscribeTime((pos, dur) => this._onTimeChange(pos, dur));
    // The OS hears what plays here and can pause or skip it ("pause the music" from the
    // Assistant, the media widget). WebKit's own MPRIS player for this page appears only sometimes.
    this._controlListener = (cmd) => this._onControl(cmd);
    this.appClient?.socket?.on?.("media-playback-control", this._controlListener);
    this._reportNow();
    // Still here: the OS forgets a player it has not heard from in 60 s (a window gone without a word).
    this._heartbeat = setInterval(() => { if (this.state.currentTrack) this._reportNow({ force: true }); }, 20000);
  }

  detach() {
    clearInterval(this._heartbeat);
    this._unsubscribeState?.();
    this._unsubscribeTime?.();
    this.appClient?.socket?.off?.("media-playback-control", this._controlListener);
    this.appClient?.rpc?.("MediaPlaybackRpc.report", { appId: APP_ID, status: "none" })?.catch?.(() => {});
  }

  /** Report this app's player to the OS when its track or status changes (not every tick). */
  _reportNow({ force = false } = {}) {
    if (typeof this.appClient?.rpc !== "function") return;
    const track = this.state.currentTrack;
    const status = !track ? "none" : this.state.status === "playing" ? "playing" : this.state.status === "paused" ? "paused" : "stopped";
    const key = [status, track?.sourceUri, track?.title, track?.artist].join("|"); // a title can come after the start
    if (!force && key === this._lastReport) return;
    this._lastReport = key;
    const report = !track ? { appId: APP_ID, status: "none" } : {
      appId: APP_ID, name: "Media", status, title: track.title || "Untitled",
      // "Unknown Artist" is the library's filler, not a name to say aloud.
      ...(known(track.artist) ? { artist: track.artist } : {}), ...(known(track.album) ? { album: track.album } : {}),
      position: Math.max(0, Number(this.state.position) || 0),
      ...(Number(this.state.duration) > 0 ? { length: Number(this.state.duration) } : {}),
      volume: Math.round((this.state.muted ? 0 : Number(this.state.volume) || 0) * 100),
      canSeek: !track.isLive
    };
    this.appClient.rpc("MediaPlaybackRpc.report", report).catch?.((error) => this.log.debug?.("Playback report failed", { message: error?.message }));
  }

  async _onControl(cmd) {
    if (!cmd || cmd.appId !== APP_ID) return;
    const c = this.controller;
    try {
      if (cmd.action === "play") await c.play();
      else if (cmd.action === "pause") c.pause();
      else if (cmd.action === "toggle") await (this.state.status === "playing" ? c.pause() : c.play());
      else if (cmd.action === "stop") await c.stop();
      else if (cmd.action === "next") await c.next();
      else if (cmd.action === "previous") await c.previous();
      else if (cmd.action === "seek") await c.seekRelative(Number(cmd.seconds) || 0);
      else if (cmd.action === "volume") c.setVolume(Math.max(0, Math.min(100, Number(cmd.volume))) / 100);
    } catch (error) {
      this.log.warn("Playback control failed", { action: cmd.action, message: error?.message });
    }
    // Seek and volume change no status; report anyway so the OS can confirm.
    this._reportNow({ force: true });
  }

  _setupMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;

    try {
      ms.setActionHandler("play", () => this.controller.play());
      ms.setActionHandler("pause", () => this.controller.pause());
      ms.setActionHandler("previoustrack", () => this.controller.previous());
      ms.setActionHandler("nexttrack", () => this.controller.next());
      ms.setActionHandler("seekbackward", (details) => this.controller.seekRelative(-(details.seekOffset || 10)));
      ms.setActionHandler("seekforward", (details) => this.controller.seekRelative(details.seekOffset || 10));
      ms.setActionHandler("seekto", (details) => {
        if (details.seekTime !== undefined) this.controller.seek(details.seekTime);
      });
      ms.setActionHandler("stop", () => this.controller.stop());
    } catch (err) {
      this.log.warn("Failed to bind action handlers:", err);
    }
  }

  _onStateChange() {
    this._reportNow();
    const track = this.state.currentTrack;
    if (!track) {
      document.title = (globalThis.translationManager?.t("AppMageOS Media") ?? "AppMageOS Media");
      if ("mediaSession" in navigator) {
        navigator.mediaSession.playbackState = "none";
        navigator.mediaSession.metadata = null;
      }
      return;
    }

    const isPlaying = this.state.status === "playing";
    const prefix = isPlaying ? "▶ " : "⏸ ";
    const artistPart = track.artist ? ` - ${track.artist}` : "";
    document.title = `${prefix}${track.title}${artistPart} | Media`;

    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = isPlaying ? "playing" : (this.state.status === "paused" ? "paused" : "none");

      const artwork = [];
      if (track.artworkUri) {
        artwork.push({ src: track.artworkUri, sizes: "512x512", type: "image/png" });
      }

      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || "Untitled",
        artist: track.artist || "AppMageOS Media",
        album: track.album || "",
        artwork
      });
    }
  }

  _onTimeChange(pos, dur) {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
    const track = this.state.currentTrack;
    if (!track || track.isLive || !dur || isNaN(dur)) return;

    try {
      navigator.mediaSession.setPositionState({
        duration: Math.max(0, dur),
        playbackRate: this.state.playbackRate || 1.0,
        position: Math.max(0, Math.min(pos, dur))
      });
    } catch {}
  }
}
