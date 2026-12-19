/**
 * The person's standard folders (Desktop, Documents, Downloads, ...): the ONE resolver every first-party app uses.
 * Spec: project/docs/architecture/design/subsystems/storage/user-home-persistence.md, "User folders" (U1-U8).
 *
 * - U2: ~/.config/user-dirs.dirs (XDG) is read; a value that points at the home folder itself, is missing or cannot be
 *   parsed falls back to the standard English name inside home. Never bare home.
 * - U5: a value the person customised is kept and followed.
 * - U4: repairUserDirsText() rewrites only entries that point at home itself ("$HOME/", "$HOME", the absolute home),
 *   adds missing standard entries, and keeps every other line byte for byte.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

/** key (returned by getUserDirectories) -> XDG variable and standard folder name. Order is the file's order. */
export const STANDARD_USER_DIRS = Object.freeze([
  Object.freeze({ key: "desktop", xdg: "XDG_DESKTOP_DIR", name: "Desktop" }),
  Object.freeze({ key: "downloads", xdg: "XDG_DOWNLOAD_DIR", name: "Downloads" }),
  Object.freeze({ key: "templates", xdg: "XDG_TEMPLATES_DIR", name: "Templates" }),
  Object.freeze({ key: "public", xdg: "XDG_PUBLICSHARE_DIR", name: "Public" }),
  Object.freeze({ key: "documents", xdg: "XDG_DOCUMENTS_DIR", name: "Documents" }),
  Object.freeze({ key: "music", xdg: "XDG_MUSIC_DIR", name: "Music" }),
  Object.freeze({ key: "pictures", xdg: "XDG_PICTURES_DIR", name: "Pictures" }),
  Object.freeze({ key: "videos", xdg: "XDG_VIDEOS_DIR", name: "Videos" })
]);

const LINE = /^\s*(XDG_[A-Z]+_DIR)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/u;

export function userDirsFile(home) {
  return path.join(home, ".config", "user-dirs.dirs");
}

/** The standard map with no file at all: home, each standard folder by its English name, and the Trash. */
export function standardUserDirectories(home) {
  const dirs = { home };
  for (const entry of STANDARD_USER_DIRS) dirs[entry.key] = path.join(home, entry.name);
  dirs.trash = path.join(home, ".local/share/Trash/files");
  return dirs;
}

/** One quoted value ("$HOME/yyy" shell-escaped, or "/abs") as an absolute path; null for any other form (XDG format). */
export function decodeUserDirValue(raw, home) {
  const text = String(raw).replace(/\\(.)/gu, "$1");
  if (text === "$HOME" || text.startsWith("$HOME/")) return path.resolve(home, `.${text.slice(5) || "/"}`);
  if (text.startsWith("/")) return path.resolve(text);
  return null;
}

/** True when the entry points at the home folder itself (or above it), which is never a usable standard folder. */
export function pointsAtHome(raw, home) {
  const resolved = decodeUserDirValue(raw, home);
  if (resolved == null) return false;
  const normal = path.resolve(home);
  return resolved === normal || normal.startsWith(`${resolved === "/" ? "" : resolved}/`);
}

/** XDG variable -> raw quoted value, for every well-formed line. */
export function parseUserDirs(text) {
  const values = new Map();
  for (const line of String(text || "").split("\n")) {
    const match = LINE.exec(line);
    if (match) values.set(match[1], match[2]);
  }
  return values;
}

/** The resolved map from the file's text (U2): a usable XDG value, else the standard name; never bare home. */
export function resolveUserDirectories(home, text) {
  const dirs = standardUserDirectories(home);
  const values = parseUserDirs(text);
  for (const entry of STANDARD_USER_DIRS) {
    const raw = values.get(entry.xdg);
    if (raw == null || pointsAtHome(raw, home)) continue;
    const resolved = decodeUserDirValue(raw, home);
    if (resolved) dirs[entry.key] = resolved;
  }
  return dirs;
}

const HEADER = [
  "# This file is written by xdg-user-dirs-update",
  "# If you want to change or add directories, just edit the line you're",
  "# interested in. All local changes will be retained on the next run.",
  "# Format is XDG_xxx_DIR=\"$HOME/yyy\", where yyy is a shell-escaped",
  "# homedir-relative path, or XDG_xxx_DIR=\"/yyy\", where /yyy is an",
  "# absolute path. No other format is supported.",
  "# "
];

