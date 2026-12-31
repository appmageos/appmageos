import { Logger } from "@appmage/app-sdk";
import { mediaKindOf } from "./MediaFileTypes.js";
const NOT_THERE = /^(File not found|Path is not a regular file)/u;

export class MediaSourceResolver {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor(appClient) {
    this.appClient = appClient;
  }

  /** Whether the server says that the local file is not there. Not knowing is no. */
  async isMissing(uri) {
    if (!uri) return false;
    return Promise.resolve(this.appClient?.rpc?.("MediaRpc.resolveResource", { uri })).then(() => false, error => NOT_THERE.test(String(error?.message || "")));
  }

  /** Title, artist, album, cover and length of a file that began to play without them; what is already known stays. */
  async details(track) {
    const res = await this.appClient.rpc("MediaRpc.resolveResource", { uri: track.sourceUri, details: true });
    const filler = (value) => !value || /^unknown (artist|album)$/iu.test(value);
    return {
      title: res.title || track.title,
      artist: filler(track.artist) ? res.artist || track.artist : track.artist,
      album: filler(track.album) ? res.album || track.album : track.album,
      artworkUri: track.artworkUri || res.artworkUri || "",
      duration: track.duration || res.duration || 0
    };
  }

  /** The entries of a playlist file. Each is marked, because a list in a list is never opened as a list: two may name each other. */
  async _entriesOf(uri) {
    const entries = await this.appClient.rpc("MediaRpc.parsePlaylist", { uri });
    if (!entries?.length) throw Object.assign(new Error("The playlist is empty"), { code: "PLAYLIST_EMPTY" });
    return entries.map((entry) => ({ ...entry, fromPlaylist: true }));
  }

  /** Many stations give the address of a small list (.pls, .m3u) that names the stream. */
  async _streamOf(url) {
    if (!/^https?:.*\.(?:pls|m3u)(?:[?#]|$)/iu.test(url)) return url;
    const [first] = await this.appClient.rpc("MediaRpc.parsePlaylist", { uri: url }) || [];
    if (!first?.uri) throw new Error("The station's list names no stream");
    return first.uri;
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
      const sourceUri = input.url_resolved || input.url || "";
      const streamUrl = await this._streamOf(sourceUri);
      return {
        id: `radio_${input.stationuuid || Date.now()}`,
        sourceType: "radio",
        sourceUri,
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
      if (!items.length) throw Object.assign(new Error(`The playlist ${list?.name || ""} has no tracks`.trim()), { code: "PLAYLIST_EMPTY" });
      return { isPlaylist: true, title: list.name, items };
    }

    // 4. String URI (local file path or network URL)
    const uriStr = typeof input === "string" ? input : (input.resource_path || input.sourceUri || input.source_uri || input.uri || input.path || input.streamUrl);
    if (!uriStr) throw new Error("Invalid media target URI");

    try {
      const res = await this.appClient.rpc("MediaRpc.resolveResource", { uri: uriStr });
      if (res.isPlaylist) {
        if (!input.fromPlaylist) return { isPlaylist: true, title: res.title, items: await this._entriesOf(uriStr) };
        // Lists of stations name each station's own small list: its stream plays.
        const [stream] = res.sourceType === "network" ? await this._entriesOf(uriStr) : [];
        if (!stream || stream.sourceType !== "network" || /\.(?:pls|m3u)(?:[?#]|$)/iu.test(stream.uri)) throw Object.assign(new Error("A playlist in a playlist can't be played"), { code: "PLAYLIST_NESTED" });
        res.streamUrl = stream.uri;
      }

      return {
        id: `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        sourceType: res.sourceType,
        sourceUri: res.uri,
        streamUrl: res.streamUrl,
        title: (res.sourceType === "network" && input.title) || res.title, // a stream's address says little about it
        artist: input.artist || res.artist || "Unknown Artist",
        album: input.album || res.album || "Unknown Album",
        artworkUri: input.artwork_uri || input.artworkUri || res.artworkUri || "",
        duration: input.duration || res.duration || 0,
        kind: res.kind,
        isLive: false,
        mimeType: res.mimeType,
        ...(res.detailsLater ? { detailsLater: true } : {})
      };
    } catch (err) {
      // The server answered that the file is not there: say so. The fallback below is
      // for an unreachable server; playing a missing path only failed later with a vague
      // "Resource not found" from the player.
      if (NOT_THERE.test(String(err?.message || ""))) {
        throw Object.assign(new Error(err.message), { code: "TARGET_NOT_FOUND" });
      }
      if (/^PLAYLIST_/u.test(err?.code || "")) throw err;
      this.log.warn("Remote RPC resolve fallback:", err.message);
      // Client-side fallback if RPC is offline
      const isVideo = mediaKindOf(uriStr) === "video";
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
