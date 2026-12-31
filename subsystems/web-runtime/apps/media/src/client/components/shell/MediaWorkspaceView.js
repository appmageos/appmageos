import { mediaText } from "../../MediaSearch.js";
import { MediaSidebar } from "./MediaSidebar.js";
import { MediaContentHost } from "./MediaContentHost.js";
import { MediaPlaybackBar } from "./MediaPlaybackBar.js";
import { MediaPlaybackNotice } from "./MediaPlaybackNotice.js";
import { LibraryFoldersDialog } from "../dialogs/LibraryFoldersDialog.js";
import { OpenNetworkStreamDialog, AddRadioStationDialog, CreatePlaylistDialog } from "../dialogs/OpenNetworkStreamDialog.js";

export class MediaWorkspaceView {
  constructor({ workspaceState, workspaceController, playbackState, playbackController, queueController, appClient, commands, onCommandError }) {
    this.workspaceState = workspaceState;
    this.workspace = workspaceController;
    this.playbackState = playbackState;
    this.playback = playbackController;
    this.queue = queueController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-workspace-root";

    this.sidebar = new MediaSidebar({
      workspaceState: this.workspaceState,
      workspaceController: this.workspace,
      appClient: this.appClient
    });

    this.contentHost = new MediaContentHost({
      workspaceState: this.workspaceState,
      workspaceController: this.workspace,
      playbackController: this.playback,
      queueController: this.queue,
      appClient: this.appClient
    });

    this.playbackBar = new MediaPlaybackBar({
      playbackState: this.playbackState,
      playbackController: this.playback,
      workspaceController: this.workspace,
      workspaceState: this.workspaceState,
      commands,
      onCommandError
    });

    this.notice = new MediaPlaybackNotice({ playbackState: this.playbackState, playbackController: this.playback });

    this.modalContainer = document.createElement("div");
    this.modalContainer.className = "media-modals-host";

    this._assemble();
    this._subscribe();
  }

  _assemble() {
    this.element.innerHTML = `
      <div class="media-layout-grid">
        <div class="media-body-container">
          <div class="media-sidebar-container" data-os-adaptive="sidebar"></div>
          <div class="media-main-container"></div>
        </div>
        <div class="media-footer-container"></div>
      </div>
    `;

    this.element.querySelector(".media-sidebar-container")?.appendChild(this.sidebar.element);
    this.element.querySelector(".media-main-container")?.appendChild(this.contentHost.element);
    this.element.querySelector(".media-footer-container")?.appendChild(this.playbackBar.element);
    this.element.querySelector(".media-footer-container")?.before(this.notice.element);
    this.element.appendChild(this.modalContainer);
  }

  _subscribe() {
    this._unsubscribeWorkspace = this.workspaceState.subscribe(() => {
      this.sidebar.update();
      this.contentHost.update();
      this._updateModals();
      this._syncVideoChrome();
    });

    this._unsubscribePlayback = this.playbackState.subscribeState(() => {
      this.playbackBar.update();
      this.notice.update();
      this.contentHost.onPlaybackStateChanged(this.playbackState);
      this._syncVideoChrome();
    });

    // The video view says when its player shows or closes.
    this._onVideoShown = () => this._syncVideoChrome();
    this.element.addEventListener("media-video-shown-change", this._onVideoShown);
    this._syncVideoChrome();
  }

  /** One set of controls: while the video player is shown its own overlay controls it, so the
   *  footer playback bar (transport and seek bar) is hidden; music and radio get it back. */
  _syncVideoChrome() {
    const shown = Boolean(this.contentHost?.currentViewInstance?.isPlayerShown?.());
    this.element.classList.toggle("media-video-shown", shown);
    return shown;
  }

  destroy() {
    this._unsubscribeWorkspace?.();
    this._unsubscribePlayback?.();
    this.element.removeEventListener("media-video-shown-change", this._onVideoShown);
    this.playbackBar.destroy();
    this.notice?.destroy();
    this.contentHost.destroy();
    this.sidebar.destroy();
  }

  _updateModals() {
    const modal = this.workspaceState.activeModal;
    // Another change of the workspace leaves an open dialog, and what was typed in it, as it is.
    if (modal === this._shownModal && this.workspaceState.modalData === this._shownModalData) return;
    this._shownModal = modal;
    this._shownModalData = this.workspaceState.modalData;
    this.modalContainer.innerHTML = "";
    if (!modal) return;

    if (modal === "media_info") {
      const panel = document.createElement("section");
      panel.className = "media-modal";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", (globalThis.translationManager?.t("Media Info") ?? "Media Info"));
      const heading = document.createElement("h2"); heading.textContent = (globalThis.translationManager?.t("Media Info") ?? "Media Info");
      const details = document.createElement("dl");
      const item = this.workspaceState.modalData || {};
      for (const key of ["title", "artist", "album", "kind", "duration", "sourceUri"]) {
        if (item[key] === undefined) continue;
        const label = document.createElement("dt"); label.textContent = mediaText({ title: "Title", artist: "Artist", album: "Album", kind: "Kind", duration: "Duration", sourceUri: "Location" }[key]);
        const value = document.createElement("dd"); value.textContent = String(item[key]);
        details.append(label, value);
      }
      const close = document.createElement("button"); close.type = "button"; close.textContent = (globalThis.translationManager?.t("Close") ?? "Close");
      close.addEventListener("click", () => this.workspace.closeModal());
      panel.append(heading, details, close); this.modalContainer.appendChild(panel);
      return;
    }

    let dialog = null;
    if (modal === "open_url") {
      dialog = new OpenNetworkStreamDialog({
        workspaceState: this.workspaceState,
        playbackController: this.playback,
        appClient: this.appClient
      });
    } else if (modal === "add_radio") {
      dialog = new AddRadioStationDialog({
        workspaceState: this.workspaceState,
        workspaceController: this.workspace,
        appClient: this.appClient
      });
    } else if (modal === "create_playlist") {
      dialog = new CreatePlaylistDialog({
        workspaceState: this.workspaceState,
        workspaceController: this.workspace,
        appClient: this.appClient
      });
    } else if (modal === "library_folders") {
      dialog = new LibraryFoldersDialog({ workspaceState: this.workspaceState, workspaceController: this.workspace, appClient: this.appClient });
    }

    if (dialog?.element) {
      this.modalContainer.appendChild(dialog.element);
    }
  }
}