/** The file a new account gets (the same text as /etc/skel/.config/user-dirs.dirs). */
export function standardUserDirsText() {
  return `${[...HEADER, ...STANDARD_USER_DIRS.map(entry => `${entry.xdg}="$HOME/${entry.name}"`)].join("\n")}\n`;
}

/**
 * U4: rewrite each standard entry that points at home itself to its standard folder and append missing standard entries.
 * Every other line (customised values, XDG_PROJECTS_DIR, comments) is kept exactly. Returns the new text and what changed.
 */
export function repairUserDirsText(text, home) {
  if (text == null) return { text: standardUserDirsText(), changes: STANDARD_USER_DIRS.map(entry => ({ key: entry.xdg, from: null, to: `$HOME/${entry.name}` })) };
  const byXdg = new Map(STANDARD_USER_DIRS.map(entry => [entry.xdg, entry]));
  const seen = new Set();
  const changes = [];
  const lines = String(text).split("\n").map(line => {
    const match = LINE.exec(line);
    const entry = match && byXdg.get(match[1]);
    if (!entry) return line;
    seen.add(entry.xdg);
    if (!pointsAtHome(match[2], home)) return line;
    changes.push({ key: entry.xdg, from: match[2], to: `$HOME/${entry.name}` });
    return `${entry.xdg}="$HOME/${entry.name}"`;
  });
  const missing = STANDARD_USER_DIRS.filter(entry => !seen.has(entry.xdg));
  if (missing.length) {
    if (lines.length && lines.at(-1) === "") lines.pop();
    for (const entry of missing) {
      lines.push(`${entry.xdg}="$HOME/${entry.name}"`);
      changes.push({ key: entry.xdg, from: null, to: `$HOME/${entry.name}` });
    }
    lines.push("");
  }
  return { text: changes.length ? lines.join("\n") : String(text), changes };
}

async function readText(file) {
  try { return await fs.readFile(file, "utf8"); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

const cache = new Map();   // home -> { mtimeMs, size, dirs }

/** The resolved map for a home, re-read whenever user-dirs.dirs changes (one async stat per call). */
export async function readUserDirectories(home) {
  const file = userDirsFile(home);
  const info = await fs.stat(file).catch(() => null);
  const hit = cache.get(home);
  if (hit && info && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return { ...hit.dirs };
  if (!info) { cache.delete(home); return standardUserDirectories(home); }
  const text = await readText(file).catch(() => null);
  const dirs = resolveUserDirectories(home, text);
  cache.set(home, { mtimeMs: info.mtimeMs, size: info.size, dirs });
  return { ...dirs };
}

/** The last map read for a home (synchronous callers); the standard map before the first read. */
export function cachedUserDirectories(home) {
  const hit = cache.get(home);
  return hit ? { ...hit.dirs } : standardUserDirectories(home);
}

/**
 * U3/U4 at session start: create each folder the file names (never move or delete anything), then repair the file.
 * Folders come first so a later xdg-user-dirs-update never sees a missing folder and resets the entry to $HOME.
 * A symlinked or unreadable file is left alone. Returns { created, changes, skipped }.
 */
export async function ensureUserDirectories(home, { log } = {}) {
  const file = userDirsFile(home);
  const created = [];
  const lstat = await fs.lstat(file).catch(() => null);
  if (lstat && !lstat.isFile()) {
    log?.warn?.("user-dirs.dirs is not a regular file; left as it is", { file });
    return { created, changes: [], skipped: "not-a-regular-file" };
  }
  const before = lstat ? await readText(file) : null;
  const { text, changes } = repairUserDirsText(before, home);
  const dirs = resolveUserDirectories(home, text);
  for (const entry of STANDARD_USER_DIRS) {
    const target = dirs[entry.key];
    const exists = await fs.stat(target).then(() => true, () => false);
    if (exists) continue;
    try { await fs.mkdir(target, { recursive: true, mode: 0o755 }); created.push(target); }
    catch (error) { log?.warn?.("Could not create a standard folder", { folder: target, code: error?.code }); }
  }
  if (changes.length) {
    await writeAtomic(file, text, lstat ? { preserveMode: true } : { mode: 0o600 });   // an existing file keeps its mode and owner
    log?.info?.("Repaired the standard folders in user-dirs.dirs", { file, changes });
  }
  if (created.length) log?.info?.("Created standard folders", { created });
  cache.delete(home);
  return { created, changes, skipped: null };
}
