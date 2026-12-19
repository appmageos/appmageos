import { open } from "node:fs/promises";
import { constants } from "node:fs";

// Missing files may use defaults; corruption/permission failures never do.
export async function readSettingsObjectStrict(filePath, { maxBytes = 1024 * 1024 } = {}) {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Object.assign(new Error("Settings file is not a bounded regular file"), { code: "INVALID_SETTINGS" });
    const bytes = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw Object.assign(new Error("Settings file exceeds size bound"), { code: "INVALID_SETTINGS" });
    let value;
    try { value = JSON.parse(bytes.subarray(0, offset).toString("utf8")); }
    catch { throw Object.assign(new Error("Settings file contains invalid JSON"), { code: "INVALID_SETTINGS" }); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("Settings must be an object"), { code: "INVALID_SETTINGS" });
    return value;
  } finally { await handle.close(); }
}
