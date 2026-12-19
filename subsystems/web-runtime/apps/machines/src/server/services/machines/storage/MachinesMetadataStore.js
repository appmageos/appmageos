import { readdir, rm, readFile } from "node:fs/promises";
import path from "node:path";
import {
  writeJsonAtomic,
  ensureDir,
  appmageStateDir,
  Logger
} from "@appmage/app-sdk/server";
import {
  EnvironmentSchema,
  WorkloadSchema,
  ComponentSchema,
  ResourceSchema,
  BlueprintSchema,
  isOpaqueId
} from "../types/MachinesTypes.js";

const ENTITY_TYPES = new Set(["environments", "workloads", "components", "resources", "blueprints"]);
const UID_PATTERN = /^\d{1,10}$/u;
/**
 * The calling process's own uid. `??`, never `||`: uid 0 is a real account. With `||` a root process
 * (most likely user-session-server@0) resolved to "1000" and created /var/lib/appmage/machines/users/1000 as
 * root:root 0700, so the real UID 1000 session got EACCES on every Box listing (2026-12-17).
 */
const ownUid = () => process.getuid?.() ?? 1000;

/** Every storage boundary validates what becomes a path segment; nothing client-supplied is joined unchecked. */
function assertType(type) {
  if (!ENTITY_TYPES.has(type)) throw Object.assign(new Error(`Unknown machines entity type: ${String(type).slice(0, 32)}`), { code: "INVALID_ENTITY_TYPE" });
  return type;
}
function assertId(id) {
  if (!isOpaqueId(id)) throw Object.assign(new Error("Invalid machines entity identifier"), { code: "INVALID_ENTITY_ID" });
  return id;
}
function assertScope(scope) {
  if (scope !== "user" && scope !== "device") throw Object.assign(new Error(`Invalid machines scope: ${String(scope).slice(0, 16)}`), { code: "INVALID_SCOPE" });
  return scope;
}
/** The device store is shared and privileged: without an established elevation path its mutation fails closed. */
function assertMutableScope(scope) {
  if (assertScope(scope) === "device") {
    throw Object.assign(new Error("Device-scope machines storage cannot be modified from a user session without privileged authorization"), { code: "DEVICE_SCOPE_FORBIDDEN" });
  }
  return scope;
}
const storageError = (filePath, reason) => Object.assign(new Error(`Machines storage read failed for ${path.basename(filePath)} (${reason})`), { code: "STORAGE_READ_FAILED" });

/**
 * True absence is ENOENT only. An unreadable, empty, non-JSON, non-object or wrongly identified record is a storage failure,
 * never "not found": the file name is the record's identity, so the stored id must equal it.
 */
async function readRecord(filePath, expectedId) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw storageError(filePath, error?.code || error?.name || "error");
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw storageError(filePath, "corrupt");
  }
  if (!record || typeof record !== "object" || Array.isArray(record) || typeof record.id !== "string") throw storageError(filePath, "invalid record");
  if (expectedId !== undefined && record.id !== expectedId) throw storageError(filePath, "identity mismatch");
  return record;
}

function assertUid(uid) {
  const text = String(uid);
  if (!UID_PATTERN.test(text)) throw Object.assign(new Error("Invalid user identifier"), { code: "INVALID_UID" });
  return text;
}

/**
 * MachinesMetadataStore — 100% Asynchronous, Atomic File-Backed Metadata Store
 *
 * Implements intent persistence with an in-process per-entity promise queue.
 * Does NOT store runtime status fields; only validated intent is written.
 */
export class MachinesMetadataStore {
  constructor(options = {}) {
    this.baseDir = options.baseDir || "/var/lib/appmage/machines";
    this._processUid = options.processUid;   // tests stand in for the process's uid; production reads process.getuid()
    this.log = Logger.getLogger("machines-metadata-store");
    this._writeQueues = new Map(); // entityKey -> Promise
  }

  getUserDir(uid) {
    const effectiveUid = this.uidOf(uid);
    if (this._userFallbacks?.has(effectiveUid)) {
      return path.join(appmageStateDir(), "machines");
    }
    return path.join(this.baseDir, "users", effectiveUid);
  }

  processUid() {
    return String(this._processUid ?? ownUid());
  }

