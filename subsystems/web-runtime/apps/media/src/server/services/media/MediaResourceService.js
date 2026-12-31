import { vettedFetch } from "../../../../../system-ui-server/src/server/helpers/vetted-fetch.js";
import { readLimited } from "../../../../../system-ui-server/src/server/app-runtime/NetworkScope.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { MEDIA_MIME_TYPES, mediaKindOf } from "../../../client/MediaFileTypes.js";

// How long the tags may hold up the start of a file the library doesn't know; the client asks for the rest once it plays.
const TAGS_WAIT_MS = 400;
// A list is short text; an address that ends in .m3u may as well be a stream without an end.
const PLAYLIST_MAX_BYTES = 1024 * 1024;

export class MediaResourceService {
  constructor(appServer, library = null) {
    this.appServer = appServer;
    this.library = library;
  }

  resolveLocalPath(inputPath) {
    if (!inputPath) return "";
    if (inputPath.startsWith("~")) {
      return path.join(os.homedir(), inputPath.slice(1));
    }
    return path.resolve(inputPath);
  }

  /** `details`: read title, artist, cover and length to the end, however long the disk takes. */
  async resolveResource(input, { details = false } = {}) {
    if (!input) throw new Error("Resource target is required");

    // 1. If it is already a network URL
    if (input.startsWith("http://") || input.startsWith("https://")) {
      const url = new URL(input);
      const pathname = url.pathname.toLowerCase();
      const ext = path.extname(pathname);

      let kind = "audio";
      let isAdaptive = false;

      if (mediaKindOf(pathname) === "video") {
        kind = "video";
      } else if (ext === ".m3u8" || pathname.includes("/hls/")) {
        isAdaptive = true;
        kind = pathname.includes("audio") ? "audio" : "video";
      }

      return {
        sourceType: "network",
        uri: input,
        streamUrl: input,
        kind,
        isAdaptive,
        isPlaylist: ext === ".pls" || ext === ".m3u", // .m3u8 is a stream itself (HLS)
        title: path.basename(pathname, ext) || "Network Stream",
        mimeType: MEDIA_MIME_TYPES[ext] || (kind === "video" ? "video/mp4" : "audio/mpeg")
      };
    }

    // 2. Local file
    const resolvedPath = this.resolveLocalPath(input);
    const stat = await fs.stat(resolvedPath).catch(() => null);
    if (!stat) {
      throw new Error(`File not found: ${input}`);
    }

    if (!stat.isFile()) {
      throw new Error(`Path is not a regular file: ${input}`);
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const isPlaylist = mediaKindOf(resolvedPath) === "playlist";
    // Its own title, artist and album, as the library shows them; without them the file's name.
    const known = isPlaylist ? null : await this.library?.known(resolvedPath, stat).catch(() => null);
    const tags = known || (isPlaylist || !this.library ? null : await this._readTags(resolvedPath, details));
    const isVideo = (tags?.kind || mediaKindOf(resolvedPath)) === "video";

    const streamUrl = `/api/files/stream?path=${encodeURIComponent(resolvedPath)}`;

    return {
      sourceType: "local",
      uri: resolvedPath,
      streamUrl,
      kind: isVideo ? "video" : "audio",
      isPlaylist,
      title: tags?.title || path.basename(resolvedPath, ext),
      ...(tags ? { artist: tags.artist, album: tags.album, duration: tags.duration, artworkUri: tags.artworkUri || "" } : {}),
      ...(this.library && !isPlaylist && !known && !details ? { detailsLater: true } : {}),
      fileSize: stat.size,
      mimeType: MEDIA_MIME_TYPES[ext] || (isVideo ? "video/mp4" : "audio/mpeg")
    };
  }

  async _readTags(file, details) {
    const reading = this.library.describe(file, { cover: details }).catch(() => null);
    if (details) return reading;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), TAGS_WAIT_MS); });
    return Promise.race([reading, late]).finally(() => clearTimeout(timer));
  }

  /** An entry of a playlist: an address, a file:// address, a path, or a place relative to the playlist's own. */
  _entryPlace(entry, playlist) {
    if (/^https?:\/\//iu.test(entry)) return { uri: entry, sourceType: "network" };
    if (/^https?:\/\//iu.test(playlist)) {
      const url = URL.parse(entry, playlist);
      // A list from the network names addresses, never files of this computer.
      return /^https?:$/u.test(url?.protocol) ? { uri: url.href, sourceType: "network" } : { uri: "", sourceType: "network" };
    }
    if (/^file:\/\//iu.test(entry)) try { return { uri: fileURLToPath(entry), sourceType: "local" }; } catch { return { uri: entry, sourceType: "local" }; }
    if (path.isAbsolute(entry) || entry.startsWith("~")) return { uri: this.resolveLocalPath(entry), sourceType: "local" };
    return { uri: path.resolve(path.dirname(this.resolveLocalPath(playlist)), entry), sourceType: "local" };
  }

  async parsePlaylist(playlistPathOrUrl) {
    return (await this._readPlaylist(playlistPathOrUrl)).filter((item) => item.uri);
  }

  async _readPlaylist(playlistPathOrUrl) {
    let content = "", base = playlistPathOrUrl;
    if (playlistPathOrUrl.startsWith("http://") || playlistPathOrUrl.startsWith("https://")) {
      const res = await vettedFetch(playlistPathOrUrl, { signal: AbortSignal.timeout(20_000) }, { reach: "network" });
      if (!res.ok) throw new Error(`Failed to fetch playlist: HTTP ${res.status}`);
      content = (await readLimited(res, PLAYLIST_MAX_BYTES)).toString("utf8");
      base = res.url || base; // after a redirect, places beside the list are beside where it really is
    } else {
      const resolved = this.resolveLocalPath(playlistPathOrUrl);
      if ((await fs.stat(resolved)).size > PLAYLIST_MAX_BYTES) throw new Error("The playlist is too large");
      content = await fs.readFile(resolved, "utf8");
    }

    const place = (entry) => this._entryPlace(entry, base);
    const lines = content.replace(/^\uFEFF/u, "").split(/\r?\n/);
    const items = [];
    if (/^\s*\[playlist\]/iu.test(lines.find((line) => line.trim()) || "")) {
      // PLS: File1=..., Title1=..., in any order
      const entries = new Map();
      for (const line of lines) {
        const [, key, number, value] = /^\s*(File|Title)(\d+)\s*=\s*(.*?)\s*$/iu.exec(line) || [];
        if (key) entries.set(Number(number), { ...entries.get(Number(number)), [key.toLowerCase()]: value });
      }
      return [...entries].sort(([a], [b]) => a - b).filter(([, { file }]) => file).map(([, { file, title }]) => ({ ...place(file), title: title || path.basename(file) }));
    }
    let currentTitle = "";

    // Parse M3U / M3U8 format
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line.startsWith("#EXTINF:")) {
        // e.g. #EXTINF:123,Artist - Title
        const commaIdx = line.indexOf(",");
        if (commaIdx !== -1) {
          currentTitle = line.slice(commaIdx + 1).trim();
        }
      } else if (!line.startsWith("#")) {
        // URL or file path
        items.push({ ...place(line), title: currentTitle || path.basename(line) });
        currentTitle = "";
      }
    }

    return items;
  }
}
