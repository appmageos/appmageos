// The files Media knows, in one place: the library scan, opening a file and the Open dialog.
const AUDIO = {
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".m4b": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac", ".wav": "audio/wav",
  ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/opus", ".wma": "audio/x-ms-wma", ".aif": "audio/x-aiff", ".aiff": "audio/x-aiff"
};
const VIDEO = {
  ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mkv": "video/x-matroska", ".webm": "video/webm", ".mov": "video/quicktime", ".avi": "video/x-msvideo",
  ".ogv": "video/ogg", ".mpg": "video/mpeg", ".mpeg": "video/mpeg", ".ts": "video/mp2t", ".m2ts": "video/mp2t", ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv", ".3gp": "video/3gpp"
};
const PLAYLIST = { ".m3u": "application/x-mpegurl", ".m3u8": "application/vnd.apple.mpegurl", ".pls": "audio/x-scpls" };

export const MEDIA_MIME_TYPES = Object.freeze({ ...AUDIO, ...VIDEO, ...PLAYLIST });
/** Subtitle files the player reads. */
export const SUBTITLE_EXTENSIONS = Object.freeze([".srt", ".vtt"]);
export const OPEN_EXTENSIONS = Object.freeze(Object.keys(MEDIA_MIME_TYPES));

/** "audio", "video", "playlist" or null, by the file's ending (".MP3" is ".mp3"). */
export function mediaKindOf(name) {
  const extension = /\.[^./\\]+$/u.exec(String(name || ""))?.[0].toLowerCase() || "";
  return Object.hasOwn(AUDIO, extension) ? "audio" : Object.hasOwn(VIDEO, extension) ? "video" : Object.hasOwn(PLAYLIST, extension) ? "playlist" : null;
}
