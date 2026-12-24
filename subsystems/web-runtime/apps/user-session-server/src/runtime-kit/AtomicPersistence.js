/**
 * AppMageOS Atomic Persistence & Concurrency Hardening
 *
 * Implements POSIX-compliant, race-free, power-fail-resilient atomic persistence:
 * 1. Sibling temporary file in same directory (`<target>.tmp.<pid>.<time>.<rand>`)
 * 2. Restrictive mode applied from initial file creation (default 0o600)
 * 3. Mode and ownership preservation on existing file replacement
 * 4. Dual fsync (payload file descriptor + parent directory descriptor after atomic rename)
 * 5. In-memory per-canonical-path lock/queue for same-process read-modify-write serialization
 * 6. Resilient readJsonSafe with structured logging and configurable quarantine
 *
 * Production Code Rules: Zero console.* logging; use Logger.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { Logger } from "./Logger.js";

const persistenceLogger = Logger.fromComponent("os-core:persistence");

/**
 * In-memory per-canonical-path Promise queue to serialize overlapping
 * operations on the same file within the same process.
 */
class FileLockRegistry {
  constructor() {
    this._locks = new Map();
  }

  /**
   * Acquire execution lane for a canonical file path.
   * @param {string} filePath
   * @param {Function} task - Async or sync function returning a promise/value
   * @returns {Promise<*>}
   */
  async withLock(filePath, task) {
    const canonicalPath = path.resolve(filePath);
    const previousPromise = this._locks.get(canonicalPath) || Promise.resolve();

    let releaseLock;
    const currentPromise = new Promise((resolve) => {
      releaseLock = resolve;
    });

    // Chain the current lock
    const tail = previousPromise.then(() => currentPromise);
    this._locks.set(canonicalPath, tail);

    try {
      await previousPromise;
      return await task();
    } finally {
      releaseLock();
      // Clean up map entry if this was the latest in the queue
      if (this._locks.get(canonicalPath) === tail) {
        this._locks.delete(canonicalPath);
      }
    }
  }
}

export const fileLockRegistry = new FileLockRegistry();

/**
 * Execute an async operation with per-file serialization on the given path.
 * @param {string} filePath
 * @param {Function} task
 * @returns {Promise<*>}
 */
export async function withFileLock(filePath, task) {
  return fileLockRegistry.withLock(filePath, task);
}

/**
 * Helper to sync the parent directory descriptor to guarantee directory
 * entry durability across abrupt power loss.
 * @param {string} dirPath
 */
