import fs from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import crypto from "crypto";

/**
 * ChatBlobStore
 * Manages media, audio/voice notes, and document attachments for Unified Chat.
 * Utilizes content-addressed storage (SHA-256) under ~/.local/share/appmage/chat/blobs/
 * and provides a staging area. Nothing scans the files yet, so none is recorded as clean.
 */
export class ChatBlobStore {
  constructor(options = {}) {
    this.baseDir = options.baseDir || path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME || "/root", ".local", "share"), "appmage", "chat");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.stagingDir = path.join(this.baseDir, "staging");
  }

  async init() {
    await mkdir(this.blobsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
  }

  /** Where a received file of this name really is, or null: a plain name only, and a file inside the media folder, not behind a link that leads out. */
  async mediaFile(name) {
    if (typeof name !== "string" || !name || /[/\\\0]/u.test(name) || name === "." || name === "..") return null;
    try {
      const folder = await realpath(path.join(this.baseDir, "media"));
      const file = await realpath(path.join(folder, name));
      return path.dirname(file) === folder && (await stat(file)).isFile() ? file : null;
    } catch { return null; }
  }

  computeSha256(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
  }

  async storeBlob(bufferOrPath, metadata = {}) {
    let buffer;
    if (typeof bufferOrPath === "string") {
      buffer = await fs.promises.readFile(bufferOrPath);
    } else {
      buffer = bufferOrPath;
    }

    const sha256 = this.computeSha256(buffer);
    const subDir = path.join(this.blobsDir, sha256.slice(0, 2));
    await mkdir(subDir, { recursive: true, mode: 0o700 });

    // The name may come from a sender: only a plain ending of it is used, for the type a page gets the file as.
    const ending = path.extname(String(metadata.originalFilename || ""));
    const ext = /^\.[A-Za-z0-9]{1,12}$/u.test(ending) ? ending : "";
    const fileName = `${sha256}${ext}`;
    const storagePath = path.join(subDir, fileName);

    if (!(await fileExistsSafe(storagePath))) {
      // Complete or not there: a file cut short by a full disk must not pass for this content later. Written new and
      // renamed: never through a link, and two writers of the same content don't meet.
      const part = path.join(subDir, `.${crypto.randomUUID()}.part`);
      try {
        await fs.promises.writeFile(part, buffer, { flag: "wx", mode: 0o600, flush: true });
        await fs.promises.rename(part, storagePath);
      } catch (error) {
        await fs.promises.rm(part, { force: true }).catch(() => {});
        throw error;
      }
    }

    const blobId = metadata.id || crypto.randomUUID();
    return {
      id: blobId,
      sha256,
      mimeType: metadata.mimeType || "application/octet-stream",
      originalFilename: metadata.originalFilename || fileName,
      size: buffer.length,
      storagePath,
      downloadState: "available",
      scanState: metadata.scanState || "not-scanned",
      width: metadata.width || null,
      height: metadata.height || null,
      durationMs: metadata.durationMs || null,
      createdAt: new Date().toISOString(),
      lastAccessAt: new Date().toISOString()
    };
  }

  async getBlobBuffer(storagePath) {
    if (!storagePath || !(await fileExistsSafe(storagePath))) {
      throw new Error(`Blob not found at path: ${storagePath}`);
    }
    return fs.promises.readFile(storagePath);
  }
}
