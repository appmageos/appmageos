import { realpath } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { STANDARD_USER_DIRS, readUserDirectories, standardUserDirectories } from "./user-dirs.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Files the capture tools (screenshots, recordings, OCR) may touch: a real file inside the person's home, after
 * symlinks are resolved. Anything else is refused, so an app or the Assistant cannot read or delete other files
 * through these RPCs.
 */
export async function resolveHomeFile(file, home) {
  if (typeof file !== "string" || !file.startsWith("/") || file.includes("\0")) throw codeError("PATH_INVALID", "Give the full path of a file in your home folder");
  let real;
  try { real = await realpath(file); } catch { throw codeError("FILE_NOT_FOUND", `No file at ${file}`); }
  const root = await realpath(home).catch(() => home);
  if (!real.startsWith(root + path.sep)) throw codeError("PATH_OUTSIDE_HOME", "Only files in your home folder can be used here");
  return real;
}

/**
 * A capture folder setting is home-relative ("Pictures/Screenshots"). When its first part is a standard folder name it
 * follows the person's real folder from the shared resolver (user-home-persistence.md U2/U6): with Pictures renamed to
 * "Fotos", screenshots go to ~/Fotos/Screenshots. Returns { dir, root }: the folder, and the folder it must stay inside.
 */
export function captureFolder(home, rel, dirs = standardUserDirectories(home)) {
  const parts = String(rel || "").split("/").filter(Boolean);
  const entry = STANDARD_USER_DIRS.find(item => item.name === parts[0]);
  const root = entry && dirs?.[entry.key] ? path.resolve(dirs[entry.key]) : path.resolve(home);
  const dir = path.resolve(root, ...(entry ? parts.slice(1) : parts));
  return { dir, root };
}

/** A capture the capture tools made themselves: inside the Screenshots or Screencasts folder of Pictures/Videos, or Recordings in Music. */
export function isCaptureFile(real, home, dirs = standardUserDirectories(home)) {
  return ["Pictures/Screenshots", "Videos/Screencasts", "Music/Recordings"].some(rel => real.startsWith(captureFolder(home, rel, dirs).dir + path.sep));
}

/**
 * File name from the person's pattern: {date} 2026-12-06, {time} 14-05-09, {app} the app in front, {n} a counter.
 * Unsafe characters become "-", and an empty or dot-only result falls back to the default.
 */
