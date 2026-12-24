import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { openOwnedFile, ownedFileBody } from "./OwnedFiles.js";
import { SharedStores } from "../runtime-kit/SharedStores.js";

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
// in its memory cache and asks again with If-None-Match (the ETag below), so the
// next window that loads it gets a 304 instead of the whole file -- and a file changed by an
// update or a dev sync changes its ETag, so it is never served stale. "no-store" forbade even
// the memory cache, so every window fetched and parsed every file again.
export const REVALIDATE = "no-cache";
// Files that must never be kept at all (a live-reloaded Experience project module).
export const NO_STORE = "no-store, no-cache, must-revalidate, max-age=0";

const WHOLE_FILE_BYTES = 8 * 1024 * 1024;

/**
 * What a page's cache compares. Files in an app's signed image carry no date (mkfs.erofs -T0), so size and
 * date would call an updated file of the same size unchanged, and the app would go on running its old code.
 * Such a file is told apart by its content; a large one gets no tag and is sent again.
 */
async function etagOf(size, modified, read) {
  if (modified > 0) return `W/"${size}-${modified}"`;
  if (size > WHOLE_FILE_BYTES) return null;
  return `W/"${createHash("sha256").update(await read()).digest("base64url")}"`;
}

export class AssetServer {
  // ownerUid: the root is a tree of one account, served by its session (session/OwnFiles.js): every
  // file is opened without following a link and must be that account's own regular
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
    if (this.ownerUid !== null) return this.serveOpened(await openOwnedFile(this.root, path, this.ownerUid), request);
    const file = Bun.file(path);
    if (!(await file.exists()) || file.type === "inode/directory") return null;

    const etag = await etagOf(file.size, file.lastModified, () => file.bytes());
    const ifNoneMatch = request.headers.get("if-none-match");
    if (etag && ifNoneMatch === etag) {
      return new Response(null, {
        status: 304,
        headers: new Headers({
          "cache-control": this.cacheControl,
          "etag": etag,
        }),
      });
    }

    const headers = new Headers({
      "cache-control": this.cacheControl,
      "content-type": MIME[extname(path).toLowerCase()] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      ...(etag ? { etag } : {}),
    });
    return new Response(request.method === "HEAD" ? null : file, { headers });
  }

  /** Answer with a file that is open already, {handle, info, path}, and close it. */
  async serveOpened(file, request) {
    if (!file) return null;
    const small = file.info.size <= WHOLE_FILE_BYTES;
    let bytes = null;
    const read = async () => (bytes ??= await file.handle.readFile());
    let etag;
    try { etag = await etagOf(file.info.size, file.info.mtimeMs, read); } catch (error) { await file.handle.close().catch(() => {}); throw error; }
    const headers = new Headers({
      "cache-control": this.cacheControl,
      "content-type": MIME[extname(file.path).toLowerCase()] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      ...(etag ? { etag } : {}),
    });
    if (request.method === "HEAD" || (etag && request.headers.get("if-none-match") === etag)) {
      await file.handle.close().catch(() => {});
      return new Response(null, { status: request.method === "HEAD" ? 200 : 304, headers });
    }
    // Page files are read at once, so no open file waits for a page that stopped listening.
    if (small) {
      try { return new Response(await read(), { headers }); } finally { await file.handle.close().catch(() => {}); }
    }
    headers.set("content-length", String(file.info.size));
    return new Response(ownedFileBody(file), { headers });
  }
}

/** The assets every account uses, each under its hash (/<sha256>). */
export class SharedAssetServer extends AssetServer {
  constructor(stores = new SharedStores()) {
    super({ root: stores.assets });
    this.stores = stores;
  }

  async serve(pathname, request) {
    return this.serveOpened(await this.stores.openAsset(pathname.replace(/^\//u, "")), request);
  }
}
