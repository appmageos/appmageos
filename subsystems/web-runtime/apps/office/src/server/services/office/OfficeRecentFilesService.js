import path from "node:path";
import os from "node:os";
import { BaseService, readJsonSafe, writeJsonAtomic, withFileLock } from "@appmage/app-sdk/server";

export class OfficeRecentFilesService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this.storageFile = path.join(os.homedir(), ".local", "state", "appmage", "office", "recent.json");
  }
  async getRecentFiles() {
    const value = await readJsonSafe(this.storageFile, [], { quarantineCorrupt: true });
    return { files: Array.isArray(value) ? value : [] };
  }
  async recordRecentFile({ path: filePath, title, type, format, timestamp }) {
    return withFileLock(this.storageFile, async () => {
      const { files } = await this.getRecentFiles();
      const next = [{ path: filePath, title, type, format, timestamp: timestamp || Date.now(), pinned: false }, ...files.filter(row => row.path !== filePath)].slice(0, 30);
      await writeJsonAtomic(this.storageFile, next, { mode: 0o600 });
      return { success: true };
    });
  }
}