export function captureFileName(pattern, { now = new Date(), app = "", n = 1, ext = "png", fallback = "Screenshot_{date}_{time}" } = {}) {
  const pad = (v) => String(v).padStart(2, "0");
  const values = {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`,
    app: String(app || "").replace(/^org\.appmage\./, ""),
    n: String(n)
  };
  const fill = (p) => String(p || "").replace(/\{(date|time|app|n)\}/g, (_m, key) => values[key]).replace(/[\/\\\0:*?"<>|\u0000-\u001f]/g, "-").replace(/\s+/g, " ").trim().slice(0, 180);
  let base = fill(pattern);
  if (!base || /^\.+$/.test(base)) base = fill(fallback);
  return `${base}.${ext}`;
}

/** Runs a tool with arguments (never a shell), returning stdout; the error carries the tool's last words. */
export function runTool(command, args, { execFileImpl = execFile, timeoutMs = 120000, env = childEnvironment(), maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => execFileImpl(command, args, { timeout: timeoutMs, env, maxBuffer }, (error, stdout, stderr) => {
    if (error) {
      const missing = error.code === "ENOENT";
      reject(codeError(missing ? "TOOL_UNAVAILABLE" : "TOOL_FAILED", missing ? `${command} is not installed` : String(stderr || error.message).trim().slice(-400)));
    } else resolve(String(stdout));
  }));
}

export function codeError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Tesseract TSV (level page block par line word left top width height conf text) to text and lines with boxes in
 * image pixels. Words with no text or negative confidence are layout rows, not words.
 */
export function parseTesseractTsv(tsv) {
  const lines = new Map();
  const blocks = [];
  for (const row of String(tsv).split("\n").slice(1)) {
    const cols = row.split("\t");
    if (cols.length < 12) continue;
    const [level, , block, par, line, , left, top, width, height, conf] = cols.slice(0, 11).map(Number);
    const text = cols.slice(11).join("\t").trim();
    if (level !== 5 || !text || conf < 0) continue;
    const key = `${block}.${par}.${line}`;
    let entry = lines.get(key);
    if (!entry) {
      entry = { block, par, words: [], x: left, y: top, right: left + width, bottom: top + height, conf: 0 };
      lines.set(key, entry);
      blocks.push(entry);
    }
    entry.words.push({ text, x: left, y: top, width, height, conf });
    entry.x = Math.min(entry.x, left);
    entry.y = Math.min(entry.y, top);
    entry.right = Math.max(entry.right, left + width);
    entry.bottom = Math.max(entry.bottom, top + height);
  }
  const out = blocks.map(e => ({
    text: e.words.map(w => w.text).join(" "),
    x: e.x, y: e.y, width: e.right - e.x, height: e.bottom - e.y,
    conf: Math.round(e.words.reduce((sum, w) => sum + w.conf, 0) / e.words.length),
    block: e.block, par: e.par,
    words: e.words
  }));
  let text = "";
  out.forEach((line, i) => {
    const prev = out[i - 1];
    if (prev) text += (prev.block !== line.block || prev.par !== line.par) ? "\n\n" : "\n";
    text += line.text;
  });
  return { text, lines: out.map(({ block, par, ...rest }) => rest) };
}

export const CAPTURE_DEFAULTS = Object.freeze({
  mode: "screen", media: "screenshot", region: null, delay: 0, showCursor: false, recordCursor: true,
  mic: false, desktopAudio: false, countdown: true, frame: true,
  camera: false, cameraName: "", cameraCorner: "bottom-right",
  saveDir: "Pictures/Screenshots", recordingDir: "Videos/Screencasts",
  namePattern: "Screenshot_{date}_{time}", recordingNamePattern: "Screencast_{date}_{time}",
  copyToClipboard: true, thumbnail: true
});

/** The person's capture settings over the defaults (settings group "screenshot"). */
export async function readCaptureSettings(appServer) {
  const config = await appServer.getService("OSConfigurationService");
  return withCaptureDefaults(await config.getSettingsStrict("screenshot").catch(() => ({})));
}

/**
 * Stored capture settings over the defaults. The default mode is Screen. Area was the default
 * before and every box drag saved it, so a stored Area is kept only when the person picked it (`modeChosen`, set
 * whenever a mode is saved through CaptureRpc.setSettings); Screen or Window stored earlier were always a choice.
 */
export function withCaptureDefaults(stored) {
  const settings = { ...CAPTURE_DEFAULTS, ...(stored && typeof stored === "object" ? stored : {}) };
  if (settings.mode === "selection" && settings.modeChosen !== true) settings.mode = CAPTURE_DEFAULTS.mode;
  return settings;
}

/**
 * The next free file for a capture: the settings' folder (inside home, created) and name pattern. A pattern without
 * {n} gets "-2", "-3" ... only when the plain name is taken.
 */
export async function nextCaptureFile({ home, dirs, settings = CAPTURE_DEFAULTS, kind = "screenshot", app = "", ext, now = new Date(), statImpl, mkdirImpl }) {
  const { stat, mkdir } = await import("node:fs/promises");
  const exists = statImpl || stat;
  const makeDir = mkdirImpl || mkdir;
  const rel = kind === "recording" ? settings.recordingDir : settings.saveDir;
  const { dir, root } = captureFolder(home, rel, dirs || await readUserDirectories(home));
  const inside = base => dir === base || dir.startsWith(base + path.sep);
  if (!(dir !== path.resolve(home) && inside(path.resolve(home))) && !(root !== path.resolve(home) && inside(root))) throw codeError("PATH_OUTSIDE_HOME", "The save folder must be inside your home folder");
  await makeDir(dir, { recursive: true, mode: 0o700 });
  const pattern = kind === "recording" ? settings.recordingNamePattern : settings.namePattern;
  const fallback = kind === "recording" ? CAPTURE_DEFAULTS.recordingNamePattern : CAPTURE_DEFAULTS.namePattern;
  const extension = ext || (kind === "recording" ? "mp4" : "png");
  for (let n = 1; n < 10000; n++) {
    const p = n === 1 || String(pattern).includes("{n}") ? pattern : `${pattern}-{n}`;
    const file = path.join(dir, captureFileName(p, { app, n, ext: extension, now, fallback: n === 1 ? fallback : `${fallback}-{n}` }));
    if (!(await exists(file).catch(() => null))) return { dir, file };
  }
  throw codeError("NAME_EXHAUSTED", "No free file name");
}
