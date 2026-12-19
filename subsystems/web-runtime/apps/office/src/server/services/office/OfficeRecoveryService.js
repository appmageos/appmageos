import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ensureDir, writeJsonAtomic, readJsonSafe, withFileLock } from "@appmage/app-sdk/server";

export class OfficeRecoveryService {
  constructor(appServer) {
    this.appServer = appServer;
    this.recoveryDir = path.join(os.homedir(), ".local", "state", "appmage", "office", "recovery");
  }
  snapshotPath(sessionId) {
    if (typeof sessionId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(sessionId))
      throw Object.assign(new Error("Invalid Office recovery identity"), { code: "INVALID_SESSION_ID" });
    return path.join(this.recoveryDir, sessionId + ".recovery.json");
  }
  async saveSnapshot({ sessionId, path: filePath, title, type, format, timestamp, data }) {
    const file = this.snapshotPath(sessionId);
    await ensureDir(this.recoveryDir);
    await withFileLock(file, () => writeJsonAtomic(file, { sessionId, path: filePath, title, type, format, timestamp: timestamp || Date.now(), data }, { mode: 0o600 }));
    return { success: true };
  }
  async clearSnapshot(sessionId) {
    const file = this.snapshotPath(sessionId);
    await withFileLock(file, () => fs.rm(file, { force: true }));
    return { success: true };
  }
  async listSnapshots() {
    let names;
    try { names = await fs.readdir(this.recoveryDir); }
    catch (error) { if (error.code === "ENOENT") return { snapshots: [] }; throw error; }
    const snapshots = [];
    for (const name of names.sort().filter(value => value.endsWith(".recovery.json"))) {
      const id = name.slice(0, -".recovery.json".length);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(id)) continue;
      const value = await readJsonSafe(this.snapshotPath(id));
      if (value && value.sessionId === id) snapshots.push(value);
    }
    return { snapshots };
  }
}
