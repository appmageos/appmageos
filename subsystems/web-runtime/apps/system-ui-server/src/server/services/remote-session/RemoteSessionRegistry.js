import { mkdir, readFile, readdir, rm, writeFile } from "fs/promises";
import path from "path";
import { idPath } from "../../../../../user-session-server/src/runtime-kit/index.js";

export default class RemoteSessionRegistry {
  constructor({ rootDir = "/run/appmage/remote-sessions" } = {}) {
    this.rootDir = rootDir;
    this.sessions = new Map();
  }

  async initialize() {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await this.load();
  }

  async load() {
    let entries = [];
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const filePath = path.join(this.rootDir, entry.name, "state.json");
        const state = JSON.parse(await readFile(filePath, "utf8"));
        if (state?.sessionId) this.sessions.set(state.sessionId, state);
      } catch {
        // Ignore stale or partial runtime records.
      }
    }
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  list() {
    return [...this.sessions.values()];
  }

  async upsert(session) {
    const normalized = {
      ...session,
      updatedAt: new Date().toISOString()
    };
    const dir = idPath(this.rootDir, normalized.sessionId);
    this.sessions.set(normalized.sessionId, normalized);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, "state.json"), JSON.stringify(normalized, null, 2), "utf8");
    return normalized;
  }

  async patch(sessionId, patch) {
    const current = this.get(sessionId);
    if (!current) return null;
    return this.upsert({ ...current, ...patch });
  }

  async remove(sessionId) {
    this.sessions.delete(sessionId);
    await rm(path.join(idPath(this.rootDir, sessionId), "state.json"), { force: true });
  }
}
