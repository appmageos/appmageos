import { vettedFetch } from "../../../../../system-ui-server/src/server/helpers/vetted-fetch.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const MIME_MAP = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".m3u": "application/x-mpegurl",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".pls": "audio/x-scpls"
};

export class MediaResourceService {
  constructor(appServer) {
    this.appServer = appServer;
  }

  resolveLocalPath(inputPath) {
    if (!inputPath) return "";
    if (inputPath.startsWith("~")) {
      return path.join(os.homedir(), inputPath.slice(1));
    }
    return path.resolve(inputPath);
  }

  async resolveResource(input) {
    if (!input) throw new Error("Resource target is required");

    // 1. If it is already a network URL
    if (input.startsWith("http://") || input.startsWith("https://")) {
      const url = new URL(input);
      const pathname = url.pathname.toLowerCase();
      const ext = path.extname(pathname);

      let kind = "audio";
      let isAdaptive = false;

      if ([".mp4", ".mkv", ".webm", ".mov", ".avi"].includes(ext)) {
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
        title: path.basename(pathname, ext) || "Network Stream",
        mimeType: MIME_MAP[ext] || (kind === "video" ? "video/mp4" : "audio/mpeg")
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
    const isVideo = [".mp4", ".mkv", ".webm", ".mov", ".avi", ".ogv"].includes(ext);
    const isPlaylist = [".m3u", ".m3u8", ".pls"].includes(ext);

    const streamUrl = `/api/files/stream?path=${encodeURIComponent(resolvedPath)}`;

    return {
      sourceType: "local",
      uri: resolvedPath,
      streamUrl,
      kind: isVideo ? "video" : "audio",
      isPlaylist,
      title: path.basename(resolvedPath, ext),
      fileSize: stat.size,
      mimeType: MIME_MAP[ext] || (isVideo ? "video/mp4" : "audio/mpeg")
    };
  }

  async parsePlaylist(playlistPathOrUrl) {
    let content = "";
    if (playlistPathOrUrl.startsWith("http://") || playlistPathOrUrl.startsWith("https://")) {
      const res = await vettedFetch(playlistPathOrUrl, { signal: AbortSignal.timeout(20_000) }, { reach: "network" });
      if (!res.ok) throw new Error(`Failed to fetch playlist: HTTP ${res.status}`);
      content = await res.text();
    } else {
      const resolved = this.resolveLocalPath(playlistPathOrUrl);
      content = await fs.readFile(resolved, "utf8");
    }

    const lines = content.split(/\r?\n/);
    const items = [];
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
        items.push({
          uri: line,
          title: currentTitle || path.basename(line),
          sourceType: line.startsWith("http") ? "network" : "local"
        });
        currentTitle = "";
      }
    }

    return items;
  }
}
