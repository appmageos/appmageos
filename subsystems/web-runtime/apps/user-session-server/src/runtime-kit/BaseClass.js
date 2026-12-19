/**
 * AppMageOS Root BaseClass
 *
 * Universal root class for all server objects, services, RPC handlers, and stores.
 * Provides:
 * 1. this.log: Scoped structured logger with automatic namespace & component tagging.
 * 2. this.Scope & this.normalizeScope(): Canonical Scope primitives.
 * 3. this.readJson(), this.writeJson(), this.writeJsonSync(), this.withFileLock():
 *    Atomic, race-free persistence helpers.
 * 4. this.commandHandler: Dynamic command & CLI inspection registration.
 */

import { Logger } from "./Logger.js";
import { Scope, normalizeScope, assertValidScope, isValidScope } from "./Scope.js";
import {
  writeAtomicSync,
  writeAtomic,
  writeJsonAtomicSync,
  writeJsonAtomic,
  readJsonSafe,
  deleteJsonSafe,
  withFileLock
} from "./AtomicPersistence.js";

export class BaseClass {
  constructor(appServer) {
    this.appServer = appServer;
    const className = this.constructor.name || "AnonymousComponent";
    this.log = Logger.getLogger("os-core", className);
    this.Scope = Scope;
  }

  /**
   * Normalize an incoming scope against canonical scopes with store-specific fallback.
   * @param {string|null|undefined} scope
   * @param {string} [fallbackScope]
   * @returns {string}
   */
  normalizeScope(scope, fallbackScope) {
    return normalizeScope(scope, fallbackScope);
  }

  /**
   * Safely read and parse a JSON file with corruption isolation.
   * @param {string} filePath
   * @param {*} [fallback=null]
   * @param {object} [options]
   * @returns {Promise<*>}
   */
  async readJson(filePath, fallback = null, options = {}) {
    return await readJsonSafe(filePath, fallback, { logger: this.log, ...options });
  }

  /**
   * Asynchronously write data as JSON atomically with restrictive permissions and dual fsync.
   * @param {string} filePath
   * @param {*} data
   * @param {object} [options]
   */
  async writeJson(filePath, data, options = {}) {
    return await writeJsonAtomic(filePath, data, options);
  }

  /**
   * Safely remove a JSON file.
   * @param {string} filePath
   * @returns {Promise<boolean>}
   */
  async deleteJson(filePath) {
    return await deleteJsonSafe(filePath);
  }

  /**
   * Execute an operation serialized against other operations on the same file path.
   * @param {string} filePath
   * @param {Function} task
   * @returns {Promise<*>}
   */
  async withFileLock(filePath, task) {
    return await withFileLock(filePath, task);
  }
}
