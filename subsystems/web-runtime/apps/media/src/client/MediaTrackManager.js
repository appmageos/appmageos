export class MediaTrackManager {
  constructor(playbackState) {
    this.state = playbackState;
  }

  selectAudioTrack(trackId) {
    this.state.activeAudioTrack = trackId;
    this.state.notifyState();
  }
}

export class MediaSubtitleManager {
  constructor(playbackState, videoBackend) {
    this.state = playbackState;
    this.videoBackend = videoBackend;
  }

  selectSubtitleTrack(trackId) {
    this.state.activeSubtitleTrack = trackId;
    const idx = trackId !== null ? parseInt(trackId, 10) : -1;
    this.videoBackend?.setSubtitleTrack(idx);
    this.state.notifyState();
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
