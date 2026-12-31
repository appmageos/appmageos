// FileTypes -- the one table of file types by extension: MIME type, kind and display label. Shared by
// the Files app (type column, icons, preview icons) and the server's Open With routing
// (DesktopAppRegistryService.getMimeType), so a type known in one place is known everywhere.
// Pure data and functions: no DOM, no I/O. Served to pages at /core/FileTypes.js and exported by the
// app SDK as `fileTypes`.

/** Kinds: each has a translatable label pattern ("{format}" is the upper-case extension) and an icon. */
export const KINDS = Object.freeze({
  image: { label: "{format} Image", icon: "bi-file-earmark-image-fill", colorClass: "ofm-icon-image" },
  video: { label: "{format} Video", icon: "bi-file-earmark-play-fill", colorClass: "ofm-icon-video" },
  audio: { label: "{format} Audio", icon: "bi-file-earmark-music-fill", colorClass: "ofm-icon-audio" },
  playlist: { label: "{format} Playlist", icon: "bi-music-note-list", colorClass: "ofm-icon-audio" },
  subtitles: { label: "{format} Subtitles", icon: "bi-badge-cc-fill", colorClass: "ofm-icon-video" },
  archive: { label: "{format} Archive", icon: "bi-file-earmark-zip-fill", colorClass: "ofm-icon-archive" },
  pdf: { label: "{format} Document", icon: "bi-file-earmark-pdf-fill", colorClass: "ofm-icon-pdf" },
  document: { label: "{format} Document", icon: "bi-file-earmark-richtext-fill", colorClass: "ofm-icon-file" },
  spreadsheet: { label: "{format} Spreadsheet", icon: "bi-file-earmark-spreadsheet-fill", colorClass: "ofm-icon-file" },
  presentation: { label: "{format} Presentation", icon: "bi-file-earmark-slides-fill", colorClass: "ofm-icon-file" },
  ebook: { label: "{format} E-book", icon: "bi-book-fill", colorClass: "ofm-icon-file" },
  text: { label: "{format} Text", icon: "bi-file-earmark-text-fill", colorClass: "ofm-icon-file" },
  code: { label: "{format} Source Code", icon: "bi-file-earmark-code-fill", colorClass: "ofm-icon-code" },
  web: { label: "{format} Web Page", icon: "bi-file-earmark-code-fill", colorClass: "ofm-icon-code" },
  data: { label: "{format} Data", icon: "bi-file-earmark-binary-fill", colorClass: "ofm-icon-code" },
  font: { label: "{format} Font", icon: "bi-file-earmark-font-fill", colorClass: "ofm-icon-file" },
  diskimage: { label: "{format} Disk Image", icon: "bi-device-hdd-fill", colorClass: "ofm-icon-archive" },
  package: { label: "{format} Package", icon: "bi-box-seam-fill", colorClass: "ofm-icon-archive" },
  drawing: { label: "{format} Drawing", icon: "bi-easel-fill", colorClass: "ofm-icon-image" },
  other: { label: "{format} File", icon: "bi-file-earmark-fill", colorClass: "ofm-icon-file" }
});

/** Label for a file with no extension at all. */
export const NO_EXTENSION_LABEL = "File";

