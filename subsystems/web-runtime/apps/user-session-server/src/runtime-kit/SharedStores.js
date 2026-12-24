// The AI models and assets every account uses. Only root adds to them, and only what is proven
// (appmage_storage_server/shared_store.py): a proven file belongs to root and has mode 0644. Anything else under a
// name of the store (an entry from before 0.3.1 that root hasn't read yet, a link, another account's file) is not
// there. This is the one place that reads these folders; check-security-denylist.mjs keeps it so.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

const HASH = /^[0-9a-f]{64}$/u;
const PROVEN = 0o644;
const NAME = /^(?!\.{1,2}$)[^/\0]+$/u;

export class SharedStores {
  /** `root` and `owner` are given by tests only. */
  constructor({ root = "/var/lib/appmage", owner = 0 } = {}) {
    this.models = path.join(root, "ai-models");
    this.assets = path.join(root, "assets", "objects", "sha256");
    this.owner = owner;
  }

  #proven(info) {
    return info.isFile() && info.uid === this.owner && (info.mode & 0o7777) === PROVEN;
  }

  /** Root's own folder, in which nobody else can exchange an entry. */
  async #rootFolder(folder) {
    const info = await lstat(folder).catch(() => null);
    return Boolean(info?.isDirectory() && info.uid === this.owner && (info.mode & 0o022) === 0);
  }

  assetPath(hash) {
    return path.join(this.assets, hash);
  }

  /** {handle, info, path} of a proven asset, or null. The caller closes the handle. */
  async openAsset(hash) {
    if (!HASH.test(hash)) return null;
    const file = this.assetPath(hash);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!handle) return null;
    const info = await handle.stat().catch(() => null);
    if (info && this.#proven(info)) return { handle, info, path: file };
    await handle.close().catch(() => {});
    return null;
  }

  async hasAsset(hash) {
    const file = await this.openAsset(hash);
    await file?.handle.close().catch(() => {});
    return Boolean(file);
  }

  modelFolder(kind, id) {
    return path.join(this.models, kind, id);
  }

  /** Whether all `files` of a model are there and proven, and the folder that root unpacked them to. */
  async hasModel(kind, id, files, unpacked = null) {
    if (!files.length || ![kind, id, ...files, unpacked ?? "none"].every((name) => NAME.test(name))) return false;
    const folder = this.modelFolder(kind, id);
    if (!await this.#rootFolder(path.dirname(folder)) || !await this.#rootFolder(folder)) return false;
    if (unpacked && !await this.#rootFolder(path.join(folder, unpacked))) return false;
    for (const name of files) {
      const info = await lstat(path.join(folder, name)).catch(() => null);
      if (!info || !this.#proven(info)) return false;
    }
    return true;
  }
}