function fsyncDirSync(dirPath) {
  try {
    const dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (err) {
    // Non-fatal if filesystem does not support directory fsync (e.g. some tmpfs/fuse mounts)
    persistenceLogger.debug?.(`Directory fsync note on ${dirPath}: ${err.message}`);
  }
}

/**
 * Async helper to sync the parent directory descriptor.
 * @param {string} dirPath
 */
async function fsyncDir(dirPath) {
  try {
    const dirHandle = await fs.promises.open(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (err) {
    persistenceLogger.debug?.(`Async directory fsync note on ${dirPath}: ${err.message}`);
  }
}

/**
 * Synchronously writes data to target path atomically with restrictive mode
 * from creation and dual fsync (file + parent directory).
 *
 * @param {string} filePath - Destination file path
 * @param {string|Buffer|Uint8Array} data - Payload to write
 * @param {object} [options]
 * @param {number} [options.mode=0o600] - File permissions mode
 * @param {string} [options.encoding="utf8"] - Data encoding if string
 * @param {boolean} [options.preserveMode=true] - Inherit mode from existing target if present
 * @returns {void}
 */
export function writeAtomicSync(filePath, data, options = {}) {
  const resolvedPath = path.resolve(filePath);
  const dir = path.dirname(resolvedPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // Determine mode and ownership preservation
  let targetMode = options.mode !== undefined ? options.mode : 0o600;
  let targetUid = null;
  let targetGid = null;

  if (options.preserveMode !== false && fs.existsSync(resolvedPath)) {
    try {
      const st = fs.statSync(resolvedPath);
      if (options.mode === undefined) {
        targetMode = st.mode & 0o777;
      }
      targetUid = st.uid;
      targetGid = st.gid;
    } catch {}
  }

  const randSuffix = crypto.randomBytes(6).toString("hex");
  const tempPath = path.join(dir, `.${path.basename(resolvedPath)}.tmp.${process.pid}.${Date.now()}.${randSuffix}`);

  let fd = null;
  try {
    // 1. Create temporary file with restrictive permissions from the initial open
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, targetMode);

    // 2. Write payload
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, options.encoding || "utf8");
    fs.writeFileSync(fd, buffer);

    // 3. Flush file pages to persistent disk
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // 4. Try ownership reapplication if running with authority (e.g. root or matching UID)
    if (targetUid !== null && targetGid !== null) {
      try {
        fs.chownSync(tempPath, targetUid, targetGid);
      } catch {
        // Safe to ignore EPERM for unprivileged users replacing own files
      }
    }

    // 5. Atomic POSIX rename
    fs.renameSync(tempPath, resolvedPath);

    // 6. Fsync parent directory to commit directory entry modification durably
    fsyncDirSync(dir);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {}
    persistenceLogger.error(`Atomic write failed for ${resolvedPath}: ${err.message}`, { path: resolvedPath, error: err.message });
    throw err;
  }
}

/**
 * Gives a new file the mode of the one it replaces; the session's umask had cut it. Some drives and shares allow that
 * to nobody: the file is then saved with the tighter mode.
 *
 * @param {fs.promises.FileHandle} handle
 * @param {number} mode
 */
export async function keepMode(handle, mode) {
  if (((await handle.stat()).mode & 0o777) === mode) return;
  try { await handle.chmod(mode); } catch (error) { if (!["EPERM", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) throw error; }
}

/**
 * Asynchronously writes data to target path atomically with restrictive mode
 * from creation and dual fsync (file + parent directory).
 *
 * @param {string} filePath - Destination file path
 * @param {string|Buffer|Uint8Array} data - Payload to write
 * @param {object} [options]
 * @param {number} [options.mode=0o600] - File permissions mode
 * @param {string} [options.encoding="utf8"] - Data encoding if string
 * @param {boolean} [options.preserveMode=true] - Inherit mode from existing target if present, less what the umask takes away. `true`,
 *   said by the caller, keeps it exactly: for a person's own files
 * @param {boolean} [options.rebuildable=false] - Only for state the OS can make again: no sync, so a save never
 *   waits for a slow disk. A power cut can lose the last saves or leave a file that cannot be read, so read it
 *   with readJsonSafe and a fallback. Never for settings, accounts, keys or anything a person entered.
 * @returns {Promise<void>}
 */
export async function writeAtomic(filePath, data, options = {}) {
  const resolvedPath = path.resolve(filePath);
  const dir = path.dirname(resolvedPath);

  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  } catch {}

  let targetMode = options.mode !== undefined ? options.mode : 0o600;
  let targetUid = null;
  let targetGid = null;

  if (options.preserveMode !== false) {
    try {
      const st = await fs.promises.stat(resolvedPath);
      if (options.mode === undefined) {
        targetMode = st.mode & 0o777;
      }
      targetUid = st.uid;
      targetGid = st.gid;
    } catch {}
  }

  const randSuffix = crypto.randomBytes(6).toString("hex");
  const tempPath = path.join(dir, `.${path.basename(resolvedPath)}.tmp.${process.pid}.${Date.now()}.${randSuffix}`);

  let handle = null;
  try {
    // 1. Open with restrictive mode
    handle = await fs.promises.open(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, targetMode);

    // 2. Write payload
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, options.encoding || "utf8");
    await handle.writeFile(buffer);
    if (options.preserveMode === true && targetUid !== null) await keepMode(handle, targetMode);

    // 3. Fsync file
    if (!options.rebuildable) await handle.sync();
    await handle.close();
    handle = null;

    // 4. Try ownership reapplication if authorized
    if (targetUid !== null && targetGid !== null) {
      try {
        await fs.promises.chown(tempPath, targetUid, targetGid);
      } catch {}
    }

    // 5. Atomic rename
    await fs.promises.rename(tempPath, resolvedPath);

    // 6. Fsync parent directory
    if (!options.rebuildable) await fsyncDir(dir);
  } catch (err) {
    if (handle !== null) {
      try { await handle.close(); } catch {}
    }
    try {
      await fs.promises.unlink(tempPath);
    } catch {}
    persistenceLogger.error(`Async atomic write failed for ${resolvedPath}: ${err.message}`, { path: resolvedPath, error: err.message });
    throw err;
  }
}

/**
 * Synchronously writes a JavaScript object as JSON atomically.
 *
 * @param {string} filePath
 * @param {*} data
 * @param {object} [options]
 * @param {number} [options.mode=0o600]
 * @param {number} [options.space=2]
 * @returns {void}
 */
export function writeJsonAtomicSync(filePath, data, options = {}) {
  const space = options.space !== undefined ? options.space : 2;
  const jsonStr = JSON.stringify(data, null, space) + "\n";
  writeAtomicSync(filePath, jsonStr, options);
}

/**
 * Asynchronously writes a JavaScript object as JSON atomically.
 *
 * @param {string} filePath
 * @param {*} data
 * @param {object} [options]
 * @param {number} [options.mode=0o600]
 * @param {number} [options.space=2]
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, data, options = {}) {
  const space = options.space !== undefined ? options.space : 2;
  const jsonStr = JSON.stringify(data, null, space) + "\n";
  await writeAtomic(filePath, jsonStr, options);
}

/**
 * Safely reads and parses a JSON file with clear distinction between
 * missing files (ENOENT) and file corruption.
 *
 * - Missing file (ENOENT): returns fallback without logging (clean first run).
 * - Corrupt/unparseable file: logs a structured warning with Logger,
 *   optionally quarantines corrupt file for diagnosis, and returns fallback.
 *
 * @param {string} filePath - Path to read
 * @param {*} [fallback=null] - Value to return if missing or corrupt
 * @param {object} [options]
 * @param {boolean} [options.quarantineCorrupt=false] - If true, moves corrupt file to `<path>.corrupt.<time>`
 * @param {Logger} [options.logger] - Custom logger instance
 * @param {boolean} [options.throwOnCorrupt=false] - If true, rethrows parse errors
 * @returns {Promise<*>} Parsed JSON object or fallback
 */
export async function readJsonSafe(filePath, fallback = null, options = {}) {
  const log = options.logger || persistenceLogger;
  const resolvedPath = path.resolve(filePath);

  let content = "";
  try {
    content = await fs.promises.readFile(resolvedPath, "utf8");
    if (!content.trim()) {
      return fallback;
    }
    return JSON.parse(content);
  } catch (err) {
    if (err.code === "ENOENT") {
      return fallback;
    }

    log.warn(`Corrupt JSON file detected at ${resolvedPath}: ${err.message}`, {
      path: resolvedPath,
      errorCode: err.code || "PARSE_ERROR",
      error: err.message
    });

    if (options.quarantineCorrupt) {
      try {
        const quarantinePath = `${resolvedPath}.corrupt.${Date.now()}`;
        await fs.promises.rename(resolvedPath, quarantinePath);
        log.info(`Quarantined corrupt file to ${quarantinePath}`);
      } catch (qErr) {
        log.warn(`Failed to quarantine ${resolvedPath}: ${qErr.message}`);
      }
    }

    if (options.throwOnCorrupt) {
      throw err;
    }

    return fallback;
  }
}

/**
 * Safely removes a JSON/state file without throwing on missing file.
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function deleteJsonSafe(filePath) {
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}
