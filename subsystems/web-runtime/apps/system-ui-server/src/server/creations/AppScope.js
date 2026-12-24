/**
 * App scope (project/docs/architecture/design/subsystems/web-runtime/app-scope-and-navigation.md):
 * which pages stay in an app window. The shell applies the rule (shell/src/app_scope.rs); this
 * module checks the manifest fields, finds a site's own scope in its web manifest and gives the
 * shell the normalised form it reads from `create_window.scope`.
 *
 * Manifest fields (an .appmage app.json, or a site's web manifest member `app_scope`):
 *   start_url      the app's first page (relative to url, same origin)
 *   scope          path prefix or list of them that stay in the window (default: the whole origin)
 *   scope_exclude  path prefixes that leave even inside scope (/docs, /blog, /pricing)
 *   sign_in        extra https sign-in page prefixes that stay (an SSO host); the common identity
 *                  providers always stay
 *   open_external  "browser" (default) opens leaving pages in the default browser; "deny" refuses
 */

import { vettedFetch } from "../helpers/vetted-fetch.js";
import { manifestWindowOptions } from "../desktop/AppWindowOptions.js";

export const SCOPE_FIELDS = ["start_url", "scope", "scope_exclude", "sign_in", "open_external"];
const MAX_ENTRIES = 32;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PAGE_BYTES = 512 * 1024;