// extension -> [mime, kind]
const TYPES = {
  // images
  png: ["image/png", "image"], jpg: ["image/jpeg", "image"], jpeg: ["image/jpeg", "image"],
  gif: ["image/gif", "image"], webp: ["image/webp", "image"], svg: ["image/svg+xml", "image"],
  bmp: ["image/bmp", "image"], ico: ["image/vnd.microsoft.icon", "image"], tif: ["image/tiff", "image"],
  tiff: ["image/tiff", "image"], avif: ["image/avif", "image"], heic: ["image/heic", "image"],
  heif: ["image/heif", "image"], jxl: ["image/jxl", "image"], psd: ["image/vnd.adobe.photoshop", "image"],
  xcf: ["image/x-xcf", "image"], raw: ["image/x-dcraw", "image"], cr2: ["image/x-canon-cr2", "image"],
  nef: ["image/x-nikon-nef", "image"], dng: ["image/x-adobe-dng", "image"],
  // video
  mp4: ["video/mp4", "video"], m4v: ["video/x-m4v", "video"], mkv: ["video/x-matroska", "video"],
  webm: ["video/webm", "video"], mov: ["video/quicktime", "video"], avi: ["video/x-msvideo", "video"],
  ogv: ["video/ogg", "video"], wmv: ["video/x-ms-wmv", "video"], flv: ["video/x-flv", "video"],
  mpg: ["video/mpeg", "video"], mpeg: ["video/mpeg", "video"], "3gp": ["video/3gpp", "video"],
  mts: ["video/mp2t", "video"], m2ts: ["video/mp2t", "video"],
  // audio
  mp3: ["audio/mpeg", "audio"], m4a: ["audio/mp4", "audio"], aac: ["audio/aac", "audio"],
  flac: ["audio/flac", "audio"], wav: ["audio/wav", "audio"], ogg: ["audio/ogg", "audio"],
  oga: ["audio/ogg", "audio"], opus: ["audio/opus", "audio"], wma: ["audio/x-ms-wma", "audio"],
  aiff: ["audio/aiff", "audio"], mid: ["audio/midi", "audio"], midi: ["audio/midi", "audio"],
  // playlists and subtitles
  m3u: ["application/x-mpegurl", "playlist"], m3u8: ["application/vnd.apple.mpegurl", "playlist"],
  pls: ["audio/x-scpls", "playlist"], srt: ["application/x-subrip", "subtitles"],
  vtt: ["text/vtt", "subtitles"], ass: ["text/x-ssa", "subtitles"],
  // archives
  zip: ["application/zip", "archive"], tar: ["application/x-tar", "archive"], gz: ["application/gzip", "archive"],
  tgz: ["application/x-compressed-tar", "archive"], xz: ["application/x-xz", "archive"],
  bz2: ["application/x-bzip2", "archive"], zst: ["application/zstd", "archive"], "7z": ["application/x-7z-compressed", "archive"],
  jar: ["application/java-archive", "archive"], cab: ["application/vnd.ms-cab-compressed", "archive"], lzma: ["application/x-lzma", "archive"],
  rar: ["application/vnd.rar", "archive"], lz4: ["application/x-lz4", "archive"],
  // documents
  pdf: ["application/pdf", "pdf"], doc: ["application/msword", "document"],
  docm: ["application/vnd.ms-word.document.macroenabled.12", "document"], dotx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.template", "document"],
  dotm: ["application/vnd.ms-word.template.macroenabled.12", "document"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document"],
  odt: ["application/vnd.oasis.opendocument.text", "document"], rtf: ["application/rtf", "document"],
  xls: ["application/vnd.ms-excel", "spreadsheet"],
  xlsm: ["application/vnd.ms-excel.sheet.macroenabled.12", "spreadsheet"], xltx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.template", "spreadsheet"],
  xlsb: ["application/vnd.ms-excel.sheet.binary.macroenabled.12", "spreadsheet"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "spreadsheet"],
  ods: ["application/vnd.oasis.opendocument.spreadsheet", "spreadsheet"], csv: ["text/csv", "spreadsheet"],
  tsv: ["text/tab-separated-values", "spreadsheet"], ppt: ["application/vnd.ms-powerpoint", "presentation"],
  pptm: ["application/vnd.ms-powerpoint.presentation.macroenabled.12", "presentation"], potx: ["application/vnd.openxmlformats-officedocument.presentationml.template", "presentation"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "presentation"],
  odp: ["application/vnd.oasis.opendocument.presentation", "presentation"],
  epub: ["application/epub+zip", "ebook"], mobi: ["application/x-mobipocket-ebook", "ebook"],
  // text
  txt: ["text/plain", "text"], eml: ["message/rfc822", "text"], md: ["text/markdown", "text"], markdown: ["text/markdown", "text"],
  log: ["text/x-log", "text"], ini: ["text/plain", "text"], conf: ["text/plain", "text"], cfg: ["text/plain", "text"],
  rst: ["text/x-rst", "text"], tex: ["text/x-tex", "text"], diff: ["text/x-patch", "text"], patch: ["text/x-patch", "text"],
  properties: ["text/x-java-properties", "text"], desktop: ["application/x-desktop", "text"],
  service: ["text/x-systemd-unit", "text"], socket: ["text/x-systemd-unit", "text"], timer: ["text/x-systemd-unit", "text"],
  mount: ["text/x-systemd-unit", "text"], target: ["text/x-systemd-unit", "text"], path: ["text/x-systemd-unit", "text"],
  network: ["text/x-systemd-unit", "text"], netdev: ["text/x-systemd-unit", "text"],
  // web
  html: ["text/html", "web"], htm: ["text/html", "web"], mhtml: ["application/x-mimearchive", "web"], mht: ["application/x-mimearchive", "web"], css: ["text/css", "code"],
  // code
  js: ["application/javascript", "code"], mjs: ["application/javascript", "code"], cjs: ["application/javascript", "code"],
  ts: ["text/plain", "code"], jsx: ["text/jsx", "code"], tsx: ["text/tsx", "code"], rs: ["text/x-rust", "code"], py: ["text/x-python", "code"],
  sh: ["text/x-shellscript", "code"], bash: ["text/x-shellscript", "code"], zsh: ["text/x-shellscript", "code"],
  c: ["text/x-c", "code"], h: ["text/x-c", "code"], cpp: ["text/x-c++", "code"], hpp: ["text/x-c++", "code"],
  java: ["text/x-java", "code"], go: ["text/x-go", "code"], rb: ["text/x-ruby", "code"], php: ["application/x-php", "code"],
  pl: ["application/x-perl", "code"], cs: ["text/x-csharp", "code"], scss: ["text/x-scss", "code"], vue: ["text/plain", "code"],
  swift: ["text/x-swift", "code"], kt: ["text/x-kotlin", "code"], lua: ["text/x-lua", "code"], sql: ["application/sql", "code"],
  // data
  json: ["application/json", "data"], xml: ["application/xml", "data"], yml: ["application/yaml", "data"],
  yaml: ["application/yaml", "data"], toml: ["application/toml", "data"], env: ["text/plain", "data"],
  jsonl: ["application/jsonl", "data"], ndjson: ["application/jsonl", "data"], json5: ["application/json5", "data"],
  db: ["application/vnd.sqlite3", "data"], sqlite: ["application/vnd.sqlite3", "data"],
  // fonts
  ttf: ["font/ttf", "font"], otf: ["font/otf", "font"], woff: ["font/woff", "font"], woff2: ["font/woff2", "font"],
  // disk images and packages
  iso: ["application/x-iso9660-image", "diskimage"], img: ["application/x-raw-disk-image", "diskimage"],
  qcow2: ["application/x-qemu-disk", "diskimage"], vmdk: ["application/x-vmdk", "diskimage"],
  deb: ["application/vnd.debian.binary-package", "package"], rpm: ["application/x-rpm", "package"],
  apk: ["application/vnd.android.package-archive", "package"], flatpak: ["application/vnd.flatpak", "package"],
  appimage: ["application/vnd.appimage", "package"], exe: ["application/x-msdownload", "package"],
  msi: ["application/x-msi", "package"],
  // drawings
  excalidraw: ["application/vnd.excalidraw+json", "drawing"]
};

/** Multi-part extensions checked before the last part (".tar.gz" is one archive, not a "GZ" file). */
const COMPOUND = { "tar.gz": "tgz", "tar.xz": "xz", "tar.bz2": "bz2", "tar.zst": "zst" };

/** The extension that decides the type: lower-case, without the dot; "" when there is none. */
export function extensionOf(name) {
  const base = String(name || "").split("/").pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  for (const compound of Object.keys(COMPOUND)) if (base.endsWith(`.${compound}`)) return compound;
  return base.slice(dot + 1);
}

/**
 * The type of a file by name: { ext, mime, kind, label, params, icon, colorClass }. `label` is the
 * untranslated pattern and `params` its values, so a page shows `t(label, params)`; `labelText`
 * is the English text. Unknown extensions are kind "other" ("XYZ File"), never "Unknown File".
 */
export function fileType(name) {
  const ext = extensionOf(name);
  const key = COMPOUND[ext] || ext;
  const known = TYPES[key];
  const kind = known ? known[1] : "other";
  const meta = KINDS[kind];
  if (!ext) return { ext: "", mime: null, kind, label: NO_EXTENSION_LABEL, params: null, labelText: NO_EXTENSION_LABEL, icon: meta.icon, colorClass: meta.colorClass };
  const params = { format: ext.toUpperCase() };
  return { ext, mime: known ? known[0] : null, kind, label: meta.label, params, labelText: meta.label.replace("{format}", params.format), icon: meta.icon, colorClass: meta.colorClass };
}

/** MIME type for a file name, or null when the extension is not known (callers may then sniff). */
// Which files can have a small preview (specs/picture-previews.md).
const PREVIEW_PICTURES = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff"]);
const PREVIEW_VIDEOS = new Set(["mp4", "m4v", "mkv", "webm", "mov", "avi", "ogv", "wmv", "flv", "mpg", "mpeg", "3gp", "mts", "m2ts"]);

/** "picture", "video" or null. */
export function previewKind(name) {
  const ending = /\.([^./]+)$/u.exec(String(name))?.[1].toLowerCase();
  return PREVIEW_PICTURES.has(ending) ? "picture" : PREVIEW_VIDEOS.has(ending) ? "video" : null;
}

export function mimeTypeFor(name) {
  return fileType(name).mime;
}

/** May a file with this name hold plain text? Yes for text types, for an ending nobody knows and for no ending;
 * no for a name that belongs to another kind of file (a picture, an archive, an Office document). */
export function isTextName(name) {
  const mime = mimeTypeFor(name);
  return !mime || isTextMime(mime);
}

/** The whole table (extension -> MIME), for callers that index it, e.g. Open With routing. */
export function mimeTable() {
  return Object.fromEntries(Object.entries(TYPES).map(([ext, [mime]]) => [ext, mime]));
}

// --- MIME lineage: a type and every type it is a kind of ----------------------------------------
// Apps declare the types they open; a file's own type is often more specific (text/x-log, application/yaml,
// text/x-systemd-unit). Like shared-mime-info's sub-class-of, a type also matches the apps that open its parents,
// so every text-like file reaches the Text Editor through text/plain (2026-12-17: a .log offered no app at all,
// and "Always use" for it was refused). The table below is the subset the OS relies on; the server adds the
// system database (/usr/share/mime/subclasses and aliases) on top when it is present.

/** Other names of the same type -> the canonical name. */
export const MIME_ALIASES = Object.freeze({
  "application/x-yaml": "application/yaml", "text/yaml": "application/yaml", "text/x-yaml": "application/yaml",
  "application/x-toml": "application/toml", "text/x-toml": "application/toml",
  "text/xml": "application/xml", "application/x-xml": "application/xml",
  "text/javascript": "application/javascript", "application/x-javascript": "application/javascript", "text/jscript": "application/javascript",
  "text/x-sh": "application/x-shellscript", "application/x-sh": "application/x-shellscript", "text/x-shellscript": "application/x-shellscript",
  "text/x-markdown": "text/markdown", "application/x-ndjson": "application/jsonl", "application/x-sql": "application/sql",
  "text/x-python3": "text/x-python", "application/x-python": "text/x-python",
  "audio/x-wav": "audio/wav", "audio/vnd.wave": "audio/wav", "audio/x-flac": "audio/flac", "audio/x-aiff": "audio/aiff",
  "image/jpg": "image/jpeg", "image/x-icon": "image/vnd.microsoft.icon",
  "application/x-pdf": "application/pdf", "application/x-zip-compressed": "application/zip", "application/x-gzip": "application/gzip",
  "application/x-rar": "application/vnd.rar", "application/x-rar-compressed": "application/vnd.rar",
  "text/x-vcard": "text/vcard", "text/directory": "text/vcard"
});

/** Explicit parents (sub-class-of). Any text/* type is also a kind of text/plain; +xml/+json/+yaml suffixes add theirs. */
export const MIME_PARENTS = Object.freeze({
  "application/json": ["application/javascript"], "application/json5": ["application/json"], "application/jsonl": ["application/json"],
  "application/javascript": ["text/plain"], "application/xml": ["text/plain"], "application/yaml": ["text/plain"],
  "application/toml": ["text/plain"], "application/sql": ["text/plain"], "application/x-desktop": ["text/plain"],
  "application/x-shellscript": ["text/plain"], "application/x-php": ["text/plain"], "application/x-perl": ["text/plain"],
  "application/x-ruby": ["text/plain"], "application/x-awk": ["text/plain"], "application/x-subrip": ["text/plain"],
  "application/x-mpegurl": ["text/plain"], "application/vnd.apple.mpegurl": ["application/x-mpegurl"],
  "application/ics": ["text/calendar"], "application/xhtml+xml": ["application/xml"], "text/x-log": ["text/plain"],
  "image/svg+xml": ["application/xml"], "application/rtf": ["text/plain"], "message/rfc822": ["text/plain"],
  // An empty file is text you can start writing in.
  "inode/x-empty": ["text/plain"], "application/x-zerosize": ["text/plain"]
});

const OCTET_STREAM = "application/octet-stream";

/** Office documents are stored as archives, and the system database says so. Nobody wants to see one as a folder of parts. */
const OFFICE_DOCUMENT = /^application\/(?:vnd\.(?:oasis\.opendocument|openxmlformats-officedocument|ms-(?:word|excel|powerpoint))\b|msword\b)/u;
const CONTAINERS = new Set(["application/zip", "application/x-ole-storage"]);
export const isOfficeDocument = (mime) => OFFICE_DOCUMENT.test(String(mime || "").toLowerCase());

/**
 * `mime` followed by its aliases and every ancestor, nearest first, without duplicates. `db` adds a system
 * database: { aliases: {alias: canonical}, parents: {type: [parent, ...]} }. application/octet-stream (the
 * parent of everything in shared-mime-info) is never added as an ancestor, so "any file" apps don't match all.
 */
export function mimeLineage(mime, db = null) {
  const start = String(mime || "").trim().toLowerCase();
  if (!start) return [];
  const aliasOf = (type) => db?.aliases?.[type] || MIME_ALIASES[type] || null;
  const out = [];
  const queue = [start];
  while (queue.length && out.length < 32) {
    const type = queue.shift();
    if (!type || out.includes(type) || (type === OCTET_STREAM && type !== start)) continue;
    out.push(type);
    const canonical = aliasOf(type);
    if (canonical) queue.unshift(canonical);
    for (const [alias, target] of Object.entries(MIME_ALIASES)) if (target === type) queue.push(alias);
    if (db?.aliases) for (const [alias, target] of Object.entries(db.aliases)) if (target === type) queue.push(alias);
    const parents = [...(MIME_PARENTS[type] || []), ...(db?.parents?.[type] || [])].filter((parent) => !(isOfficeDocument(type) && CONTAINERS.has(parent)));
    const [major, sub = ""] = type.split("/");
    const suffix = sub.includes("+") ? sub.slice(sub.lastIndexOf("+") + 1) : "";
    if (suffix === "xml") parents.push("application/xml");
    else if (suffix === "json") parents.push("application/json");
    else if (suffix === "yaml") parents.push("application/yaml");
    if (major === "text" && type !== "text/plain") parents.push("text/plain");
    queue.push(...parents);
  }
  return out;
}

/** Whether a type is text a person can read and edit (it is, or descends from, text/plain). */
export function isTextMime(mime, db = null) {
  return mimeLineage(mime, db).includes("text/plain");
}

/**
 * How closely an app's declared types match a file type: 0 = the type itself (or an alias), n = an ancestor
 * n steps away in the lineage, -1 = not at all. A lower number is the better handler.
 */
export function handlerDistance(declared, mime, db = null) {
  const list = Array.isArray(declared) ? declared.map((type) => String(type).toLowerCase()) : [];
  if (!list.length) return -1;
  const lineage = mimeLineage(mime, db);
  const aliasOf = (type) => db?.aliases?.[type] || MIME_ALIASES[type] || type;
  const head = aliasOf(lineage[0]);
  for (let i = 0; i < lineage.length; i++) {
    if (list.includes(lineage[i])) return aliasOf(lineage[i]) === head ? 0 : i;
  }
  return -1;
}
