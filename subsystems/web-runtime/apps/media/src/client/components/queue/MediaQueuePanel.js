import { MediaContextMenu } from "../shell/MediaContextMenu.js";
import { escapeMediaText as esc, mediaText as t, nameMark } from "../../MediaSearch.js";
import { failureTitle as titleOf } from "../../PlaybackFailure.js";

export class MediaQueuePanel {
  constructor({ workspaceState, workspaceController, playbackController, queueController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.queue = queueController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-queue-view";

    this._render();
    this._bind();

    this._unsubscribeQueue = this.queue.subscribe(() => {
      this._render();
      this._bind();
    });

    this._subscribePlayback();
  }

  _formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return "0:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  _artist(item) { return item.artist === "Unknown Artist" ? t("Unknown Artist") : item.artist || ""; }

  destroy() { this._unsubscribeQueue?.(); this._unsubscribePlayback?.(); }

  _subscribePlayback() {
    this._unsubscribePlayback = this.playback.state.subscribeState(() => {
      const cur = this.playback.state.currentTrack;
      const isPlaying = this.playback.state.status === "playing";
      const currentIdx = this.queue.playingIndex;

      this.element.querySelectorAll(".media-table-row").forEach((row, idx) => {
        const isMatch = (idx === currentIdx) || (cur?.id && cur.id === row.getAttribute("data-id"));
        const numCell = row.querySelector(".media-row-num");

        if (isMatch) {
          row.classList.add("media-row-active");
          if (numCell) {
            numCell.innerHTML = `
              <span class="media-row-playing-icon" title="Playing" data-i18n-title="Playing">
                <i class="bi ${isPlaying ? "bi-soundwave" : "bi-pause-fill"}" style="color: var(--bs-primary, #6366f1); font-size: 1.1rem;"></i>
              </span>
            `;
          }
        } else {
          row.classList.remove("media-row-active");
          if (numCell) {
            numCell.innerHTML = `
              <span class="media-row-num-text">${idx + 1}</span>
              <button type="button" class="media-btn-row-play" title="Play" data-i18n-title="Play">
                <i class="bi bi-play-fill"></i>
              </button>
            `;
          }
        }
      });
    });
  }

  _render() {
    const items = this.queue.items;
    const currentIdx = this.queue.playingIndex;
    const isPlaying = this.playback.state.status === "playing";

    this.element.innerHTML = `
      <div class="media-section-header">
        <h2 class="media-section-title"><i class="bi bi-music-note-list"></i> ${esc(t("Play Queue ({count})", { count: items.length }))}</h2>
        <div class="media-queue-header-actions">
          <button type="button" class="media-btn media-btn-ghost media-btn-clear-queue" ${items.length === 0 ? "disabled" : ""}>
            <i class="bi bi-trash"></i>
            <span data-i18n="Clear Queue">Clear Queue</span>
          </button>
        </div>
      </div>

      <div class="media-queue-content">
        ${items.length === 0 ? `
          <div class="media-empty-view">
            <i class="bi bi-music-note-list"></i>
            <h3 data-i18n="Queue is empty">Queue is empty</h3>
            <p data-i18n="Add songs or radio stations to the queue to play them continuously.">Add songs or radio stations to the queue to play them continuously.</p>
          </div>
        ` : `
          <table class="media-table">
            <thead>
              <tr>
                <th style="width: 44px">#</th>
                <th data-i18n="Title">Title</th>
                <th data-i18n="Artist">Artist</th>
                <th style="width: 80px; text-align: end" data-i18n="Duration">Duration</th>
                <th style="width: 164px; text-align: end"></th>
              </tr>
            </thead>
            <tbody>
              ${items.map((item, idx) => {
                const isCurrent = idx === currentIdx;
                return `
                  <tr class="media-table-row ${isCurrent ? "media-row-active" : ""}" data-index="${idx}" data-id="${esc(item.id || "")}">
                    <td class="media-row-num">
                      ${isCurrent ? `
                        <span class="media-row-playing-icon" title="Playing" data-i18n-title="Playing">
                          <i class="bi ${isPlaying ? "bi-soundwave" : "bi-pause-fill"}" style="color: var(--bs-primary, #6366f1); font-size: 1.1rem;"></i>
                        </span>
                      ` : `
                        <span class="media-row-num-text">${idx + 1}</span>
                        <button type="button" class="media-btn-row-play" title="Play" data-i18n-title="Play">
                          <i class="bi bi-play-fill"></i>
                        </button>
                      `}
                    </td>
                    <td class="media-row-title">
                      <div class="media-truncate" title="${esc(titleOf(item))}" data-i18n-skip>${esc(titleOf(item))}</div>
                    </td>
                    <td class="media-row-artist">
                      <div class="media-truncate" title="${esc(this._artist(item))}" ${nameMark(item.artist)}>${esc(this._artist(item))}</div>
                    </td>
                    <td class="media-row-dur" style="text-align: end">${this._formatTime(item.duration)}</td>
                    <td class="media-row-actions">
                      <button type="button" class="media-btn-icon media-btn-row-menu" title="More options" data-i18n-title="More options">
                        <i class="bi bi-three-dots-vertical"></i>
                      </button>
                      <button type="button" class="media-btn-icon media-btn-queue-move" data-index="${idx}" data-to="${idx - 1}" title="Move up" data-i18n-title="Move up" ${idx === 0 ? "disabled" : ""}><i class="bi bi-arrow-up"></i></button>
                      <button type="button" class="media-btn-icon media-btn-queue-move" data-index="${idx}" data-to="${idx + 1}" title="Move down" data-i18n-title="Move down" ${idx === items.length - 1 ? "disabled" : ""}><i class="bi bi-arrow-down"></i></button>
                      <button type="button" class="media-btn-icon media-btn-queue-remove" data-index="${idx}" title="Remove from queue" data-i18n-title="Remove from queue">
                        <i class="bi bi-x-lg"></i>
                      </button>
                    </td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        `}
      </div>
    `;
  }

  _bind() {
    this.element.querySelector(".media-btn-clear-queue")?.addEventListener("click", () => {
      this.workspace.commands.execute("queue.clear").catch(error => this.playback.log.warn("Queue command failed", { message: error.message }));
    });

    this.element.querySelectorAll(".media-table-row").forEach(row => {
      // Single click on row plays the queue item
      row.addEventListener("click", (e) => {
        if (e.target.closest(".media-btn-queue-remove, .media-btn-queue-move, .media-btn-row-menu")) return;
        const idx = parseInt(row.getAttribute("data-index"), 10);
        this.workspace.commands.execute("queue.play", { index: idx, revision: this.queue.revision }).catch(error => this.playback.log.warn("Queue command failed", { message: error.message }));
      });

      // Context menu
      const menuBtn = row.querySelector(".media-btn-row-menu");
      const showMenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const idx = parseInt(row.getAttribute("data-index"), 10);
        const item = this.queue.items[idx];
        if (!item) return;

        const rect = menuBtn ? menuBtn.getBoundingClientRect() : { left: e.clientX, top: e.clientY };
        MediaContextMenu.show({
          x: rect.left || e.clientX,
          y: (rect.top || e.clientY) + 24,
          item,
          playbackController: this.playback,
          queueController: this.queue,
          workspaceController: this.workspace,
          appClient: this.appClient
        });
      };

      menuBtn?.addEventListener("click", showMenu);
      row.addEventListener("contextmenu", showMenu);
    });

    this.element.querySelectorAll(".media-btn-queue-move").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const index = Number(btn.dataset.index), to = Number(btn.dataset.to);
        this.workspace.commands.execute("queue.move", { index, to, revision: this.queue.revision })
          .then(() => this.element?.querySelectorAll(".media-table-row")[to]?.focus())
          .catch(error => this.playback.log.warn("Queue command failed", { message: error.message }));
      });
    });

    this.element.querySelectorAll(".media-btn-queue-remove").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute("data-index"), 10);
        this.workspace.commands.execute("queue.remove", { index: idx, revision: this.queue.revision }).catch(error => this.playback.log.warn("Queue command failed", { message: error.message }));
      });
    });
  }
}
