import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";

export class MediaApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.mediaState = {
      status: "idle",
      title: "",
      artist: "",
      artworkUri: "",
      isLive: false,
      volume: 1,
      muted: false
    };
    this.channel = null;
    this._initChannel();
  }

  _initChannel() {
    const socket = this.panel?.appClient?.socket || this.appClient?.socket;
    if (socket) {
      socket.on("media-state-changed", (data) => {
        if (!data) return;
        this.mediaState = {
          ...this.mediaState,
          status: data.status,
          title: data.track?.title || "",
          artist: data.track?.artist || data.track?.album || "",
          artworkUri: data.track?.artworkUri || "",
          isLive: Boolean(data.track?.isLive || data.track?.sourceType === "radio"),
          volume: data.volume ?? 1
        };
        this.updateUi();
      });
    }

    const rpc = this.panel?.appClient?.rpc || this.appClient?.rpc;
    if (rpc) {
      rpc("AudioEngineRpc.getPlaybackState").then((data) => {
        if (data && data.track) {
          this.mediaState = {
            ...this.mediaState,
            status: data.status,
            title: data.track?.title || "",
            artist: data.track?.artist || data.track?.album || "",
            artworkUri: data.track?.artworkUri || "",
            isLive: Boolean(data.track?.isLive || data.track?.sourceType === "radio"),
            volume: data.volume ?? 1
          };
          this.updateUi();
        }
      }).catch(() => {});
    }

    try {
      this.channel = new BroadcastChannel("appmage_media_bus");
      this.channel.onmessage = (e) => {
        const { type, ...data } = e.data || {};
        if (type === "state") {
          this.mediaState = { ...this.mediaState, ...data };
          this.updateUi();
        }
      };
      this.channel.postMessage({ type: "cmd:query_state" });
    } catch (e) {
      this.log.warn("BroadcastChannel not available:", e);
    }
  }

  async render() {
    this.element = this.el("div", "os-panel-media-applet");
    this.element.style.display = "flex";
    this.element.style.alignItems = "center";
    this.element.style.gap = "6px";
    this.element.style.padding = "0 8px";
    this.element.style.height = "100%";
    this.element.style.userSelect = "none";

    this.updateUi();
    return this.element;
  }

  updateUi() {
    if (!this.element) return;

    const isPlaying = this.mediaState.status === "playing" || this.mediaState.status === "loading";
    const hasMedia = Boolean(this.mediaState.title);

    if (!hasMedia && this.mediaState.status === "idle") {
      this.element.style.display = "none";
      return;
    }

    this.element.style.display = "flex";
    const playIcon = isPlaying ? "bi-pause-fill" : "bi-play-fill";
    const title = this.mediaState.title || "AppMageOS Media";
    const artist = this.mediaState.artist ? ` • ${this.mediaState.artist}` : "";

    this.element.innerHTML = `
      <div class="os-media-pill" style="display: flex; align-items: center; gap: 6px; background: color-mix(in srgb, var(--os-text-primary) 8%, transparent); padding: 2px 8px; border-radius: var(--os-radius-md); font-size: var(--os-text-2xs); cursor: pointer; border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent); max-width: 220px; backdrop-filter: blur(8px);" title="${escapeHtml(title)}${escapeHtml(artist)} (Click to open Media Player)">
        <i class="bi ${isPlaying ? "bi-soundwave" : "bi-music-note-beamed"}" style="color: ${isPlaying ? "#38bdf8" : "inherit"}; font-size: var(--os-text-sm);"></i>
        <span class="os-media-ticker" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 130px; font-weight: 500;">${escapeHtml(title)}</span>
        <button type="button" class="os-media-btn-toggle" style="background: none; border: none; color: inherit; cursor: pointer; padding: 0 2px; font-size: var(--os-text-base);" title="Play / Pause" data-i18n-title="Play / Pause">
          <i class="bi ${playIcon}"></i>
        </button>
        <button type="button" class="os-media-btn-next" style="background: none; border: none; color: inherit; cursor: pointer; padding: 0 2px; font-size: var(--os-text-xs);" title="Next Track" data-i18n-title="Next Track">
          <i class="bi bi-skip-end-fill"></i>
        </button>
      </div>
    `;

    this.element.querySelector(".os-media-pill")?.addEventListener("click", (e) => {
      if (e.target.closest(".os-media-btn-toggle, .os-media-btn-next")) return;
      this._openOrFocusMediaApp();
    });

    this.element.querySelector(".os-media-btn-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._control("toggle");
    });

    this.element.querySelector(".os-media-btn-next")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._control("next");
    });
  }

  /** The pill shows the Media app's player, so its buttons act on that one. */
  async _control(action) {
    const rpc = this.panel?.appClient?.rpc || this.appClient?.rpc;
    try {
      const result = await rpc?.("MediaPlaybackRpc.control", { action, player: "org.appmage.Media" });
      if (result && !result.ok) this.log.info("Media control had no effect", { action, code: result.code });
    } catch (error) { this.log.warn("Media control failed", { action, error: error?.message }); }
  }

  async _openOrFocusMediaApp() {
    try {
      if (this.panel?.appClient?.rpc) {
        await this.panel.appClient.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Media" });
      }
    } catch (e) {
      this.log.warn("Launch error:", e);
    }
  }

  destroy() {
    this.channel?.close();
  }
}
