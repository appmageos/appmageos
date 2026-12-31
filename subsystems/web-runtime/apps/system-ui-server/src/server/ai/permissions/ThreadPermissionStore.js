// Per-thread override of the global permission policy (PermissionPolicyStore) -- e.g. a
// user marking "always allow shell" for one specific conversation without changing the
// system-wide default. Scoped to the current OS user's own home directory, same
// per-user/per-thread storage convention as JsonThreadStore.js:
// ~/.config/appmage/ai-agent/thread-permissions/<threadId>.json
//
// A missing category (or a missing file entirely) means "inherit the global default" --
// this store only ever holds explicit overrides, never a full copy of the defaults, so
// changing the global default later is immediately visible to every thread that hasn't
// explicitly overridden that category.
import path from "path";
import { PERMISSION_CATEGORIES, isValidPolicyValue } from "./PermissionCategories.js";
import { RUN_MODES, defaultRunMode } from "./PermissionProfiles.js";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import fs from "fs/promises";
import { createHash } from "node:crypto";
import { fileKey } from "../../helpers/file-key.js";

// Each thread kept its own full copy of its permission profile (~20 KB of rules),
// so 15,000 conversations were 380 MB of one profile repeated (2026-12-16 test laptop). A thread's
// file now names its copy by content hash ({ profileRef }) and each distinct copy is stored once
// in PROFILES_DIR. A thread's copy still never changes when its source profile does: a changed
// profile is a different hash. Files written before keep working and are rewritten on the next
// change to them, or by compactAll() once per user.
const PROFILES_DIR = ".profiles";
const COMPACTED_MARKER = ".compacted-v1";
const HASH = /^[0-9a-f]{64}$/u;
const canonical = (value) => (Array.isArray(value)
  ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
    : JSON.stringify(value));

export class ThreadPermissionStore extends BaseClass {
  constructor(userConfigDir, appServer = null) {
    super(appServer);
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.dir = path.join(userConfigDir, "ai-agent", "thread-permissions");
  }

  _pathFor(threadId) {
    return path.join(this.dir, `${fileKey(threadId)}.json`);
  }

  /** Returns only the explicit overrides for this thread (e.g. { shell: "auto" }), NOT
   * merged with global defaults -- callers combine this with PermissionPolicyStore.read()
   * themselves (see AIAgentService.resolvePermissionPolicy). */
  async getOverrides(threadId) {
    const raw = await this.readJson(this._pathFor(threadId), {}, { quarantineCorrupt: true });
    const overrides = {};
    for (const category of PERMISSION_CATEGORIES) {
      if (isValidPolicyValue(raw?.[category])) overrides[category] = raw[category];
    }
    return overrides;
  }

  /** @param {string} category - one of PERMISSION_CATEGORIES.
   * @param {"approval"|"auto"|null} value - null clears the override (reverts to
   * inheriting the global default for this category). */
  async setOverride(threadId, category, value) {
    if (!PERMISSION_CATEGORIES.includes(category)) {
      throw new Error(`Unknown permission category '${category}'.`);
    }
    if (value !== null && value !== undefined && !isValidPolicyValue(value)) {
      throw new Error(`Invalid permission value '${value}' for category '${category}'.`);
    }
    // Merge into the raw file: it also holds the thread's profile copy and run mode.
    await this._update(threadId, (raw) => {
      if (value === null || value === undefined) delete raw[category];
      else raw[category] = value;
    });
    return this.getOverrides(threadId);
  }

  /** The thread's own copy of its permission profile (null = the user's default),
   * its run mode, and when auto mode fell back to asking. */
  async getProfileState(threadId) {
    const raw = await this.readJson(this._pathFor(threadId), {}, { quarantineCorrupt: true });
    return {
      profile: await this._profileOf(raw),
      mode: RUN_MODES.includes(raw?.mode) ? raw.mode : defaultRunMode(threadId),
      autoFallback: raw?.autoFallback || null,
    };
  }

