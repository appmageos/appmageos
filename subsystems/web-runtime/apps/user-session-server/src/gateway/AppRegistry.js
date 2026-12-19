import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { badRequest } from "./GatewayErrors.js";

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function normalizeEntry(appId, entry) {
  if (!APP_ID.test(appId)) throw badRequest(`Invalid registered app id: ${appId}`);
  if (!entry || !["static", "proxy"].includes(entry.mode)) {
    throw badRequest(`Invalid mode for registered app: ${appId}`);
  }
  if (entry.mode === "static" && !entry.root) throw badRequest(`Static app ${appId} has no root`);
  if (entry.mode === "proxy" && !entry.socket) throw badRequest(`Proxy app ${appId} has no socket`);
  return Object.freeze({
    id: appId,
    mode: entry.mode,
    root: entry.root ? resolve(entry.root) : null,
    socket: entry.socket || null,
    public: entry.public === true,
  });
}

export class AppRegistry {
  constructor(entries = {}) {
    this.entries = new Map(Object.entries(entries).map(([id, entry]) => [id, normalizeEntry(id, entry)]));
  }

  get(appId) {
    return this.entries.get(appId) || null;
  }

  static async fromFile(path) {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return new AppRegistry(parsed.apps || parsed);
  }
}
