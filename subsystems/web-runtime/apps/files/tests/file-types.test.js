// Files labelled every .mp4 (and all audio, video, office and most other types) "Unknown File": its
// type column and icons came from two short hand-written tables, separate from the server's Open With
// table. One shared table (system-ui-server/src/client/core/FileTypes.js) now feeds all of them.
import test from "node:test";
import assert from "node:assert/strict";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import DesktopAppRegistryService from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";

globalThis.window ??= {};

// The real translator's placeholder rule ({name} and {{name}}), English.
const t = (key, params) => String(key).replace(/\{{1,2}\s*(\w+)\s*\}{1,2}/g, (m, k) => (params && k in params ? params[k] : m));

function browser() {
  const b = Object.create(FileBrowser.prototype);
  b.t = t;
  return b;
}

const COMMON = {
  "Screencast 2026-12-06.mp4": "MP4 Video", "clip.mkv": "MKV Video", "clip.webm": "WEBM Video", "clip.mov": "MOV Video",
  "song.mp3": "MP3 Audio", "song.flac": "FLAC Audio", "note.m4a": "M4A Audio", "voice.opus": "OPUS Audio",
  "photo.png": "PNG Image", "photo.jpg": "JPG Image", "photo.heic": "HEIC Image",
  "report.pdf": "PDF Document", "letter.docx": "DOCX Document", "letter.odt": "ODT Document",
  "budget.xlsx": "XLSX Spreadsheet", "data.csv": "CSV Spreadsheet", "deck.pptx": "PPTX Presentation",
  "backup.zip": "ZIP Archive", "backup.tar.gz": "TAR.GZ Archive", "pack.7z": "7Z Archive",
  "readme.md": "MD Text", "notes.txt": "TXT Text", "main.rs": "RS Source Code", "page.html": "HTML Web Page",
  "config.json": "JSON Data", "font.ttf": "TTF Font", "book.epub": "EPUB E-book", "os.iso": "ISO Disk Image",
  "subs.srt": "SRT Subtitles", "radio.m3u": "M3U Playlist"
};

test("common media, document and archive files get a real type, never 'Unknown File'", () => {
  const b = browser();
  for (const [name, label] of Object.entries(COMMON)) assert.equal(b.getFileTypeDesc(name), label, name);
  assert.equal(b.getFileTypeDesc("weird.xyz"), "XYZ File", "an unknown extension is named, not 'Unknown File'");
  assert.equal(b.getFileTypeDesc("Makefile"), "File");
});

test("icons follow the type: videos are play icons, audio music icons, office files their own", () => {
  const b = browser();
  const icon = name => b.getFileIconInfo({ name, isDir: false });
  assert.deepEqual(icon("Screencast.mp4"), { icon: "bi-file-earmark-play-fill", colorClass: "ofm-icon-video" });
  assert.deepEqual(icon("clip.mov"), { icon: "bi-file-earmark-play-fill", colorClass: "ofm-icon-video" });
  assert.deepEqual(icon("song.ogg"), { icon: "bi-file-earmark-music-fill", colorClass: "ofm-icon-audio" });
  assert.equal(icon("budget.xlsx").icon, "bi-file-earmark-spreadsheet-fill");
  assert.equal(icon("deck.pptx").icon, "bi-file-earmark-slides-fill");
  assert.equal(icon("backup.tar.gz").colorClass, "ofm-icon-archive");
  assert.deepEqual(b.getFileIconInfo({ name: "Videos", isDir: true }), { icon: "bi-folder-fill", colorClass: "ofm-icon-dir" });
});

test("the type used for labels is the one Open With routes by (one table, server and Files)", async () => {
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.identity = { getCurrentUser: () => ({ home: "/nonexistent-home" }) };
  service.appServer = { getService: async () => ({ findArchiveSegment: async () => null }) };
  const expected = {
    "/nonexistent-home/a.mp4": "video/mp4", "/nonexistent-home/a.opus": "audio/opus", "/nonexistent-home/a.heic": "image/heic",
    "/nonexistent-home/a.epub": "application/epub+zip", "/nonexistent-home/a.srt": "application/x-subrip",
    "/nonexistent-home/a.ttf": "font/ttf", "/nonexistent-home/a.iso": "application/x-iso9660-image"
  };
  for (const [file, mime] of Object.entries(expected)) assert.equal(await service.resolveMimeType(file), mime, file);
});
