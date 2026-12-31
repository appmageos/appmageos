export class MediaTrackManager {
  constructor(playbackState) {
    this.state = playbackState;
  }

  selectAudioTrack(trackId) {
    this.state.activeAudioTrack = trackId;
    this.state.notifyState();
  }
}

/**
 * The subtitles of the film that plays: those inside it and the files beside it, off until one is chosen. Within a
 * session the choice goes on to the next film, in the same language.
 */
export class MediaSubtitleManager {
  constructor(playbackState, videoBackend, appClient) {
    this.state = playbackState;
    this.videoBackend = videoBackend;
    this.appClient = appClient;
    this.files = [];
    this.inside = [];
    this.wanted = null; // the language of the last choice ("" when it is not known); null: off
    this.chosen = false; // for this film
    this._film = 0;
  }

  /** Another film: its files are looked for, and the choice made before is used again. */
  async open(track) {
    const film = ++this._film;
    this.files = [];
    this.inside = [];
    this.chosen = false;
    this._last = null;
    this.videoBackend?.clearSubtitles();
    if (track?.kind !== "video" || !track.sourceUri?.startsWith("/") || !this.appClient?.rpc) return;
    const files = await this.appClient.rpc("MediaRpc.listSubtitles", { uri: track.sourceUri }).catch(() => []);
    if (film !== this._film) return;
    this.files = (files || []).map((file, index) => ({ id: `file-${index}`, language: file.language, label: file.label, path: file.path, kind: "subtitles" }));
    this.publish();
  }

  /** The tracks the player found inside the film. */
  found(tracks) { this.inside = tracks; this.publish(); }

  publish() {
    const tracks = [...this.files.map(({ path, ...track }) => ({ ...track, file: path.split("/").pop() })), ...this.inside];
    const active = tracks.some((track) => track.id === this.state.activeSubtitleTrack) ? this.state.activeSubtitleTrack : null;
    this.state.setTracks({ audioTracks: this.state.audioTracks, activeAudio: this.state.activeAudioTrack, subtitleTracks: tracks, activeSubtitle: active });
    if (active || this.chosen || this.wanted === null) return;
    const again = tracks.find((track) => (track.language || "") === this.wanted);
    if (again) void this.selectSubtitleTrack(again.id).catch(() => {});
  }

  /** Shows a track, or none (null). A file that cannot be read is refused, and what was shown stays. */
  async selectSubtitleTrack(trackId) {
    const film = this._film;
    const track = this.state.subtitleTracks.find((entry) => entry.id === trackId) || null;
    this.chosen = true;
    const file = this.files.find((entry) => entry.id === trackId);
    if (file && !this.videoBackend.hasSubtitleFile(file.id)) {
      const { vtt } = await this.appClient.rpc("MediaRpc.readSubtitle", { uri: file.path });
      if (film !== this._film) return;
      this.videoBackend.addSubtitleFile(file, vtt);
    }
    this.wanted = track ? track.language || "" : null;
    this.state.activeSubtitleTrack = track?.id ?? null;
    this.videoBackend?.showSubtitles(this.state.activeSubtitleTrack);
    this.state.notifyState();
  }

  /** On or off: on shows what was shown last, else the first track. */
  async toggle() {
    const { subtitleTracks, activeSubtitleTrack } = this.state;
    if (activeSubtitleTrack) this._last = activeSubtitleTrack;
    const on = subtitleTracks.find((track) => track.id === this._last) || subtitleTracks[0];
    await this.selectSubtitleTrack(activeSubtitleTrack ? null : on?.id ?? null);
  }

  /** A subtitle file from another place, shown at once. */
  async addFile(path) {
    const known = this.files.find((file) => file.path === path);
    const file = known || { id: `file-${this.files.length}`, path, language: "", label: path.split("/").pop(), kind: "subtitles" };
    if (!known) { this.chosen = true; this.files.push(file); this.publish(); }
    try { await this.selectSubtitleTrack(file.id); }
    catch (error) {
      if (!known) { this.files = this.files.filter((entry) => entry !== file); this.publish(); }
      throw error;
    }
  }
}

export class MediaBufferingController {
  constructor(playbackState) {
    this.state = playbackState;
    this.stallCount = 0;
    this.lastStallTime = 0;
  }

  handleStall() {
    const now = Date.now();
    if (now - this.lastStallTime < 5000) {
      this.stallCount++;
    } else {
      this.stallCount = 1;
    }
    this.lastStallTime = now;
    this.state.setStatus("stalled");
  }

  handleRecovery() {
    this.stallCount = 0;
    this.state.setStatus("playing");
  }
}
