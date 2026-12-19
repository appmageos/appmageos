// MimeHandlers -- which apps open a file type, and which one opens it by default.
// One resolver for openFile (double-click, Open File), getAssociationsForFile (the Open With chooser,
// Files' split button) and setFileAssociation ("Always use"), so the three can never disagree again
// (2026-12-17: a .log file offered no recommended app, and "Always use" Text Editor for it was refused
// with MIME_NOT_SUPPORTED after the file had already opened, leaving the chooser on screen).
//
// A type matches an app that declares it or any of its parents (FileTypes.mimeLineage, plus the system
// shared-mime-info database when present): text/x-log -> text/plain -> Text Editor.

import { readFile } from "node:fs/promises";
import { handlerDistance, mimeLineage } from "../../client/core/FileTypes.js";

const SYSTEM_MIME_DIR = "/usr/share/mime";
const MAX_DB_BYTES = 2 * 1024 * 1024;

/** Parse shared-mime-info's `subclasses` and `aliases` files ("type parent" / "alias canonical" per line). */
export function parseMimeDb({ subclasses = "", aliases = "" } = {}) {
  const db = { parents: {}, aliases: {} };
  for (const line of String(subclasses).split("\n")) {
    const [type, parent] = line.trim().split(/\s+/);
    if (!type || !parent || type.startsWith("#")) continue;
    (db.parents[type] ||= []).push(parent);
  }
  for (const line of String(aliases).split("\n")) {
    const [alias, canonical] = line.trim().split(/\s+/);
    if (alias && canonical && !alias.startsWith("#")) db.aliases[alias] = canonical;
  }
  return db;
}

let systemDbPromise = null;
/** The system MIME database, read once; an empty one when shared-mime-info is absent. */
export function loadSystemMimeDb(dir = SYSTEM_MIME_DIR) {
  if (dir !== SYSTEM_MIME_DIR) return readDb(dir);
  return (systemDbPromise ||= readDb(dir));
}

async function readDb(dir) {
  const read = (name) => readFile(`${dir}/${name}`, "utf8").then((text) => text.slice(0, MAX_DB_BYTES)).catch(() => "");
  const [subclasses, aliases] = await Promise.all([read("subclasses"), read("aliases")]);
  return parseMimeDb({ subclasses, aliases });
}

/**
 * The apps that open `mime`, best first: nearest declared type, then the built-in app whose own manifest
 * declares that type, then other built-in apps, then the rest in registry order. Each entry gets `distance`.
 */
export function rankHandlers(apps, mime, { db = null, builtinIds = new Set(), ownerOf = () => null } = {}) {
  const lineage = mimeLineage(mime, db);
  const ranked = [];
  (apps || []).forEach((app, index) => {
    const distance = handlerDistance(app?.mimeTypes, mime, db);
    if (distance < 0) return;
    // The lineage entry this app matched, so the "own manifest" preference is asked for that type.
    const matched = lineage.find((type) => app.mimeTypes.map((t) => String(t).toLowerCase()).includes(type)) || mime;
    const own = ownerOf(matched) === app.id;
    ranked.push({ app, distance, own, builtin: builtinIds.has(app.id), index });
  });
  ranked.sort((a, b) => a.distance - b.distance || Number(b.own) - Number(a.own) || Number(b.builtin) - Number(a.builtin) || a.index - b.index);
  return ranked.map((entry) => ({ ...entry.app, distance: entry.distance }));
}

/**
 * The default app for `mime`: the person's saved choice for the type or its nearest ancestor that names an
 * app able to open it, else the best-ranked handler. Returns { appId, source: "user" | "builtin" | "app" | null, savedFor }.
 */
export function pickDefault(ranked, mime, associations = {}, { db = null } = {}) {
  const ids = new Set(ranked.map((app) => app.id));
  const saved = associations && typeof associations === "object" ? associations : {};
  for (const type of mimeLineage(mime, db)) {
    const appId = saved[type];
    if (appId && ids.has(appId)) return { appId, source: "user", savedFor: type };
  }
  const best = ranked[0];
  return best ? { appId: best.id, source: "app", savedFor: null } : { appId: null, source: null, savedFor: null };
}

/** Whether an app can be offered for a file in "Other applications": it opens some file type, or takes a file argument. */
export function opensFiles(app) {
  if (Array.isArray(app?.mimeTypes) && app.mimeTypes.some((type) => !String(type).startsWith("x-scheme-handler/"))) return true;
  return /%[fFuU]/.test(String(app?.rawCommand || ""));
}
