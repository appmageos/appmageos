import { Logger } from "@appmage/app-sdk";
export class MediaSourceResolver {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor(appClient) {
    this.appClient = appClient;
  }

  async resolve(input) {
    if (!input) throw new Error("No media source provided");

    // 1. If it's already a resolved item object
    if (typeof input === "object" && input.streamUrl && input.kind) {
      return {
        id: input.id || `track_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        sourceType: input.sourceType || "local",
        sourceUri: input.sourceUri || input.uri || input.resource_path || input.streamUrl,
        streamUrl: input.streamUrl,
        title: input.title || "Untitled",
        artist: input.artist || "",
        album: input.album || "",
        artworkUri: input.artworkUri || input.artwork_uri || "",
        duration: input.duration || 0,
        kind: input.kind || "audio",
        isLive: Boolean(input.isLive),
        mimeType: input.mimeType || ""
      };
    }

    // 2. If it's a Radio station object
    if (typeof input === "object" && (input.stationuuid || input.codec)) {
      const streamUrl = input.url_resolved || input.url || "";
      return {
        id: `radio_${input.stationuuid || Date.now()}`,
        sourceType: "radio",
        sourceUri: streamUrl,
        streamUrl,
        title: input.name || "Live Radio",
        artist: `${input.country || "Internet Radio"} • ${input.codec || "MP3"} ${input.bitrate || 128}k`,
        album: input.tags || "Radio Station",
        artworkUri: input.favicon || "",
        duration: 0,
        kind: "audio",
        isLive: true,
        stationuuid: input.stationuuid,
        mimeType: "audio/mpeg"
      };
    }

    // 3. One of the person's playlists by id ("playlist:<id>"): its tracks, in order (the
    // Assistant's "media play" opens a playlist this way).
    if (typeof input === "string" && input.startsWith("playlist:")) {
      const list = await this.appClient.rpc("MediaRpc.getPlaylist", { id: input.slice("playlist:".length) });
      const items = (Array.isArray(list?.items) ? list.items : []).filter((item) => item?.sourceUri);
      if (!items.length) throw Object.assign(new Error(`The playlist ${list?.name || ""} has no tracks`.trim()), { code: "TARGET_NOT_FOUND" });
      return { isPlaylist: true, title: list.name, items };
    }

    // 4. String URI (local file path or network URL)
    const uriStr = typeof input === "string" ? input : (input.resource_path || input.sourceUri || input.source_uri || input.uri || input.path || input.streamUrl);
    if (!uriStr) throw new Error("Invalid media target URI");

    try {
      const res = await this.appClient.rpc("MediaRpc.resolveResource", { uri: uriStr });
      if (res.isPlaylist) {
        const playlistItems = await this.appClient.rpc("MediaRpc.parsePlaylist", { uri: uriStr });
        return {
          isPlaylist: true,
          title: res.title,
          items: playlistItems
        };
      }

      return {
        id: `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        sourceType: res.sourceType,
        sourceUri: res.uri,
        streamUrl: res.streamUrl,
        title: res.title,
        artist: input.artist || "Unknown Artist",
        album: input.album || "Unknown Album",
        artworkUri: input.artwork_uri || input.artworkUri || "",
        duration: input.duration || 0,
        kind: res.kind,
        isLive: false,
        mimeType: res.mimeType
      };
    } catch (err) {
      // The server answered that the file is not there: say so. The fallback below is
      // for an unreachable server; playing a missing path only failed later with a vague
      // "Resource not found" from the player.
      if (/^(File not found|Path is not a regular file)/u.test(String(err?.message || ""))) {
        throw Object.assign(new Error(err.message), { code: "TARGET_NOT_FOUND" });
      }
      this.log.warn("Remote RPC resolve fallback:", err.message);
      // Client-side fallback if RPC is offline
      const isVideo = /\.(mp4|mkv|webm|mov|avi)$/i.test(uriStr);
      const isHttp = uriStr.startsWith("http://") || uriStr.startsWith("https://");
      return {
        id: `media_fb_${Date.now()}`,
        sourceType: isHttp ? "network" : "local",
        sourceUri: uriStr,
        streamUrl: isHttp ? uriStr : `/api/files/stream?path=${encodeURIComponent(uriStr)}`,
        title: uriStr.split("/").pop() || "Media",
        artist: "Unknown Artist",
        album: "",
        artworkUri: "",
        duration: 0,
        kind: isVideo ? "video" : "audio",
        isLive: false
      };
    }
  }
}
