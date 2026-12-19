// Open what you made (showcase review, 2026-12-09): "Write a one-page summary of the launch notes as
// a Word document" wrote the file and replied, and the person never saw it (b2; on a test VM 2026-12-10 the
// same request ran pandoc in a shell). Whatever way a turn the person asked for made a new document,
// picture, sheet, deck or video, it ends with that file open in its own app, as a double-click opens
// it, unless the turn already opened it. Generic: the paths come from what the turn's successful
// changes ran with and answered, and a file counts only when it exists now and was written during
// the turn (an input it read is older).
import os from "node:os";
import path from "node:path";
import { stat } from "node:fs/promises";

/** Files a person opens to look at: documents, sheets, decks, pictures, audio and video. */
export const MADE_EXTENSIONS = /\.(docx?|odt|rtf|pdf|xlsx?|ods|csv|pptx?|odp|md|txt|html?|png|jpe?g|webp|gif|svg|mp4|webm|mov|mkv|mp3|ogg|wav|flac|m4a)$/iu;
const PATH_IN_TEXT = /(?:~|\/)[^\s"'`<>|;&()]*\.[A-Za-z0-9]{2,5}\b/gu;
// The request asks for something to be made, not only changed or read.
const MAKES = /\b(write|create|make|draft|prepare|generate|produce|compose|put together|export|render|save (?:it|this|that|them|.{0,40}) as|turn (?:it|this|that|.{0,40}) into|convert)\b/iu;
// "...but don't open it", "just save it": the person said where it ends.
const NO_OPEN = /\b(don'?t|do not|no need to|without) (open|show)|\bjust save\b|\bin the background\b/iu;
// Calls that open a file already.
const OPENS = /\b(openFile|launchApp|quick ?look|open|play|show)\b/iu;
const MAX_OPEN = 2;

/** Whether this request asks for something to be made (and not to leave it closed). */
export function asksToMake(said) {
  const text = String(said || "");
  return MAKES.test(text) && !NO_OPEN.test(text) && !/\?\s*$/u.test(text.trim());
}

function expand(p, home) {
  const raw = String(p).replace(/[.,:)\]]+$/u, "");
  return raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
}

/** Candidate paths named by one record: its call's inputs and what it answered. */
export function pathsOf(record, home = os.homedir()) {
  const text = `${JSON.stringify(record?.call?.params || {})} ${typeof record?.seen === "string" ? record.seen : ""}`.replace(/\\\//gu, "/");
  const found = text.match(PATH_IN_TEXT) || [];
  // Not hidden places (~/.local/share/appmage/projects holds creations being built, ~/.cache ...).
  return [...new Set(found.map((p) => expand(p, home)).filter((p) => path.isAbsolute(p) && MADE_EXTENSIONS.test(p) && !/\/\./u.test(p)))];
}

/**
 * The files this turn made that the person should now see, newest first (at most MAX_OPEN).
 * @param {{ said: string, record: object[], since: number, home?: string, statFile?: function }} turn
 */
/**
 * A creation's source (a theme, widget, applet, app or experience being made): shown by its check and deploy, never
 * opened as a file. b4 (2026-12-10): a widget's creation/index.html opened in the Browser ("Can't reach this page",
 * and the Browser's restored tabs, a Wikipedia page, came up with it).
 */
export function creationSource(file) {
  return /\/appmage\/projects\/[^/]+\/creation\//u.test(String(file)) || /\/appmage\/experience\/projects\//u.test(String(file));
}

export async function madeFiles({ said, record = [], since, home = os.homedir(), statFile = stat } = {}) {
  if (!asksToMake(said) || !Number.isFinite(since)) return [];
  const changes = record.filter((r) => r?.change && r.ok);
  // Opened already, or made inside an app that shows it (Office's save-as keeps its tab open).
  const opened = changes.filter((r) => OPENS.test(`${r.tool || ""} ${r.call?.method || ""}`) || String(r.family || "").startsWith("app:")).flatMap((r) => pathsOf(r, home));
  const candidates = [...new Set(changes.flatMap((r) => pathsOf(r, home)))].filter((p) => !opened.includes(p) && !creationSource(p));
  const made = [];
  for (const file of candidates) {
    const info = await statFile(file).catch(() => null);
    // Written during this turn (a second of slack for coarse clocks), and a file, not a folder.
    if (info?.isFile?.() && info.mtimeMs >= since - 1000) made.push({ file, at: info.mtimeMs });
  }
  // More than that is a build of many files (a project, a site), not one thing to look at.
  if (made.length > MAX_OPEN) return [];
  return made.sort((a, b) => b.at - a.at).map((m) => m.file);
}
