import { randomUUID, createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { mediaTypeOf } from "../../../../user-session-server/src/shared/inert-files.js";

/** Where a page gets a picture chosen here (GatewayServer; session/OwnFiles.js opens it as the account). */
export const CONTACT_PHOTO_URL = "/api/contacts/photo/";
const MAX_BYTES = 512 * 1024;
const ENDINGS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const HOUR_MS = 60 * 60_000;

/** The pictures a person chose for contacts: small files on this computer, named by their content. */
export class ContactPhotos {
  constructor(dir) { this.dir = dir; }

  /** @param {string} dataUrl a small JPEG, PNG or WebP @returns {Promise<string>} the picture's address for pages */
  async keep(dataUrl) {
    const [, encoded] = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(dataUrl) || [];
    const bytes = Buffer.from(encoded || "", "base64");
    const ending = ENDINGS[mediaTypeOf(bytes.subarray(0, 16))];
    if (!ending || bytes.length > MAX_BYTES) throw Object.assign(new Error("The picture must be a small JPEG, PNG or WebP"), { code: "INVALID_COMMAND_INPUT" });
    const name = `${createHash("sha256").update(bytes).digest("hex")}.${ending}`;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const part = path.join(this.dir, `.${randomUUID()}.part`);
    try {
      await writeFile(part, bytes, { flag: "wx", mode: 0o600 });
      await rename(part, path.join(this.dir, name));
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    return CONTACT_PHOTO_URL + name;
  }

  /** Removes pictures no contact has any more. A new one may not be saved with its contact yet, so it stays. */
  async sweep(used, now = Date.now()) {
    const names = new Set([...used].filter((url) => String(url).startsWith(CONTACT_PHOTO_URL)).map((url) => url.slice(CONTACT_PHOTO_URL.length)));
    for (const name of await readdir(this.dir).catch(() => [])) {
      if (names.has(name)) continue;
      const file = path.join(this.dir, name), info = await stat(file).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > HOUR_MS) await rm(file, { force: true });
    }
  }
}
