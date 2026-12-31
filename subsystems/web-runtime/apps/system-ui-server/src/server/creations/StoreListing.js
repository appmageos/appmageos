// What a store listing shows besides the description: the icon and screenshots.
// (2026-12-07: Water Tracker was published with neither. The listing took screenshots only
// from the run check, which renders themes, widgets and applets but never an app's window,
// and it had no icon field at all.)
//
//   icon         the package's own icon (signed envelope, AppIcons.js); for a web app the
//                site's icon the OS already cached; otherwise none (the store shows the kind's)
//   screenshots  the files the person named, else the run check's, else a capture of the
//                app's window; when there are still none the publish stops and asks for them
//   words        the description and category the person last sent to the store, while the
//                creation's own are still the ones they replaced; else the creation's own
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { envelopeIconBytes } from "./AppIcons.js";

export const MAX_SCREENSHOTS = 5;
export const MAX_SCREENSHOT_BYTES = 1024 * 1024;
export const MAX_LISTING_ICON_BYTES = 256 * 1024;
/**
 * The store's listing categories, exactly OSPortal's (StoreService CATEGORIES): the store files
 * any other value under "other" (2026-12-08: App Center offered "audio-video", "internet",
 * "communication", "development" and "ai", which all silently became "other").
 */
export const STORE_CATEGORIES = Object.freeze(["productivity", "utilities", "health", "education", "entertainment", "games", "developer",
  "graphics", "music", "news", "social", "finance", "travel", "lifestyle", "themes", "other"]);

/** A category the store keeps: the value when it is one, else the kind's usual one. */
export function listingCategory(value, kind) {
  const wanted = String(value || "").toLowerCase();
  if (STORE_CATEGORIES.includes(wanted)) return wanted;
  return kind === "theme" ? "themes" : kind === "experience" ? "entertainment" : "utilities";
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });

/** "image/png" | "image/jpeg" | null by the file's first bytes. */
export function screenshotType(bytes) {
  if (bytes.subarray(0, 4).equals(PNG)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return null;
}

/**
 * Screenshots the person named (paths in their home): PNG or JPEG, at most 1 MiB each, at most
 * five. A file outside the home, missing or of another type is refused by name.
 */
export async function readNamedScreenshots(paths, home) {
  const out = [];
  const homeReal = await realpath(home).catch(() => path.resolve(home));
  for (const given of (paths || []).slice(0, MAX_SCREENSHOTS)) {
    const file = path.resolve(homeReal, String(given).replace(/^~(?=\/|$)/u, homeReal));
    const real = await realpath(file).catch(() => null);
    if (!real || !(real === homeReal || real.startsWith(homeReal + path.sep))) throw problem("INVALID_COMMAND_INPUT", `screenshots: ${given} is not a file in your home folder.`);
    const info = await stat(real);
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES) throw problem("INVALID_COMMAND_INPUT", `screenshots: ${given} must be a PNG or JPEG file of at most 1 MiB.`);
    const bytes = await readFile(real);
    if (!screenshotType(bytes)) throw problem("INVALID_COMMAND_INPUT", `screenshots: ${given} is not a PNG or JPEG picture.`);
    out.push(bytes.toString("base64"));
  }
  return out;
}

/** The listing icon: { type, data } from the package, a web app's cached site icon, or null. */
export async function listingIcon(body, manifest, { resolveIcon } = {}) {
  const own = envelopeIconBytes(body?.icon);
  if (own) return { type: body.icon.type, data: own.toString("base64") };
  if (manifest?.kind === "web" && /^https:/u.test(String(manifest.icon || "")) && resolveIcon) {
    const file = await resolveIcon(manifest.icon).catch(() => null);
    const bytes = file ? await readFile(file).catch(() => null) : null;
    const type = bytes && bytes.length <= MAX_LISTING_ICON_BYTES ? iconType(bytes) : null;
    if (type) return { type, data: bytes.toString("base64") };
  }
  return null;
}

/** A listing icon's media type from its bytes (PNG, JPEG, ICO, SVG), or null. */
export function iconType(bytes) {
  const shot = screenshotType(bytes);
  if (shot) return shot;
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return "image/x-icon";
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/iu.test(bytes.subarray(0, 4096).toString("utf8"))) return "image/svg+xml";
  return null;
}

/** What to tell the person when a listing has no screenshots and none could be taken. */
export function screenshotsNeeded(projectId, kind, reason = "") {
  const how = ["app", "web"].includes(kind)
    ? "Open the app so its window can be captured, or name PNG/JPEG screenshots"
    : "Name PNG/JPEG screenshots";
  return problem("SCREENSHOTS_NEEDED", `The store listing needs at least one screenshot and none could be taken${reason ? ` (${reason})` : ""}.`,
    { next: `${how} (at most 5, 1 MiB each) and publish again: create publish {"project":"${projectId}","screenshots":["~/Pictures/Screenshots/….png"]}.` });
}

const wordsFile = (dir) => path.join(dir, "listing.json");
const ownWords = (manifest, creation) => ({ description: manifest?.description || creation?.description || creation?.request || "", category: manifest?.category || creation?.category || "" });

/**
 * The words of a creation's listing: { description, category }, "" when it has none. A text changed in the store
 * stays for the next version, until the creation itself gets a new one.
 */
export async function listingWords(dir, manifest, creation) {
  const own = ownWords(manifest, creation), sent = await readJsonSafe(wordsFile(dir), {});
  const words = {};
  for (const name of ["description", "category"]) words[name] = sent?.[name]?.insteadOf === own[name] && sent[name].text ? sent[name].text : own[name];
  return words;
}

/** Keeps the words the store has just taken; `undefined` ones stay as they were. */
export async function keepListingWords(dir, manifest, creation, changed) {
  const own = ownWords(manifest, creation), sent = await readJsonSafe(wordsFile(dir), {});
  const next = { ...sent };
  for (const name of ["description", "category"]) if (changed[name] !== undefined) next[name] = { text: String(changed[name]), insteadOf: own[name] };
  await writeJsonAtomic(wordsFile(dir), next);
}
