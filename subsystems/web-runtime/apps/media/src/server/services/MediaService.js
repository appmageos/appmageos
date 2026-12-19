import { BaseService } from "@appmage/app-sdk/server";
import { MediaDatabase } from "./media/MediaDatabase.js";
import { RadioDirectoryService } from "./media/RadioDirectoryService.js";
import { MediaLibraryService } from "./media/MediaLibraryService.js";
import { MediaResourceService } from "./media/MediaResourceService.js";
import { MediaPlaylistService } from "./media/MediaPlaylistService.js";
import { MediaHistoryService } from "./media/MediaHistoryService.js";

export default class MediaService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.db = new MediaDatabase();
    this.radio = null;
    this.library = null;
    this.resource = null;
    this.playlists = null;
    this.history = null;
    this.audioFocusState = {
      isInterrupted: false,
      interruptionReason: null,
      wasPlayingBeforeInterruption: false
    };
  }

  async onServerStart() {
    this.log?.info?.("[MediaService] Initializing asynchronous Media Database & Subsystems...");
    await this.db.init();

    this.radio = new RadioDirectoryService(this.appServer, this.db);
    this.library = new MediaLibraryService(this.appServer, this.db);
    this.resource = new MediaResourceService(this.appServer);
    this.playlists = new MediaPlaylistService(this.appServer, this.db);
    this.history = new MediaHistoryService(this.appServer, this.db);

    // Initial background scan of default folders if library is empty
    this._scheduleInitialLibraryScan();
  }

  async onServerStop() {
    if (this.db) {
      await this.db.close();
    }
  }

  _scheduleInitialLibraryScan() {
    setTimeout(async () => {
      try {
        const songs = await this.library.getSongs({ limit: 1 });
        if (songs.length === 0) {
          this.log?.info?.("[MediaService] Library empty, initiating initial background scan...");
          await this.library.scanLibrary();
        }
      } catch (err) {
        this.log?.warn?.(`[MediaService] Initial library scan failed: ${err.message}`);
      }
    }, 5000);
  }

  // Audio Focus & Interruption coordination (e.g. for VoIP calls)
  handleInterruption(reason, isPlaying) {
    this.audioFocusState.isInterrupted = true;
    this.audioFocusState.interruptionReason = reason;
    this.audioFocusState.wasPlayingBeforeInterruption = Boolean(isPlaying);

    this.emit("media:interruption", {
      action: "pause",
      reason
    });
  }

  resumeAfterInterruption(reason) {
    const shouldResume = this.audioFocusState.isInterrupted &&
      this.audioFocusState.interruptionReason === reason &&
      this.audioFocusState.wasPlayingBeforeInterruption;

    this.audioFocusState.isInterrupted = false;
    this.audioFocusState.interruptionReason = null;
    this.audioFocusState.wasPlayingBeforeInterruption = false;

    if (shouldResume) {
      this.emit("media:interruption", {
        action: "resume",
        reason
      });
    }
    return shouldResume;
  }
}
