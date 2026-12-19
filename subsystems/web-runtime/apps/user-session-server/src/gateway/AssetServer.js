import { realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { openOwnedFile, ownedFileBody } from "./OwnedFiles.js";

const MIME = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

// The OS's own files may be kept and revalidated: WebKit keeps a module or stylesheet
// in its memory cache and asks again with If-None-Match (the ETag below, size + mtime), so the
// next window that loads it gets a 304 instead of the whole file -- and a file changed by an
// update or a dev sync changes its ETag, so it is never served stale. "no-store" forbade even
// the memory cache, so every window fetched and parsed every file again.
export const REVALIDATE = "no-cache";
// Files that must never be kept at all (a live-reloaded Experience project module).
export const NO_STORE = "no-store, no-cache, must-revalidate, max-age=0";

export class AssetServer {
  // ownerUid: the root is a tree an account controls (its Experience projects) and the gateway is
  // root: every file is opened without following a link and must be that account's own regular
  // file (OwnedFiles.js).
  constructor({ root, index = "index.html", cacheControl = REVALIDATE, ownerUid = null }) {
    if (!root) throw new TypeError("AssetServer requires a root");
    this.root = resolve(root);
    this.ownerUid = ownerUid;
    this.index = index;
    this.cacheControl = cacheControl;
  }

  async resolve(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0") || decoded.split("/").includes("..")) return null;
    const relative = decoded.replace(/^\/+/, "") || this.index;
    const candidate = resolve(this.root, relative);
    if (!isInside(this.root, candidate)) return null;
    try {
      const canonical = await realpath(candidate);
      const canonicalRoot = await realpath(this.root);
      return isInside(canonicalRoot, canonical) ? canonical : null;
    } catch {
      return null;
    }
  }

  async serve(pathname, request) {
    const path = await this.resolve(pathname);
    if (!path) return null;
    if (this.ownerUid !== null) return this.#serveOwned(path, request);
    const file = Bun.file(path);
    if (!(await file.exists()) || file.type === "inode/directory") return null;

    const etag = `W/"${file.size}-${file.lastModified}"`;
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: new Headers({
          "cache-control": this.cacheControl,
          "access-control-allow-origin": "*",
          "etag": etag,
        }),
      });
    }

    const headers = new Headers({
      "cache-control": this.cacheControl,
      "content-type": MIME[extname(path).toLowerCase()] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "*",
      "etag": etag,
    });
    return new Response(request.method === "HEAD" ? null : file, { headers });
  }

  async #serveOwned(path, request) {
    const file = await openOwnedFile(this.root, path, this.ownerUid);
    if (!file) return null;
    const etag = `W/"${file.info.size}-${file.info.mtimeMs}"`;
    const headers = new Headers({
      "cache-control": this.cacheControl,
      "content-type": MIME[extname(file.path).toLowerCase()] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "*",
      "etag": etag,
    });
    if (request.method === "HEAD" || request.headers.get("if-none-match") === etag) {
      await file.handle.close().catch(() => {});
      return new Response(null, { status: request.method === "HEAD" ? 200 : 304, headers });
    }
    headers.set("content-length", String(file.info.size));
    return new Response(ownedFileBody(file), { headers });
  }
}
