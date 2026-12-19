// Each app's own settings and view state, one JSON file per app per user
// (<user config>/app-state/<appId>.json). Apps declare which properties are their state
// (static rememberedState); the shared client part (app-shell/AppViewState.js) reads and saves
// them through AppStateRpc. Design: project/docs/architecture/design/ui/window-memory-snapping-and-app-state.md
import path from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../user-session-server/src/runtime-kit/AtomicPersistence.js";

export const MAX_APP_STATE_BYTES = 256 * 1024;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export class AppStateError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function appStatePath(configDir, appId) {
  if (!APP_ID.test(String(appId || ""))) throw new AppStateError("INVALID_INPUT", "appId must be an app id like org.appmage.Calculator.");
  return path.join(configDir, "app-state", `${appId}.json`);
}

/** The stored state of an app ({} when none). */
export async function readAppState(configDir, appId) {
  const stored = await readJsonSafe(appStatePath(configDir, appId), null);
  return stored && typeof stored.state === "object" && !Array.isArray(stored.state) ? stored.state : {};
}

/** Replace an app's stored state (a plain object of JSON values, at most 256 KB). */
export async function writeAppState(configDir, appId, state, now = Date.now()) {
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new AppStateError("INVALID_INPUT", "state must be an object.");
  const json = JSON.stringify(state);
  if (Buffer.byteLength(json, "utf8") > MAX_APP_STATE_BYTES) throw new AppStateError("TOO_LARGE", `An app's state is at most ${MAX_APP_STATE_BYTES / 1024} KB.`);
  const file = appStatePath(configDir, appId);
  await mkdir(path.dirname(file), { recursive: true });
  await withFileLock(file, () => writeJsonAtomic(file, { version: 1, appId, savedAt: new Date(now).toISOString(), state: JSON.parse(json) }));
  return { ok: true, bytes: Buffer.byteLength(json, "utf8") };
}

export async function clearAppState(configDir, appId) {
  const file = appStatePath(configDir, appId);
  await withFileLock(file, () => rm(file, { force: true }));
  return { ok: true, verified: true, appId };
}
