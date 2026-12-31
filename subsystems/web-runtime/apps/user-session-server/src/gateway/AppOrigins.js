import { createHash } from "node:crypto";
import { LOOPBACK_NAMES, hostAndPort } from "../shared/own-host.js";
import { readdir } from "node:fs/promises";
import { readOwnedText } from "./OwnedFiles.js";
import path from "node:path";

// Per-app origins for installed (external) apps and the Experience origin (app-spec §11.2
// security 1, audit F1/F2).
//
// Choice: `http://<label>.app.localhost:7070`, one host per app, served by this gateway.
//   - `*.localhost` always resolves to loopback (RFC 6761; systemd-resolved synthesizes it, checked
//     on the VM) and WebKit treats it as a potentially trustworthy, i.e. secure, context.
//   - Each host is its own origin: localStorage, IndexedDB, caches and host-only cookies are
//     separate per app with no work on our side, and the same HTTP stack, WebSocket transport,
//     caching and dev tools keep working.
//   - All apps share the site `app.localhost`, so WebKit keeps them in one web process when the
//     shell relates their views (the shared external pool); a site per app would make WebKit swap
//     processes per app. Same-site means SameSite cookies do not separate apps, so every
//     state-changing request and WebSocket on an app host must carry exactly that host's Origin,
//     and every token is bound to its app's host (a cookie tossed in from another app is ignored).
//   - A custom URI scheme per app was rejected: WebKit keeps no cookies for custom schemes, has no
//     service workers or WebSocket on them, needs CORS opted in per scheme, and the shell would have
//     to serve every file itself instead of this gateway.
// The label is a hash of the lowercased app id, so it is always one valid DNS label whatever the
// id's length or characters; the gateway maps it back through the installed apps.
//
// Experiences load from `http://experience.localhost:7070`: a different site from the system
// origin, so they can read neither the system pages' storage nor their cookies.

export const APP_HOST_SUFFIX = ".app.localhost";
export const EXPERIENCE_HOST = "experience.localhost";
export const APP_TOKEN_COOKIE = "appmage_app";
export const EXTERNAL_TRUST = Object.freeze(["local", "store", "side-loaded"]);
// Never installable from outside the image: system app ids, whose names the shell and the
// permission defaults treat as built in.
export const RESERVED_ID_PREFIXES = Object.freeze(["org.appmage.", "com.appmage."]);

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const LABEL = /^[a-z2-7]{26}$/;