  /** An omitted uid is this process's own account. uid 0 stays 0 (root's own directory), never another account's. */
  uidOf(uid) {
    return assertUid(uid === undefined || uid === null || uid === "" ? this.processUid() : uid);
  }

  getDeviceDir() {
    return path.join(this.baseDir, "device");
  }

  getTargetDir(scope = "user", uid) {
    return scope === "device" ? this.getDeviceDir() : this.getUserDir(uid);
  }

  async initStore(scope = "user", uid) {
    const effectiveUid = this.uidOf(uid);
    if (scope === "user" && effectiveUid !== this.processUid()) {
      // A process never creates another account's Box directory: made by root it is root:root 0700 and that
      // account's own session can no longer read it (every Box listing failed with EACCES, 2026-12-17).
      throw Object.assign(new Error("Machines storage for another account cannot be created by this process"), { code: "FOREIGN_USER_SCOPE" });
    }
    let root = this.getTargetDir(scope, uid);
    const subdirs = ["environments", "workloads", "components", "resources", "blueprints"];

    let allEnsured = true;
    for (const sub of subdirs) {
      const ok = await ensureDir(path.join(root, sub));
      if (!ok) {
        allEnsured = false;
        break;
      }
    }

    if (allEnsured) return root;

    // If ensuring primary store failed for user scope on default path, try user subvolume fallback
    if (scope === "user" && this.baseDir === "/var/lib/appmage/machines") {
      const fallbackRoot = path.join(appmageStateDir(), "machines");
      this.log.warn(`Primary directory ${root} unwritable, falling back to ${fallbackRoot}`);
      let fallbackEnsured = true;
      for (const sub of subdirs) {
        const ok = await ensureDir(path.join(fallbackRoot, sub));
        if (!ok) {
          fallbackEnsured = false;
          break;
        }
      }
      if (fallbackEnsured) {
        this._userFallbacks = this._userFallbacks || new Set();
        this._userFallbacks.add(effectiveUid);
        return fallbackRoot;
      }
    }

    throw new Error(`Failed to initialize machines metadata storage directory at ${root}`);
  }

  _getQueue(key) {
    if (!this._writeQueues.has(key)) {
      this._writeQueues.set(key, Promise.resolve());
    }
    return this._writeQueues.get(key);
  }

  async _enqueueWrite(key, fn) {
    const previous = this._writeQueues.get(key) || Promise.resolve();
    const next = previous.then(fn, fn);
    this._writeQueues.set(key, next.catch(() => {}));
    return next;
  }

  // --- Generic Entity Operations ---

  async saveEntity(type, entity, schema, scope = "user", uid) {
    assertType(type);
    assertMutableScope(scope);
    // Validate schema
    const validated = schema.parse(entity);
    assertId(validated.id);
    const key = `${scope}:${type}:${validated.id}`;

    return this._enqueueWrite(key, async () => {
      const resolvedRoot = await this.initStore(scope, uid);
      const filePath = path.join(resolvedRoot, type, `${validated.id}.json`);
      await writeJsonAtomic(filePath, validated);
      this.changes = (this.changes || 0) + 1; // Name searches rebuild only after a write
      this.log.debug(`Saved ${type} ${validated.id} to ${filePath}`);
      return validated;
    });
  }

  async getEntity(type, id, scope = "user", uid) {
    assertType(type);
    assertId(id);
    assertScope(scope);
    const root = this.getTargetDir(scope, uid);
    const filePath = path.join(root, type, `${id}.json`);
    const entity = await readRecord(filePath, id);
    if (entity) return entity;

    // Check alternate path if on default /var/lib/appmage/machines layout
    if (scope === "user" && this.baseDir === "/var/lib/appmage/machines") {
      const effectiveUid = this.uidOf(uid);
      const altRoot = this._userFallbacks?.has(effectiveUid)
        ? path.join(this.baseDir, "users", effectiveUid)
        : path.join(appmageStateDir(), "machines");
      const altPath = path.join(altRoot, type, `${id}.json`);
      return await readRecord(altPath, id);
    }
    return null;
  }

