// The files that the permission gate approved for the call that is running, as real places (links resolved).
//
// The gate decides about a file where it really is. A method that then opened the path again could end up somewhere else, if
// a folder became a link in between. So the gate hands over what it looked at, and helpers/open-places.js opens exactly that.
// For a call of an installed app, a file that the gate did not look at is refused. A caller that needs no approval (the
// shell, built-in apps) has none here: its paths are looked up once, when they are opened.
import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import path from "node:path";

const store = new AsyncLocalStorage();
const refused = (code, message) => Object.assign(new Error(message), { code });

/** Runs a call with what the gate approved: a Map of absolute path -> { target, entry, entryAllowed }, or null. */
export const withApprovedPlaces = (places, run) => store.run({ places: places || null }, run);

/** Whether the running call is one of an installed app. */
export const forAnApp = () => Boolean(store.getStore()?.places);

/** One more file for the running call: the real place of one it may use, or a copy that the system made for it. */
export function alsoApproved(real) {
  store.getStore()?.places?.set(real, { target: real, entry: real, entryAllowed: true });
}

/** The real place of a path whose end may not exist yet: links in its folders are followed, and in its last part too. */
export async function realPlace(file) {
  for (let at = path.resolve(file), rest = ""; ; rest = path.join(path.basename(at), rest), at = path.dirname(at)) {
    try { return path.join(await realpath(at), rest); } catch (error) {
      if ((error.code !== "ENOENT" && error.code !== "ENOTDIR") || at === "/") throw error;
    }
  }
}

/** The same without following a link in the last part: the place of the entry itself. */
export async function realEntry(file) {
  const whole = path.resolve(file);
  return whole === "/" ? whole : path.join(await realPlace(path.dirname(whole)), path.basename(whole));
}

/**
 * Where a named file is: "target" follows a link in the last part, "entry" is the link itself.
 * `inside`: the named path that `file` is the beginning of (an archive, for a path into it).
 */
export async function approvedPlace(file, view, { inside = null } = {}) {
  const places = store.getStore()?.places;
  if (!places) return view === "entry" ? realEntry(file) : realPlace(file);
  const place = places.get(path.resolve(inside || file));
  if (!place || (view === "entry" && !place.entryAllowed)) throw refused("PLACE_NOT_APPROVED", "This file is not one that the call was allowed to use");
  if (!inside) return place[view];
  const rest = path.resolve(inside).slice(path.resolve(file).length);
  if (!rest.startsWith("/") || !path.resolve(inside).startsWith(path.resolve(file)) || !place.target.endsWith(rest)) throw refused("PLACE_NOT_APPROVED", "This file is not one that the call was allowed to use");
  return place.target.slice(0, -rest.length);
}
