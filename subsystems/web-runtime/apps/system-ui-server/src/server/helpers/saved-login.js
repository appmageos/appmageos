// What makes a saved item a website login that the Browser offers: `kind` and `origin` (see
// BrowserLoginStore). Wallet and an import only know the address a person typed or a file holds.

import { loginOrigin, webAddress } from "../../client/core/LoginAddress.js";

export { loginOrigin };

/** An address worth keeping: without a name and password, a query or a fragment in it. */
export function plainAddress(text) {
  const url = webAddress(text);
  if (!url) return String(text || "").trim().slice(0, 512);
  return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`.slice(0, 2048);
}

function withoutSite({ origin, site, ...rest }) {
  if (rest.kind === "browser-password") delete rest.kind;
  if (rest.type === "website login") delete rest.type;
  return rest;
}

/**
 * Attributes as a person left them in Wallet, linked to the site of their address. An empty
 * address unlinks; without an address in them, nothing changes (a login saved by the Browser).
 */
export function linkToSite(attributes = {}) {
  if (!("url" in attributes) && !attributes.website) return { ...attributes };
  const next = { ...attributes };
  if (!next.url) delete next.url;
  const origin = loginOrigin(next.url || next.website);
  if (!origin) return withoutSite(next);
  if (next.origin !== origin) {
    delete next.site; // the old address's site: the Assistant fills only where both agree
    next.kind = "browser-password";
  } else if (next.type !== "website login" || !next.username) next.kind = "browser-password";
  return { ...next, origin, username: String(next.username || "") };
}

/** Whether the address of an entry is another one than before. */
export function addressChanged(before = {}, after = {}) {
  return String(before.url || before.website || "") !== String(after.url || after.website || "");
}

/** Whether two items are the same login for the Browser: it refuses both when there are two. */
export function sameLogin(a = {}, b = {}) {
  return Boolean(a.origin) && a.origin === b.origin && String(a.username || "") === String(b.username || "") &&
    (a.browserProfileId ?? "default") === (b.browserProfileId ?? "default");
}

/**
 * Entries that Wallet saved with an address only (before it linked them) become logins when the
 * keyring opens. Items of other programs, and a login that is there already, stay as they are.
 */
export function linkOlderEntries(items) {
  const linked = [];
  for (const item of items) {
    const { username, url, ...other } = item.attributes || {};
    if (!url || item.contentType || Object.keys(other).length) { linked.push(item); continue; }
    const attributes = linkToSite(item.attributes);
    const taken = attributes.origin && [...items, ...linked].some(entry => entry.id !== item.id && sameLogin(entry.attributes, attributes));
    linked.push(taken || !attributes.origin ? item : { ...item, attributes });
  }
  return linked;
}
