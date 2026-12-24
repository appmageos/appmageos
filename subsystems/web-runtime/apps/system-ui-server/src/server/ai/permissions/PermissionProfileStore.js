// The current user's permission profiles: their own profiles plus the built-ins,
// and which one new threads use. Stored in the user's config:
//   <userConfigDir>/ai-agent/permission-profiles.json  { defaultId, profiles: [...] }
// Built-ins live in code and cannot be changed or deleted; duplicate one to edit it.
// A thread takes a copy of its profile (ThreadPermissionStore), so editing a profile here
// never changes a running thread until the user accepts the update there.
import path from "path";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { BUILT_IN_PROFILES, DEFAULT_PROFILE_ID, normalizeProfile } from "./PermissionProfiles.js";

const MAX_PROFILES = 50;

export class PermissionProfileStore extends BaseClass {
  constructor(userConfigDir, appServer = null) {
    super(appServer);
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.file = path.join(userConfigDir, "ai-agent", "permission-profiles.json");
  }

  async _read() {
    const raw = await this.readJson(this.file, {}, { quarantineCorrupt: true });
    const profiles = [];
    for (const item of Array.isArray(raw?.profiles) ? raw.profiles : []) {
      try { profiles.push(normalizeProfile(item)); } catch (error) { this.log.warn("PermissionProfileStore: skipping an invalid profile", { id: item?.id, error: error.message }); }
    }
    return { defaultId: typeof raw?.defaultId === "string" ? raw.defaultId : DEFAULT_PROFILE_ID, profiles };
  }

  async _write(state) {
    await this.writeJson(this.file, { defaultId: state.defaultId, profiles: state.profiles }, { mode: 0o600 });
  }

  /** Every profile (built-ins first) and the default's id. */
  async list() {
    const { defaultId, profiles } = await this._read();
    const all = [...BUILT_IN_PROFILES.map((p) => structuredClone(p)), ...profiles];
    return { defaultId: all.some((p) => p.id === defaultId) ? defaultId : DEFAULT_PROFILE_ID, profiles: all };
  }

  async get(id) {
    const { profiles } = await this.list();
    return profiles.find((p) => p.id === id) || null;
  }

  async getDefault() {
    const { defaultId, profiles } = await this.list();
    return profiles.find((p) => p.id === defaultId);
  }

  /** Creates or replaces one of the user's own profiles; bumps its version. */
  async save(input) {
    const profile = normalizeProfile(input);
    if (BUILT_IN_PROFILES.some((p) => p.id === profile.id)) throw new Error(`"${profile.name}" is built in; duplicate it to make your own version.`);
    return this.withFileLock(this.file, async () => {
      const state = await this._read();
      const index = state.profiles.findIndex((p) => p.id === profile.id);
      if (index < 0 && state.profiles.length >= MAX_PROFILES) throw new Error(`At most ${MAX_PROFILES} profiles.`);
      profile.version = index < 0 ? 1 : state.profiles[index].version + 1;
      if (index < 0) state.profiles.push(profile); else state.profiles[index] = profile;
      await this._write(state);
      return profile;
    });
  }

  /** Copies any profile (built-in or own) under a new id and name. */
  async duplicate(id, { newId, name } = {}) {
    const source = await this.get(id);
    if (!source) throw new Error(`No profile "${id}".`);
    const { profiles } = await this.list();
    let candidate = newId || `${source.id}-copy`;
    for (let n = 2; profiles.some((p) => p.id === candidate); n += 1) candidate = `${newId || `${source.id}-copy`}-${n}`;
    const { builtIn, ...rest } = source;
    return this.save({ ...rest, id: candidate, name: name || `${source.name} (copy)` });
  }

  async delete(id) {
    if (BUILT_IN_PROFILES.some((p) => p.id === id)) throw new Error("Built-in profiles cannot be deleted.");
    return this.withFileLock(this.file, async () => {
      const state = await this._read();
      const before = state.profiles.length;
      state.profiles = state.profiles.filter((p) => p.id !== id);
      if (state.profiles.length === before) throw new Error(`No profile "${id}".`);
      if (state.defaultId === id) state.defaultId = DEFAULT_PROFILE_ID;
      await this._write(state);
      return { deleted: id, defaultId: state.defaultId };
    });
  }

  async setDefault(id) {
    if (!(await this.get(id))) throw new Error(`No profile "${id}".`);
    return this.withFileLock(this.file, async () => {
      const state = await this._read();
      state.defaultId = id;
      await this._write(state);
      return { defaultId: id };
    });
  }
}
