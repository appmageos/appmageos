// The permission gate (app-spec §11): decides whether a caller may run an RPC.
//
//   system caller (no trust claim, or trust "system": the shell, built-in apps, the Assistant)
//       -> allowed; identity only for now (built-ins are narrowed later).
//   installed app (trust local | store | side-loaded; any other claim fails closed)
//       -> untagged and system-only methods are refused;
//          own-data only for the owning app;
//          anything else only when granted, inside the granted scope.
//       A sensitive permission the app declared but was not yet granted asks the person once
//       (Allow once / Always allow / Don't allow) through the shell-drawn dialog.
//
// Grants compile to a per-app Map at install/grant/revoke time, so each call is one Map lookup
// (§11.2 performance 3); a revoke recompiles before it returns, so it takes effect immediately.
// Grants persist per person in <data home>/appmage/app-permissions.json.
//
// Helpers B (identity) and D (backend host) call `permissionGate.check(identity, method, params?)`.

import os from "node:os";
import path from "node:path";
import { realpath } from "node:fs/promises";
import { Logger, readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";
import { APPLICATION_PACKAGES } from "../../client/core/application-packages.generated.js";
import { APP_PERMISSIONS, OWN_DATA, SYSTEM_ONLY, isPermissionTag, normalizeRequested, parseGrant, grantKey } from "./AppPermissions.js";

export const SYSTEM_TRUST = "system";
export const INSTALLED_TRUST = Object.freeze(["local", "store", "side-loaded"]);
const ALL = "*"; // an unscoped grant
const log = Logger.getLogger("os-core", "permission-gate");

// Who may be system: the OS's own callers and the built-in apps in the read-only image (the
// package registry generated from the image's app.json files). Installed apps cannot take these
// ids (org.appmage.* is reserved; AppPackages and the gateway refuse it).
export const SYSTEM_CALLERS = Object.freeze(new Set(["user-session-server", "os-core", "com.appmage.core", ...APPLICATION_PACKAGES.map((app) => app.id)]));

/**
 * The caller's trust. An installed app's claim (local | store | side-loaded) is kept. No claim or
 * "system" is system only for a SYSTEM_CALLERS id; for any other id it is side-loaded (the most
 * restricted), so a token minted without trust fails closed. Any other claim is "unknown".
 */
export function trustOf(identity) {
  const trust = identity?.trust;
  if (INSTALLED_TRUST.includes(trust)) return trust;
  if (trust === undefined || trust === null || trust === SYSTEM_TRUST) return SYSTEM_CALLERS.has(String(identity?.appId || "")) ? SYSTEM_TRUST : "side-loaded";
  return "unknown";
}

const dataHome = () => (path.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"));
const defaultFile = () => path.join(dataHome(), "appmage", "app-permissions.json");

/** An installed app's own data folder: always its to use (own-data), never another app's. The same
 * folder AppPackages creates at install (creations/AppPackages.js appDataFolder; a test keeps them equal). */
export function appDataFolder(appId, home = dataHome()) {
  const id = String(appId || "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(id) || id.includes("..")) throw Object.assign(new Error(`"${appId}" is not an app id`), { code: "INVALID_APP_ID" });
  return path.join(home, "appmage", "app-data", id);
}

// Parameters that name a file or folder (FileManagerRpc, FileIndexRpc, ...).
const PATH_KEY = /path|director|folder|^under$|archive/iu;

function pathsIn(params) {
  const out = [];
  for (const [key, value] of Object.entries(params || {})) {
    if (!PATH_KEY.test(key)) continue;
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) out.push(...value.filter((v) => typeof v === "string"));
  }
  return out;
}

const resolveIn = (home, raw) => path.resolve(home, raw.startsWith("~/") ? raw.slice(2) : raw);
const inside = (resolved, root) => resolved === root || resolved.startsWith(root + path.sep);

function insideFolders(paths, folders, home) {
  if (!paths.length) return false; // nothing to check against the folder: fail closed
  const roots = [...folders].map((f) => path.resolve(home, f));
  return paths.every((raw) => {
    const resolved = path.resolve(home, raw.startsWith("~/") ? raw.slice(2) : raw);
    return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
  });
}

const REAL_DATA_HOME = Symbol("real data home");

/** The call seen through real paths (links resolved), or null for a path that is not absolute. */
async function realView(identity, params, appsHome) {
  const real = async (file) => {
    let tail = "";
    let current = file;
    for (let depth = 0; depth < 64; depth += 1) {
      try { return path.join(await realpath(current), tail); } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
        const parent = path.dirname(current);
        if (parent === current) return file;
        tail = path.join(path.basename(current), tail);
        current = parent;
      }
    }
    return file;
  };
  const home = identity?.osUser?.home || os.homedir();
  const out = { ...params };
  try {
    for (const [key, value] of Object.entries(params || {})) {
      if (!PATH_KEY.test(key)) continue;
      const one = async (raw) => {
        if (!raw.startsWith("/") && !raw.startsWith("~/")) throw Object.assign(new Error("relative"), { code: "RELATIVE" });
        return real(resolveIn(home, raw));
      };
      if (typeof value === "string") out[key] = await one(value);
      else if (Array.isArray(value)) out[key] = await Promise.all(value.map((v) => (typeof v === "string" ? one(v) : v)));
    }
  } catch (error) {
    if (error?.code === "RELATIVE") return null;
    throw error;
  }
  const realHome = await real(home);
  return { params: out, identity: { ...identity, osUser: { ...(identity?.osUser || {}), home: realHome }, [REAL_DATA_HOME]: await real(appsHome) } };
}

export class PermissionGate {
  #file;
  #apps = new Map();       // appId -> { name, trust, requested: [grant], granted: [grant] }
  #compiled = new Map();   // appId -> { granted: Map(permission -> Set(scope) | ALL), requested: Map(...) }
  #declined = new Set();   // appId\0permission the person turned down this session (no re-prompt)
  #consents = new Map();   // appId\0permission -> pending prompt (one dialog per pair)
  #loaded = null;
  #warned = new Set();
  // What the person picked for an app in the system file picker
  // ("Picker + folder grants"): exactly those files or folders, nothing next to them. Kept for
  // the session, or with the app's grants when the person ticked "Remember for this app".
  #picked = new Map();     // appId -> Map(absolute path -> { folder, writable, remember })
  #dataHome = null;
  #resolveMethod = null;
  #prompter = null;

  constructor({ file = null, dataHome: home = null } = {}) {
    this.#file = file;
    this.#dataHome = home;
  }

  get file() { return this.#file || defaultFile(); }

  /** The router hands in how to look a method up; the shell side hands in how to ask the person. */
  attach({ resolveMethod, prompter } = {}) {
    if (resolveMethod) this.#resolveMethod = resolveMethod;
    if (prompter !== undefined) this.#prompter = prompter;
  }

  // ---- decisions ---------------------------------------------------------------------------

  /**
   * O(1) decision. `params` undefined = tag only (before parameters are validated); with params,
   * scoped grants (folder, setting) are checked against them as well.
   * @returns {{ ok: boolean, permission: string|null, reason: string, prompt?: boolean }}
   */
  check(identity, method, params) {
    let descriptor = null;
    try { descriptor = this.#resolveMethod?.(method) || null; } catch { descriptor = null; }
    if (!descriptor) {
      return trustOf(identity) === SYSTEM_TRUST ? { ok: true, permission: null, reason: "system" } : { ok: false, permission: null, reason: "UNKNOWN_METHOD" };
    }
    return this.decide(identity, descriptor, params);
  }

  /**
   * What can be refused from the method alone, before grants or parameters are looked at (the
   * router runs this before loading an app-private module). null = not refused here.
   */
  refusal(identity, descriptor) {
    const permission = descriptor?.metadata?.permission || null;
    const trust = trustOf(identity);
    if (trust === SYSTEM_TRUST) return null;
    const deny = (reason) => ({ ok: false, permission, reason });
    if (trust === "unknown") return deny("UNKNOWN_TRUST");
    if (!permission) return deny("UNTAGGED");
    if (permission === SYSTEM_ONLY) return deny("SYSTEM_ONLY");
    if (!isPermissionTag(permission)) return deny("UNKNOWN_PERMISSION");
    return null;
  }

  /** Same as check, with the method's descriptor ({ metadata, ownerAppId }) already in hand. */
  decide(identity, descriptor, params) {
    const permission = descriptor?.metadata?.permission || null;
    if (trustOf(identity) === SYSTEM_TRUST) return { ok: true, permission, reason: "system" };
    const refused = this.refusal(identity, descriptor);
    if (refused) return refused;
    const deny = (reason) => ({ ok: false, permission, reason });
    const appId = String(identity?.appId || "");
    if (permission === OWN_DATA) {
      const owners = descriptor.ownerAppId ? [descriptor.ownerAppId] : descriptor.metadata?.ownerApps || [];
      if (owners.includes(appId)) return { ok: true, permission, reason: "own-data" };
      if (params === undefined) return { ok: true, permission, reason: "own-data (parameters not yet known)" };
      return params?.appId === appId ? { ok: true, permission, reason: "own-data" } : deny("OWN_DATA_ONLY");
    }
    const app = this.#compiled.get(appId);
    const fileScoped = APP_PERMISSIONS[permission].scope === "folder";
    // Its own data folder, and what the person picked for it, the app may always use.
    const reach = params === undefined ? null : this.#reach(appId, pathsIn(params), identity, permission === "files.readwrite");
    if (fileScoped && reach) return { ok: true, permission, reason: reach };
    // A file named in the call of a non-files permission (ClipboardRpc.write {imagePath}, OCR, open
    // with...) is a file read too: it needs a files grant covering it, or the call is refused.
    if (params !== undefined && !fileScoped && !reach && pathsIn(params).length) {
      const covered = ["files.read", "files.readwrite"].some((p) => { const s = app?.granted.get(p); return s && this.#inScope(p, s, params, identity); });
      if (!covered) return deny("FILE_NOT_GRANTED");
    }
    const granted = app?.granted.get(permission);
    if (granted && this.#inScope(permission, granted, params, identity)) return { ok: true, permission, reason: "granted" };
    if (granted) return deny("OUT_OF_SCOPE");
    const requested = app?.requested.get(permission);
    if (!requested) return deny("NOT_GRANTED");
    // Outside what the app declared (a folder it never asked for): no dialog can widen that.
    if (!this.#inScope(permission, requested, params, identity)) return deny("OUT_OF_SCOPE");
    if (!APP_PERMISSIONS[permission].prompt) return deny("NOT_GRANTED"); // a low-risk grant you revoked
    if (this.#declined.has(`${appId}\0${permission}`)) return deny("DECLINED");
    return { ok: false, permission, reason: "NEEDS_CONSENT", prompt: true };
  }

  /** "own-data" / "picked" when every named path is in the app's data folder or was picked. */
  #reach(appId, paths, identity, write) {
    if (!paths.length) return null;
    const home = identity?.osUser?.home || os.homedir();
    let own;
    try { own = appDataFolder(appId, identity?.[REAL_DATA_HOME] || this.#dataHome || dataHome()); } catch { return null; }
    const picked = this.#picked.get(appId);
    let reason = "own-data";
    for (const raw of paths) {
      const resolved = resolveIn(home, raw);
      if (inside(resolved, own)) continue;
      const hit = picked && [...picked].some(([root, p]) => (p.folder ? inside(resolved, root) : resolved === root) && (!write || p.writable));
      if (!hit) return null;
      reason = "picked";
    }
    return reason;
  }

  #inScope(permission, scopes, params, identity) {
    if (scopes === ALL || params === undefined) return true;
    const kind = APP_PERMISSIONS[permission].scope;
    if (kind === "folder") return insideFolders(pathsIn(params), scopes, identity?.osUser?.home || os.homedir());
    if (kind === "setting") return [params?.name, params?.group].some((n) => typeof n === "string" && scopes.has(n));
    return true; // domains: enforced by the backend host's network sandbox, not per RPC
  }

  /**
   * The router's entry point: decide, and ask the person when a declared sensitive permission
   * is used for the first time. Never throws; the caller turns `ok: false` into an error.
   */
  async authorize(identity, descriptor, params) {
    const trust = trustOf(identity);
    if (trust === "side-loaded" && identity?.trust !== "side-loaded" && !this.#warned.has(identity?.appId)) {
      this.#warned.add(identity?.appId);
      log.warn("A caller with no installed-app trust and an id that is not a built-in app is treated as side-loaded", { appId: identity?.appId });
    }
    if (trust === SYSTEM_TRUST) return { ok: true, permission: descriptor?.metadata?.permission || null, reason: "system" };
    await this.load();
    const decision = this.decide(identity, descriptor, params);
    // A link inside a granted or picked folder must not lead out of it: decide again on the
    // real paths (the folders' real paths too) and require the same answer.
    if ((decision.ok || decision.prompt) && params !== undefined && pathsIn(params).length) {
      const real = await realView(identity, params, this.#dataHome || dataHome()).catch((error) => {
        log.warn("Could not resolve a named path; refusing the call", { appId: identity?.appId, error: error?.message });
        return undefined;
      });
      if (real === undefined) return { ok: false, permission: decision.permission, reason: "PATH_UNRESOLVED" };
      if (!real) return { ok: false, permission: decision.permission, reason: "PATH_NOT_ABSOLUTE" };
      const again = this.decide(real.identity, descriptor, real.params);
      if (!(decision.ok ? again.ok : again.ok || again.prompt)) return { ok: false, permission: decision.permission, reason: "LINK_LEAVES_GRANT" };
    }
    if (!decision.prompt) return decision;
    const answer = await this.#consent(identity, decision.permission);
    if (answer === "always" || answer === "once") return { ok: true, permission: decision.permission, reason: answer === "always" ? "granted" : "allowed once" };
    return { ok: false, permission: decision.permission, reason: "DECLINED" };
  }

  #consent(identity, permission) {
    const appId = String(identity.appId);
    const key = `${appId}\0${permission}`;
    if (this.#consents.has(key)) return this.#consents.get(key);
    const pending = (async () => {
      if (!this.#prompter) return "deny";
      let answer = "deny";
      try {
        answer = await this.#prompter({ appId, appName: this.#apps.get(appId)?.name || appId, permission, label: APP_PERMISSIONS[permission].label });
      } catch (error) {
        log.warn("Permission prompt failed; treating as not allowed", { appId, permission, error: error?.message });
      }
      if (answer === "always") {
        const scopes = this.#compiled.get(appId)?.requested.get(permission);
        const grants = scopes === ALL || !scopes ? [permission] : [...scopes].map((s) => `${permission}:${s}`);
        for (const grant of grants) await this.grant(appId, grant);
      } else if (answer !== "once") {
        this.#declined.add(key);
      }
      return answer === "always" || answer === "once" ? answer : "deny";
    })().finally(() => this.#consents.delete(key));
    this.#consents.set(key, pending);
    return pending;
  }

  // ---- grants store ------------------------------------------------------------------------

  async load() {
    if (!this.#loaded) {
      this.#loaded = readJsonSafe(this.file, { version: 1, apps: {} }).then((data) => {
        for (const [appId, record] of Object.entries(data?.apps || {})) {
          try {
            this.#apps.set(appId, {
              name: String(record.name || appId), trust: record.trust,
              requested: normalizeRequested(record.requested), granted: normalizeRequested(record.granted),
            });
            for (const pick of Array.isArray(record.picked) ? record.picked : []) {
              if (typeof pick?.path === "string" && path.isAbsolute(pick.path)) this.#pick(appId, pick.path, { folder: pick.folder === true, writable: pick.writable === true, remember: true });
            }
          } catch (error) {
            log.warn("Ignoring an app's stored permissions that no longer parse", { appId, error: error.message });
          }
          this.#compile(appId);
        }
      });
    }
    return this.#loaded;
  }

  #compile(appId) {
    const record = this.#apps.get(appId);
    if (!record) { this.#compiled.delete(appId); return; }
    const toMap = (grants) => {
      const map = new Map();
      for (const { permission, scope } of grants) {
        const current = map.get(permission);
        if (current === ALL) continue;
        if (scope === null) map.set(permission, ALL);
        else map.set(permission, new Set([...(current || []), scope]));
      }
      return map;
    };
    this.#compiled.set(appId, { granted: toMap(record.granted), requested: toMap(record.requested) });
  }

  async #save() {
    const apps = Object.fromEntries([...this.#apps].map(([id, r]) => [id, {
      name: r.name, trust: r.trust, requested: r.requested.map(grantKey), granted: r.granted.map(grantKey),
      picked: [...(this.#picked.get(id) || [])].filter(([, p]) => p.remember).map(([file, p]) => ({ path: file, folder: p.folder, writable: p.writable })),
    }]));
    await withFileLock(this.file, () => writeJsonAtomic(this.file, { version: 1, apps }));
  }

  /**
   * At install (helper C): every declared permission is recorded as requested; the low-risk ones
   * (prompt: false) are granted now, the sensitive ones are asked at first use. Throws
   * PERMISSION_NOT_GRANTABLE for system-only and PERMISSION_INVALID for unknown names.
   */
  async install({ appId, name, trust, permissions = [] }) {
    await this.load();
    const requested = normalizeRequested(permissions);
    const granted = requested.filter((g) => !APP_PERMISSIONS[g.permission].prompt);
    this.#apps.set(appId, { name: name || appId, trust, requested, granted });
    this.#compile(appId);
    await this.#save();
    return { requested: requested.map(grantKey), granted: granted.map(grantKey) };
  }

  /**
   * At update: permissions the new version no longer declares are dropped; added low-risk ones
   * are granted, added sensitive ones are asked at first use (an update that adds
   * permissions asks again). What the person granted or revoked before is kept.
   */
  async update({ appId, name, trust, permissions = [] }) {
    await this.load();
    const before = this.#apps.get(appId) || { requested: [], granted: [] };
    const requested = normalizeRequested(permissions);
    const keys = new Set(requested.map(grantKey));
    const had = new Set(before.requested.map(grantKey));
    const added = requested.filter((g) => !had.has(grantKey(g)));
    const removed = before.requested.filter((g) => !keys.has(grantKey(g)));
    const granted = [...before.granted.filter((g) => keys.has(grantKey(g))), ...added.filter((g) => !APP_PERMISSIONS[g.permission].prompt)];
    this.#apps.set(appId, { name: name || before.name || appId, trust: trust || before.trust, requested, granted });
    for (const g of added) this.#declined.delete(`${appId}\0${g.permission}`);
    this.#compile(appId);
    await this.#save();
    return { added: added.map(grantKey), removed: removed.map(grantKey) };
  }

  async remove(appId) {
    await this.load();
    this.#apps.delete(appId);
    this.#picked.delete(appId);
    this.#compile(appId);
    await this.#save();
  }

  /** Grant one permission (the dialog's Always allow, or Settings). Must be one the app declared. */
  async grant(appId, value) {
    await this.load();
    const record = this.#apps.get(appId);
    if (!record) throw Object.assign(new Error(`${appId} is not an installed app`), { code: "APP_NOT_FOUND" });
    const grant = parseGrant(value);
    const declared = record.requested.some((g) => g.permission === grant.permission && (g.scope === null || g.scope === grant.scope));
    if (!declared) throw Object.assign(new Error(`${appId} did not ask for ${grantKey(grant)}`), { code: "PERMISSION_NOT_REQUESTED" });
    if (!record.granted.some((g) => grantKey(g) === grantKey(grant))) record.granted.push(grant);
    this.#declined.delete(`${appId}\0${grant.permission}`);
    this.#compile(appId);
    await this.#save();
    return this.describe(appId);
  }

  /** Revoke: takes effect for the next call (the compiled set changes before this awaits). */
  async revoke(appId, value) {
    await this.load();
    const record = this.#apps.get(appId);
    if (!record) return null;
    const { permission, scope } = parseGrant(value);
    record.granted = record.granted.filter((g) => !(g.permission === permission && (scope === null || g.scope === scope)));
    this.#compile(appId);
    await this.#save();
    return this.describe(appId);
  }

  // ---- files the person picked -------------------------------------------------------------

  #pick(appId, file, { folder, writable, remember }) {
    if (!this.#picked.has(appId)) this.#picked.set(appId, new Map());
    const before = this.#picked.get(appId).get(file);
    this.#picked.get(appId).set(file, { folder, writable: writable || Boolean(before?.writable), remember: remember || Boolean(before?.remember) });
  }

  /**
   * The person picked these (absolute, real paths) in the system file picker for an installed
   * app. The app may use exactly them from its next call: for this session, or kept with its
   * grants when `remember`. A system caller needs nothing recorded (it passes anyway).
   */
  async allowPicked(appId, paths, { folder = false, writable = false, remember = false } = {}) {
    await this.load();
    if (!this.#apps.has(appId)) return false;
    for (const file of paths) {
      if (typeof file !== "string" || !path.isAbsolute(file)) throw Object.assign(new Error(`"${file}" is not an absolute path`), { code: "PATH_NOT_ABSOLUTE" });
      this.#pick(appId, path.resolve(file), { folder: Boolean(folder), writable: Boolean(writable), remember: Boolean(remember) });
    }
    if (remember) await this.#save();
    return true;
  }

  /** Take back one picked file or folder (or all of them): refused from the next call. */
  async forgetPicked(appId, file = null) {
    await this.load();
    const picked = this.#picked.get(appId);
    if (!picked) return this.describe(appId);
    const remembered = file === null ? [...picked.values()].some((p) => p.remember) : Boolean(picked.get(path.resolve(String(file)))?.remember);
    if (file === null) this.#picked.delete(appId);
    else picked.delete(path.resolve(String(file)));
    if (remembered) await this.#save();
    return this.describe(appId);
  }

  describe(appId) {
    const record = this.#apps.get(appId);
    if (!record) return null;
    const granted = new Set(record.granted.map(grantKey));
    return {
      appId, name: record.name, trust: record.trust,
      files: [...(this.#picked.get(appId) || [])].map(([file, p]) => ({ path: file, folder: p.folder, writable: p.writable, remembered: p.remember })),
      permissions: record.requested.map((g) => ({
        permission: g.permission, scope: g.scope, key: grantKey(g), label: APP_PERMISSIONS[g.permission].label,
        risk: APP_PERMISSIONS[g.permission].risk, asks: APP_PERMISSIONS[g.permission].prompt,
        granted: granted.has(grantKey(g)) || record.granted.some((x) => x.permission === g.permission && x.scope === null),
      })),
    };
  }

  async list() {
    await this.load();
    return [...this.#apps.keys()].sort().map((id) => this.describe(id));
  }

  /** The granted permission names of an app (for effectiveCommandRisk). */
  grantedOf(appId) {
    return (this.#apps.get(appId)?.granted || []).map(grantKey);
  }
}

/** The one gate of this session process. */
export const permissionGate = new PermissionGate();