  /** Throws when what is stored for this conversation can't be read whole, instead of going on with the defaults. */
  async assertReadable(threadId) {
    // Read directly: readJson answers with the defaults when the file is empty.
    const raw = await fs.readFile(this._pathFor(threadId), "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return {}; throw error; });
    if (raw?.profileRef && !(await this._profileOf(raw))) throw new Error("The conversation's permission profile is missing.");
  }

  /** Stores (or with null clears) fields of the thread's profile state. */
  async setProfileState(threadId, patch) {
    await this._update(threadId, (raw) => {
      for (const key of ["profile", "mode", "autoFallback"]) {
        if (!(key in patch)) continue;
        if (patch[key] === null) delete raw[key];
        else raw[key] = patch[key];
      }
      if (raw.mode && !RUN_MODES.includes(raw.mode)) throw new Error(`Unknown run mode '${raw.mode}'.`);
    });
    return this.getProfileState(threadId);
  }

  /** Read, change and write the thread's file as one step. Without the lock two writers lose
   * each other's field: a new chat's first state read copies the default profile in while the
   * person picks Auto, and the mode was dropped (2026-12-09 showcase rehearsal). */
  async _update(threadId, change) {
    const file = this._pathFor(threadId);
    return this.withFileLock(file, async () => {
      const raw = await this.readJson(file, {}, { quarantineCorrupt: true });
      // The change sees the profile as an object, whether stored inline or by reference.
      const stored = await this._profileOf(raw);
      if (stored) raw.profile = stored;
      delete raw.profileRef;
      change(raw);
      await this.writeJson(file, await this._withProfileRef(raw), { mode: 0o600 });
    });
  }

  /** The thread's profile copy from its file: by reference, or inline (files written before). */
  async _profileOf(raw) {
    if (raw?.profile && typeof raw.profile === "object") return raw.profile;
    if (typeof raw?.profileRef !== "string" || !HASH.test(raw.profileRef)) return null;
    const profile = await this.readJson(path.join(this.dir, PROFILES_DIR, `${raw.profileRef}.json`), null);
    return profile && typeof profile === "object" && !Array.isArray(profile) ? profile : null;
  }

  /** The file to write: an inline profile replaced by a reference to its one stored copy. */
  async _withProfileRef(raw) {
    if (!raw?.profile || typeof raw.profile !== "object") return raw;
    const text = canonical(raw.profile);
    const hash = createHash("sha256").update(text).digest("hex");
    const target = path.join(this.dir, PROFILES_DIR, `${hash}.json`);
    try {
      await fs.access(target);
    } catch {
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await this.writeJson(target, raw.profile, { mode: 0o600 });
    }
    const { profile, ...rest } = raw;
    return { ...rest, profileRef: hash };
  }

  /**
   * Once per user: rewrites every thread file still holding an inline profile copy as a
   * reference. Never changes what any thread's profile is. Returns { rewritten, bytesBefore }.
   */
  async compactAll() {
    const marker = path.join(this.dir, PROFILES_DIR, COMPACTED_MARKER);
    try { await fs.access(marker); return { rewritten: 0, skipped: true }; } catch {}
    let names = [];
    try { names = await fs.readdir(this.dir); } catch { return { rewritten: 0 }; }
    let rewritten = 0;
    let bytesBefore = 0;
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const file = path.join(this.dir, name);
      try {
        const info = await fs.stat(file);
        const raw = await this.readJson(file, null);
        if (!raw?.profile || typeof raw.profile !== "object") continue;
        await this.withFileLock(file, async () => {
          const current = await this.readJson(file, null);
          if (!current?.profile || typeof current.profile !== "object") return;
          await this.writeJson(file, await this._withProfileRef(current), { mode: 0o600 });
        });
        rewritten += 1;
        bytesBefore += info.size;
      } catch (error) {
        this.log.warn("ThreadPermissionStore: a thread file was not compacted", { file: name, error: error?.message });
      }
    }
    await fs.mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
    await this.writeJson(marker, { version: 1, at: Date.now(), rewritten }, { mode: 0o600 });
    if (rewritten) this.log.info("ThreadPermissionStore: profile copies stored once", { rewritten, bytesBefore });
    return { rewritten, bytesBefore };
  }

  /** Drops every override for a thread at once -- used when the thread itself is
   * deleted, so a later reuse of the same thread id never inherits stale settings.
   * Throws when the file is still there afterwards. */
  async deleteAll(threadId) {
    await fs.rm(this._pathFor(threadId), { force: true });
  }
}
