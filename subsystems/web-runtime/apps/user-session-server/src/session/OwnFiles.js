// The account's own files that pages show: chat media, Experience projects, installed apps. The gateway
// serves HTTP to every local program and can open none of them, so it asks the session, which opens them as
// the account itself. The route answers the gateway only (OWN_FILES_HEADER, set by gateway/AccountFiles.js and
// taken off every request from outside): what a page may see, and on which origin, is decided there.
import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AssetServer, NO_STORE } from "../gateway/AssetServer.js";
import { InstalledApps } from "../gateway/AppOrigins.js";
import { openOwnedFile, ownedFileBody } from "../gateway/OwnedFiles.js";
import { INERT_HEADERS, mediaTypeOf } from "../shared/inert-files.js";
import { OWN_FILES_HEADER, OWN_FILES_PATH } from "../shared/own-files.js";

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const notFound = () => new Response("Not found", { status: 404 });

export class OwnFiles {
  constructor({ dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), uid = process.getuid(), appMounts = "/run/appmage/apps", mountOwner = 0 } = {}) {
    Object.assign(this, { dataHome, uid, appMounts, mountOwner });
    this.apps = new InstalledApps({ dataHomeFor: () => dataHome });
    this.projects = new AssetServer({ root: path.join(dataHome, "appmage", "experience", "projects"), cacheControl: NO_STORE, ownerUid: uid });
  }

  async handle(request) {
    if (request.headers.get(OWN_FILES_HEADER) !== "1") return Response.json({ error: "Forbidden" }, { status: 403 });
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
    const [, area, rest] = /^\/([a-z-]+)(\/.*)?$/u.exec(new URL(request.url).pathname.slice(OWN_FILES_PATH.length)) || [];
    // Read each time: the gateway keeps the short cache, and reads again for an app installed a moment ago.
    if (area === "apps") return Response.json({ apps: await this.apps.read(String(this.uid)) });
    if (area === "chat-media") return await this.#data(["chat", "media"], rest, request) || notFound();
    if (area === "contact-photos") return await this.#data(["contacts", "blobs", "photos"], rest, request) || notFound();
    if (area === "experience-projects") return await this.projects.serve(rest || "/", request) || notFound();
    if (area === "app-folder" || area === "app-image") return await this.#app(area === "app-image", rest, request) || notFound();
    return notFound();
  }

  /** A received file, or a contact's picture: its type is what its first bytes show, and it is only ever data. */
  async #data(folder, rest, request) {
    let name;
    try { name = decodeURIComponent(String(rest || "").slice(1)); } catch { return null; }
    if (!name || name.includes("/") || name.includes("\0") || name === "." || name === "..") return null;
    // protected-place: only read here; the folders the callers name are the registered chat and contact stores
    const file = await openOwnedFile(path.join(this.dataHome, "appmage", ...folder), name, this.uid);
    if (!file) return null;
    const head = Buffer.alloc(16);
    const { bytesRead } = await file.handle.read(head, 0, head.length, 0);
    const headers = { ...INERT_HEADERS, "Content-Type": mediaTypeOf(head.subarray(0, bytesRead)) || "application/octet-stream",
      "Cache-Control": "private, max-age=86400", "Content-Length": String(file.info.size) };
    if (request.method !== "HEAD") return new Response(ownedFileBody(file), { headers });
    await file.handle.close().catch(() => {});
    return new Response(null, { headers });
  }

  /** `/<id>/<slot>/<path>` of an app: Root1's read-only mount of its image, or its version folder. */
  async #app(image, rest, request) {
    const [, id, slot, file] = /^\/([^/]+)\/([1-9][0-9]{0,8})(\/.*)$/u.exec(rest || "") || [];
    if (!id || !APP_ID.test(id)) return null;
    const index = "src/client/index.html";
    if (!image) return new AssetServer({ root: path.join(this.dataHome, "appmage", "apps", id, "versions", slot), index, ownerUid: this.uid }).serve(file, request);
    const mounts = path.join(this.appMounts, String(this.uid));
    const info = await lstat(mounts).catch(() => null);
    if (!info?.isDirectory() || info.uid !== this.mountOwner) return null;
    return new AssetServer({ root: path.join(mounts, `${id}@${slot}`), index }).serve(file, request);
  }
}
