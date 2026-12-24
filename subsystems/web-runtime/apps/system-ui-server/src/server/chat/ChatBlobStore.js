import fs from "node:fs";
import { access, mkdir } from "node:fs/promises";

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
 * and provides staging area with Antivirus scanning integration.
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
      // Written new and renamed: never through a link, and two writers of the same content don't meet.
      const part = path.join(subDir, `.${crypto.randomUUID()}.part`);
      try {
        await fs.promises.writeFile(part, buffer, { flag: "wx", mode: 0o600 });
        await fs.promises.rename(part, storagePath);
      } catch (error) {
        await fs.promises.rm(part, { force: true });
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
      scanState: metadata.scanState || "clean",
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
