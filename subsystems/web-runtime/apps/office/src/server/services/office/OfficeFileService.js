import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { savedOrInPlace, writeAtomic, withFileLock } from "@appmage/app-sdk/server";

export class OfficeFileService {
  constructor(appServer) { this.appServer = appServer; }
  resolveHomePath(inputPath) {
    if (!inputPath) return "";
    return inputPath.startsWith("~") ? path.join(os.homedir(), inputPath.slice(1)) : path.resolve(inputPath);
  }
  async stat(filePath) {
    try {
      const value = await fs.stat(this.resolveHomePath(filePath));
      return { exists: true, size: value.size, mtime: value.mtimeMs, inode: value.ino, isReadOnly: !(value.mode & 0o200) };
    } catch (error) { if (error.code === "ENOENT") return { exists: false }; throw error; }
  }
  async readFile(filePath) {
    const handle = await fs.open(this.resolveHomePath(filePath), "r");
    try {
      const value = await handle.stat(), bytes = await handle.readFile();
      const plain = [".txt", ".md", ".csv", ".tsv", ".json"].includes(path.extname(filePath).toLowerCase());
      return { content: plain ? bytes.toString("utf8") : "data:application/octet-stream;base64," + bytes.toString("base64"),
        stat: { size: value.size, mtime: value.mtimeMs, inode: value.ino } };
    } finally { await handle.close(); }
  }
  async writeFileAtomic(filePath, content, _format, expectedMtime = null) {
    const fullPath = this.resolveHomePath(filePath);
    return withFileLock(fullPath, async () => {
      const current = await this.stat(fullPath);
      if (expectedMtime !== null && (!current.exists || Math.abs(current.mtime - expectedMtime) > 100))
        throw Object.assign(new Error("Document changed outside Office"), { code: "DOCUMENT_CHANGED" });
      const data = typeof content === "string" && content.startsWith("data:")
        ? Buffer.from(content.slice(content.indexOf(",") + 1), "base64")
        : typeof content === "object" && content !== null ? JSON.stringify(content, null, 2) : String(content);
      // In place without the disk's confirmation: the document is saved, and the next save needs its new time.
      const confirmed = await savedOrInPlace(writeAtomic(fullPath, data));
      const value = await this.stat(fullPath);
      return { success: true, stat: { size: value.size, mtime: value.mtime, inode: value.inode }, ...(confirmed ? {} : { notConfirmed: true }) };
    });
  }
}