  async listEntities(type, scope = "user", uid) {
    assertType(type);
    assertScope(scope);
    const root = this.getTargetDir(scope, uid);
    const candidateRoots = [root];

    if (scope === "user" && this.baseDir === "/var/lib/appmage/machines") {
      const effectiveUid = this.uidOf(uid);
      const altRoot = this._userFallbacks?.has(effectiveUid)
        ? path.join(this.baseDir, "users", effectiveUid)
        : path.join(appmageStateDir(), "machines");
      if (altRoot !== root) candidateRoots.push(altRoot);
    }

    const seenIds = new Set();
    const results = [];

    for (const scanRoot of candidateRoots) {
      const dirPath = path.join(scanRoot, type);
      let files;
      try {
        files = await readdir(dirPath);
      } catch (error) {
        if (error?.code === "ENOENT") continue;   // a missing directory is a genuinely empty collection
        throw Object.assign(new Error(`Machines storage listing failed for ${type} (${error?.code || "error"})`), { code: "STORAGE_READ_FAILED" });
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const item = await readRecord(path.join(dirPath, file), file.slice(0, -".json".length));   // a bad record fails the listing, it is never hidden
        if (item && !seenIds.has(item.id)) {
          seenIds.add(item.id);
          results.push(item);
        }
      }
    }

    return results;
  }

  async deleteEntity(type, id, scope = "user", uid) {
    assertType(type);
    assertId(id);
    assertMutableScope(scope);
    const root = this.getTargetDir(scope, uid);
    const filePath = path.join(root, type, `${id}.json`);
    const key = `${scope}:${type}:${id}`;

    return this._enqueueWrite(key, async () => {
      // A failed removal propagates: callers must not drop in-memory state or announce a deletion that did not happen.
      await rm(filePath, { force: true });
      if (scope === "user" && this.baseDir === "/var/lib/appmage/machines") {
        const effectiveUid = this.uidOf(uid);
        const altRoot = this._userFallbacks?.has(effectiveUid)
          ? path.join(this.baseDir, "users", effectiveUid)
          : path.join(appmageStateDir(), "machines");
        await rm(path.join(altRoot, type, `${id}.json`), { force: true });
      }
      this.changes = (this.changes || 0) + 1;
      this.log.debug(`Deleted ${type} ${id} from ${filePath}`);
      return true;
    });
  }

  // --- Specific Typed Helpers ---

  async saveEnvironment(env, scope, uid) {
    return this.saveEntity("environments", env, EnvironmentSchema, scope, uid);
  }

  async getEnvironment(id, scope, uid) {
    return this.getEntity("environments", id, scope, uid);
  }

  async listEnvironments(scope, uid) {
    return this.listEntities("environments", scope, uid);
  }

  async deleteEnvironment(id, scope, uid) {
    return this.deleteEntity("environments", id, scope, uid);
  }

  async saveWorkload(workload, scope, uid) {
    return this.saveEntity("workloads", workload, WorkloadSchema, scope, uid);
  }

  async getWorkload(id, scope, uid) {
    return this.getEntity("workloads", id, scope, uid);
  }

  async listWorkloads(scope, uid) {
    return this.listEntities("workloads", scope, uid);
  }

  async deleteWorkload(id, scope, uid) {
    return this.deleteEntity("workloads", id, scope, uid);
  }

  async saveComponent(component, scope, uid) {
    return this.saveEntity("components", component, ComponentSchema, scope, uid);
  }

  async getComponent(id, scope, uid) {
    return this.getEntity("components", id, scope, uid);
  }

  async listComponents(scope, uid) {
    return this.listEntities("components", scope, uid);
  }

  async deleteComponent(id, scope, uid) {
    return this.deleteEntity("components", id, scope, uid);
  }

  async saveResource(resource, scope, uid) {
    return this.saveEntity("resources", resource, ResourceSchema, scope, uid);
  }

  async getResource(id, scope, uid) {
    return this.getEntity("resources", id, scope, uid);
  }

  async listResources(scope, uid) {
    return this.listEntities("resources", scope, uid);
  }

  async deleteResource(id, scope, uid) {
    return this.deleteEntity("resources", id, scope, uid);
  }

  async saveBlueprint(blueprint, scope, uid) {
    return this.saveEntity("blueprints", blueprint, BlueprintSchema, scope, uid);
  }

  async getBlueprint(id, scope, uid) {
    return this.getEntity("blueprints", id, scope, uid);
  }

  async listBlueprints(scope, uid) {
    return this.listEntities("blueprints", scope, uid);
  }

  async deleteBlueprint(id, scope, uid) {
    return this.deleteEntity("blueprints", id, scope, uid);
  }
}
