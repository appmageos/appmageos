/**
 * The photo beside a name on the sign-in screen (privilege-elevation-and-root-execution.md, "Photos on the sign-in
 * screen"): a copy the person chose to give. Root1 keeps it and takes only the caller's own.
 */
import path from "node:path";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";

export const SIGN_IN_PHOTO_DIR = "/var/lib/appmage/sign-in-photos";
export const SIGN_IN_PHOTO_ROUTE = "/assets/sign-in-photos/:uid";
export const MAX_PHOTO_BYTES = 1024 * 1024;

export class SignInPhotos {
  /** @param {{root1: () => Promise<{run: Function}>, dir?: string, workDir?: string}} options */
  constructor({ root1, dir = SIGN_IN_PHOTO_DIR, workDir = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, "appmage") }) {
    Object.assign(this, { root1, dir, workDir });
  }

  /** The file of an account, or null for anything that is not a UID. */
  file(uid) { return /^\d{1,10}$/u.test(String(uid)) ? path.join(this.dir, `${uid}.png`) : null; }

  /** The address the pages show, new after each change, or null: the initial is shown then. */
  async url(uid) {
    const file = this.file(uid);
    const found = file && await stat(file).catch(() => null);
    return found?.isFile() ? `/assets/sign-in-photos/${uid}?v=${Math.trunc(found.mtimeMs)}` : null;
  }

  async _ask(args) { await (await this.root1()).run(args, { timeout: 30_000, domain: "Sign-in photo" }); }

  /** `png` as base64, the picture Settings drew anew. */
  async set(png) {
    const bytes = Buffer.from(String(png), "base64");
    if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) throw Object.assign(new Error("The photo is empty or too large."), { code: "INVALID_PARAMS" });
    // The session agent opens it too, so not a private /tmp.
    const folder = await mkdtemp(path.join(this.workDir, "sign-in-photo-"));
    try {
      const file = path.join(folder, "photo.png");
      await writeFile(file, bytes, { mode: 0o600 });
      await this._ask(["sign-in-photo-set", file]);
    } finally { await rm(folder, { recursive: true, force: true }); }
  }

  /** One's own, or as an administrator the one of `uid`. */
  async remove(uid = null) { await this._ask(["sign-in-photo-remove", ...(uid === null ? [] : [String(uid)])]); }
}

/** Serves a photo to the sign-in screen and the desktops. */
export function signInPhotoHandler(photos = new SignInPhotos({})) {
  return async (req, res) => {
    const file = photos.file(req.params?.uid);
    if (!file || !await photos.url(req.params.uid)) return res.status(404).send("No photo");
    res.set("Cache-Control", "no-store");
    res.set("Content-Type", "image/png");
    return res.sendFile(file);
  };
}