export function appHostLabel(appId) {
  const digest = createHash("sha256").update(String(appId).toLowerCase()).digest();
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

export function appOrigin(appId, port) {
  return `http://${appHostLabel(appId)}${APP_HOST_SUFFIX}:${port}`;
}

export function isReservedAppId(appId) {
  const lower = String(appId).toLowerCase();
  return RESERVED_ID_PREFIXES.some(prefix => lower.startsWith(prefix));
}

/**
 * Which origin a request was sent to: the system origin, one app's host, the Experience host, or
 * none of them ("invalid", answered with 404). Every host must use the gateway's own port, so the
 * Origin we compare against is exact.
 */
export function classifyHost(request, port) {
  const host = hostAndPort(request.headers.get("host") || new URL(request.url).host);
  if (!host || host.port !== Number(port)) return { kind: "invalid" };
  const { name } = host;
  if (name.endsWith(APP_HOST_SUFFIX)) {
    const label = name.slice(0, -APP_HOST_SUFFIX.length);
    return LABEL.test(label) ? { kind: "app", label, origin: `http://${name}:${port}` } : { kind: "invalid" };
  }
  if (name === EXPERIENCE_HOST) return { kind: "experience", origin: `http://${name}:${port}` };
  return { kind: LOOPBACK_NAMES.includes(name) ? "system" : "invalid" };
}

const PAGE_DESTINATIONS = new Set(["document", "iframe", "frame", "embed", "object"]);

/** WebKit's own record (Fetch Metadata) that a page of another origin or site made this request. */
export function fromAnotherSite(request) {
  const site = request.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin" && site !== "none";
}

/** Another site opening, framing or posting to a page, whatever the route. */
export function navigatedFromAnotherSite(request) {
  return fromAnotherSite(request)
    && (request.headers.get("sec-fetch-mode") === "navigate" || PAGE_DESTINATIONS.has(request.headers.get("sec-fetch-dest")));
}

/** On every system page: only the system origin may frame it. */
const SYSTEM_PAGE_HEADERS = Object.freeze({
  "content-security-policy": "frame-ancestors 'self'",
  "x-frame-options": "SAMEORIGIN",
});

/** A client file of the system origin: a page, by whatever path it was asked for, gets the page headers. */
export function asSystemFile(response, pathname) {
  // By path too: a 304 has no type, and its headers update the page the browser kept.
  const page = (response.headers.get("content-type") || "").startsWith("text/html") || /\.html?$/iu.test(pathname);
  return page ? withHeaders(response, SYSTEM_PAGE_HEADERS) : response;
}

/** Exactly this host's own Origin; a missing Origin (a native client) is judged by its token. */
export function sameOriginOnly(request, origin) {
  const supplied = request.headers.get("origin");
  return supplied === null || supplied === origin;
}

/**
 * The front end's `connect-src` from the app's granted network permission (app-spec §11.2
 * security 3): `network:<domain>` grants that domain over https/wss; a bare `network` grant is
 * for the backend only. Helper A's permission module may replace this; keep the name.
 */
export function connectSourcesFor(grants = []) {
  const sources = [];
  for (const grant of grants) {
    const match = /^network:([a-z0-9.-]+\.[a-z]{2,63})$/i.exec(String(grant));
    if (match) sources.push(`https://${match[1].toLowerCase()}`, `wss://${match[1].toLowerCase()}`);
  }
  return [...new Set(sources)];
}

export function appContentSecurityPolicy(origin, grants = []) {
  const ws = origin.replace(/^http:/, "ws:");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${ws} ${connectSourcesFor(grants).join(" ")}`.trim(),
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "child-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Headers on every response from an app host (audit F8). */
export function appSecurityHeaders(origin, grants = []) {
  return {
    "content-security-policy": appContentSecurityPolicy(origin, grants),
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // No Cross-Origin-Opener-Policy: WebKit puts a COOP page in its own browsing context group
    // and process, which would break the shared external pool (app-spec §11.2 security 2).
    // App windows cannot open or be opened by other pages anyway (the shell blocks pop-ups and
    // frame-ancestors is 'none').
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "interest-cohort=()",
  };
}

/**
 * An Experience reaches no other server (app-spec §11.2). Inline scripts, `blob:` scripts, eval and
 * WebAssembly are how the runtime loads projects and how the model and texture decoders work.
 */
export function experienceContentSecurityPolicy() {
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** The Experience origin's headers: no framing by other pages and no other server. */
export function experienceSecurityHeaders() {
  return {
    "x-frame-options": "DENY",
    "content-security-policy": experienceContentSecurityPolicy(),
    "x-content-type-options": "nosniff",
    // Same-origin requests keep their Referer: the gateway serves the person's projects only to
    // requests that come from this page (GatewayServer.fromExperiencePage).
    "referrer-policy": "same-origin",
  };
}

/** Copies `headers` onto a response (a new Response, since served file responses may be frozen). */
export function withHeaders(response, headers) {
  const merged = new Headers(response.headers);
  for (const [name, value] of Object.entries(headers)) merged.set(name, value);
  // No host here answers other origins.
  merged.delete("access-control-allow-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged });
}


/**
 * Installed external apps, read from the user's data home (AppPackages.js layout:
 * appmage/apps/<id>/state.json + versions/<n>/). Read by the account's own session
 * (session/OwnFiles.js); the gateway asks for the list (AccountFiles.js). Reads are cached briefly per uid.
 */
export class InstalledApps {
  // dataHomeFor: the account's data home (XDG_DATA_HOME, from the one resolver; user-home-persistence.md section 1b).
  constructor({ dataHomeFor = null, ttlMs = 2_000, clock = () => Date.now() } = {}) {
    this.dataHomeFor = dataHomeFor;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.cache = new Map();
  }

  async list(uid) {
    if (!/^[1-9][0-9]{0,9}$/.test(String(uid))) return [];
    const cached = this.cache.get(String(uid));
    if (cached && this.clock() - cached.at < this.ttlMs) return cached.apps;
    const apps = await this.read(uid);
    this.cache.set(String(uid), { at: this.clock(), apps });
    return apps;
  }

  /** The apps in the account's data home, read by the account's own session (session/OwnFiles.js). */
  async read(uid) {
    let dataHome;
    try { dataHome = await this.dataHomeFor(String(uid)); } catch { return []; }
    const root = path.join(dataHome, "appmage", "apps");
    let names = [];
    try { names = await readdir(root); } catch { names = []; }
    const apps = [];
    for (const name of names) {
      if (name.startsWith(".")) continue;
      try {
        // The account's own tree: never through a link, never a FIFO (OwnedFiles.js).
        const state = JSON.parse(await readOwnedText(root, path.join(name, "state.json"), uid));
        if (state.id !== name || isReservedAppId(name) || !EXTERNAL_TRUST.includes(state.trust)) continue;
        if (!Number.isInteger(Number(state.current))) continue;
        const versionRoot = path.join(root, name, "versions", String(Number(state.current)));
        const manifest = JSON.parse(await readOwnedText(root, path.join(name, "versions", String(Number(state.current)), "app.json"), uid));
        if (manifest.id !== name) continue;
        apps.push({
          id: name, name: manifest.name || name, kind: manifest.kind || "app", trust: state.trust,
          grants: Array.isArray(state.grants) ? state.grants.map(String) : [],
          launch: manifest.launch || null, versionRoot, version: Number(state.current), label: appHostLabel(name),
        });
      } catch {
        // A broken install is not served; AppPackages reports it.
      }
    }
    return apps;
  }

  // A miss reads the folder again once, so an app installed a moment ago opens at once.
  async byLabel(uid, label) {
    return this.#find(uid, app => app.label === label);
  }

  async byId(uid, appId) {
    return this.#find(uid, app => app.id === appId);
  }

  async #find(uid, match) {
    const found = (await this.list(uid)).find(match);
    if (found) return found;
    this.cache.delete(String(uid));
    return (await this.list(uid)).find(match) || null;
  }
}

/**
 * The app's own start page when its package has no src/client/index.html: one module script
 * (no inline script, so the CSP holds) that imports the manifest's launch component.
 */
export function bootScript(app) {
  const module = app.launch?.component?.module;
  const name = app.launch?.component?.export;
  if (typeof module !== "string" || typeof name !== "string" || module.includes("..") || !/^[A-Za-z_$][\w$]*$/.test(name)) {
    return "document.body.textContent = 'This app has no start page.';\n";
  }
  return `import { ${name} as Root } from ${JSON.stringify(`/${module.replace(/^\/+/, "")}`)};
const root = typeof Root === "function" && Root.prototype instanceof HTMLElement
  ? (customElements.get("app-root") || customElements.define("app-root", Root), document.createElement("app-root"))
  : null;
if (root) document.body.append(root);
else if (typeof Root === "function") new Root({ host: document.body });
`;
}

export function bootPage(app) {
  const title = String(app.name || app.id).replace(/[<&>"]/g, c => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>`
    + `<meta name="appmage-app-id" content="${String(app.id).replace(/[<&>"]/g, c => `&#${c.charCodeAt(0)};`)}">`
    + `<script type="module" src="/__appmage/boot.js"></script></head><body></body></html>`;
}