const list = (value) => (typeof value === "string" ? [value] : Array.isArray(value) ? value : []);
const isPathPrefix = (value) => typeof value === "string" && /^\/[^\s?#]*$/u.test(value) && value.length <= 200;

/** Errors for the scope fields of a manifest whose page is `url` (empty when all are fine). */
export function checkScopeFields(m) {
  const errors = [];
  if (m.start_url !== undefined) {
    let ok = typeof m.start_url === "string" && m.start_url.length <= 500;
    if (ok && m.url) {
      try { ok = new URL(m.start_url, m.url).origin === new URL(m.url).origin; } catch { ok = false; }
    }
    if (!ok) errors.push("start_url: the app's first page, a path such as \"/entry\" on the same site as url.");
  }
  for (const key of ["scope", "scope_exclude"]) {
    if (m[key] === undefined) continue;
    const entries = list(m[key]);
    if ((typeof m[key] !== "string" && !Array.isArray(m[key])) || entries.length > MAX_ENTRIES || !entries.every(isPathPrefix)) {
      errors.push(`${key}: a path prefix such as "/entry", or a list of them (at most ${MAX_ENTRIES}).`);
    }
  }
  if (m.sign_in !== undefined) {
    const entries = list(m.sign_in);
    if (!Array.isArray(m.sign_in) || entries.length > MAX_ENTRIES || !entries.every((p) => typeof p === "string" && /^https:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?(\/\S*)?$/iu.test(p))) {
      errors.push("sign_in: a list of https sign-in page prefixes such as \"https://sso.example.com/saml\".");
    }
  }
  if (m.open_external !== undefined && !["browser", "deny"].includes(m.open_external)) errors.push("open_external: \"browser\" or \"deny\".");
  return errors;
}

/** The scope fields of a manifest, or null when it names none. */
export function manifestScope(m) {
  if (!m || typeof m !== "object") return null;
  const picked = Object.fromEntries(SCOPE_FIELDS.filter((key) => m[key] !== undefined).map((key) => [key, m[key]]));
  return Object.keys(picked).length ? picked : null;
}

/**
 * The form the shell reads (`create_window.scope`) and the page the window opens: the start_url
 * when the app's url itself is outside its scope (a site whose root is its website).
 */
export function normalizeScope(scope, url) {
  const base = new URL(url);
  let start = base;
  if (scope?.start_url) {
    try {
      const candidate = new URL(scope.start_url, base);
      if (candidate.origin === base.origin) start = candidate;
    } catch { /* checked at install; ignore here */ }
  }
  const include = list(scope?.scope).filter(isPathPrefix).slice(0, MAX_ENTRIES);
  const exclude = list(scope?.scope_exclude).filter(isPathPrefix).slice(0, MAX_ENTRIES);
  const signIn = list(scope?.sign_in).filter((p) => typeof p === "string" && p.startsWith("https://")).slice(0, MAX_ENTRIES);
  const normalized = { include: include.length ? include : ["/"], exclude, signIn, openExternal: scope?.open_external === "deny" ? "deny" : "browser" };
  const stays = (u) => normalized.include.some((p) => pathMatches(p, u.pathname)) && !normalized.exclude.some((p) => pathMatches(p, u.pathname));
  // The window never opens on a page that would leave it: the start page, else the first app path.
  let page = base;
  if (!stays(base)) page = scope?.start_url && stays(start) ? start : new URL(normalized.include[0], base);
  return { scope: normalized, url: page.href };
}

/** `/docs` matches `/docs`, `/docs/`, `/docs/a`, not `/docsearch` (shell app_scope.rs). */
export function pathMatches(prefix, path) {
  const bare = String(prefix || "").replace(/\/+$/u, "");
  return !bare || path === bare || path.startsWith(`${bare}/`);
}

async function readCapped(response, max) {
  const text = await response.text();
  return text.length > max ? null : text;
}

/** The `<link rel="manifest">` address in a page, resolved against the page. */
export function manifestLink(html, pageUrl) {
  for (const tag of String(html || "").match(/<link\b[^>]*>/giu) || []) {
    if (!/\brel\s*=\s*["']?[^"'>]*\bmanifest\b/iu.test(tag)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(tag);
    const value = href && (href[1] ?? href[2] ?? href[3]);
    if (!value) continue;
    try { return new URL(value, pageUrl).href; } catch { return null; }
  }
  return null;
}

/**
 * A site's own scope: the `app_scope` member of the web manifest its page links (AppBuilder apps
 * publish one). Same origin only; null when the site names none or does not answer in time.
 */
export async function discoverScope(url, options = {}) {
  return (await discoverAppManifest(url, options))?.scope || null;
}

const THIS_MACHINE = /^(?:localhost|127\.0\.0\.1|\[::1\])$/u;
/**
 * The person may install an app of their own network; every hop is checked (vetted-fetch.js). One they
 * installed from this machine (`ownOrigin`) is asked there too, at that origin and nowhere else.
 */
export const siteFetch = (ownOrigin) => (target, init) => vettedFetch(target, init, { reach: "network", ownOrigin });

/** The origin of a page on this machine, else null. */
export function localOrigin(url) {
  if (!URL.canParse(url)) return null;
  const { hostname, origin } = new URL(url);
  return THIS_MACHINE.test(hostname) ? origin : null;
}

/** The origin on this machine a web app was installed from by the person (not from the store), else null. */
export function installedLocalOrigin(app) {
  return app?.userInstalled === true && ["local", "side-loaded"].includes(app.trust) ? localOrigin(app.url) : null;
}

/**
 * What a site's web manifest says about its app window: `scope` (its `app_scope`, or null) and
 * `windowOptions` (its `app_options`: tray, closeToTray, startMinimized; AppWindowOptions.js).
 * Null when the site links no same-origin manifest or does not answer in time.
 */
export async function discoverAppManifest(url, { ownOrigin = null, fetchImpl = siteFetch(ownOrigin), timeoutMs = 2500 } = {}) {
  const origin = new URL(url).origin;
  const get = (target) => fetchImpl(target, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "text/html,application/manifest+json,application/json" } });
  const page = await get(url);
  if (!page.ok) return null;
  const html = await readCapped(page, MAX_PAGE_BYTES);
  const link = manifestLink(html, page.url || url);
  if (!link || new URL(link).origin !== origin) return null;
  const response = await get(link);
  if (!response.ok) return null;
  const text = await readCapped(response, MAX_MANIFEST_BYTES);
  if (!text) return null;
  let manifest;
  try { manifest = JSON.parse(text); } catch { return null; }
  const found = manifestScope(manifest?.app_scope);
  const scope = found && !checkScopeFields({ ...found, url }).length ? found : null;
  return { scope, windowOptions: manifestWindowOptions({ app_options: manifest?.app_options }) };
}
