import { chmod, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { freeSpaceAt } from "../helpers/storage-space.js";
import { AsyncSqliteDatabase } from "./AsyncSqliteDatabase.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const SPARE_BYTES = 32 * 1024 * 1024;

/** The free space a change needs for a database of this size: its copy, and some to work with. */
export const roomForCopy = (bytes) => bytes + SPARE_BYTES;

/** Where the copy from before the change is kept. There is one per database. */
export const keptCopyPath = (dbPath) => `${dbPath}.before-update`;

/**
 * Changes a database once, in one transaction, after a whole copy of it was put aside. A person can start the previous
 * version of the system again after an update, and that version then opens the changed database: a change made here must
 * therefore be one the previous version can live with. The previous version also doesn't know the version number, so rows
 * it writes later are not changed by this; the caller takes those over itself. The copy is for repairs by hand and is
 * never put back by itself: it doesn't know what was sent or deleted since.
 *
 * It happens completely or not at all: without room for the copy, or when the copy is not whole, it throws (code
 * NO_SPACE, NOT_WRITABLE or COPY_NOT_WHOLE) with the database as it was, and can be called again. NO_SPACE for the copy
 * says how much is needed and free in `details`. whyNotOpen() in opensByItself.js turns these into words for a person.
 *
 * @param {object} options
 * @param {{ get: Function, all: Function, exec: Function, batch: Function }} options.db the open database
 * @param {string} options.dbPath its file
 * @param {number} options.version the PRAGMA user_version the database has after the change; an empty one gets it too
 * @param {(db: object, from: number) => object[] | Promise<object[]>} options.build every operation still missing since version `from`, as batch() takes them
 * @param {number} [options.keepMs] how long the copy is kept
 * @returns {Promise<{ changed: boolean, copy: string | null }>}
 */
export async function changeOnce({ db, dbPath, version, build, keepMs = 30 * DAY_MS, now = Date.now, freeBytes = freeBytesAt, log = null }) {
  const from = Number((await db.get("PRAGMA user_version"))?.user_version) || 0;
  const copy = keptCopyPath(dbPath);
  if (from >= version) {
    await removeOldCopy(copy, keepMs, now, log);
    return { changed: false, copy: null };
  }
  const rows = await rowCounts(db);
  const kept = Object.values(rows).some((count) => count > 0);
  if (kept) await keepCopy({ db, copy, rows, freeBytes });
  await plainly(async () => db.batch([...(await build(db, from)), { type: "exec", sql: `PRAGMA user_version = ${Number(version)}` }]));
  log?.info?.("A database was changed for this version", { database: path.basename(dbPath), from, to: version, copyKept: kept });
  return { changed: true, copy: kept ? copy : null };
}

/** The rows of every table: what a copy must hold to be whole. */
async function rowCounts(db) {
  const counts = {};
  for (const { name } of await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
    counts[name] = Number((await db.get(`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`)).n);
  }
  return counts;
}

async function keepCopy({ db, copy, rows, freeBytes }) {
  const part = `${copy}.part`;
  const clear = async () => { for (const end of ["", "-wal", "-shm", "-journal"]) await unlink(part + end).catch(() => {}); };
  const { page_count: pages } = await db.get("PRAGMA page_count");
  const { page_size: size } = await db.get("PRAGMA page_size");
  await clear();
  const neededBytes = roomForCopy(pages * size), free = await freeBytes(path.dirname(copy));
  if (free < neededBytes) throw Object.assign(coded("NO_SPACE", "There is no room for the copy of the database"), { details: { neededBytes, freeBytes: free } });
  try {
    await plainly(async () => {
      await db.exec(`VACUUM INTO '${part.replaceAll("'", "''")}'`);
      await chmod(part, 0o600);
      await checkCopy(part, rows);
      await sync(part);
      await rename(part, copy);
      await sync(path.dirname(copy));
    });
  } catch (error) {
    await clear();
    throw error;
  }
}

async function checkCopy(file, rows) {
  const db = new AsyncSqliteDatabase(file);
  try {
    await db.init();
    const [answer] = await db.all("PRAGMA quick_check(1)");
    const there = await rowCounts(db);
    if (Object.values(answer || {})[0] !== "ok" || JSON.stringify(there) !== JSON.stringify(rows)) throw coded("COPY_NOT_WHOLE", "The copy of the database is not whole");
  } finally { await db.close(); }
}

async function removeOldCopy(copy, keepMs, now, log) {
  const info = await stat(copy).catch(() => null);
  if (!info || now() - info.mtimeMs < keepMs) return;
  await unlink(copy).then(() => log?.info?.("The copy of a database from before an update was removed", { copy: path.basename(copy) }), () => {});
}

async function sync(target) {
  const handle = await open(target, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

const freeBytesAt = async (directory) => (await freeSpaceAt(directory)).availableBytes;

const coded = (code, message, cause) => Object.assign(new Error(message), { code, cause });

/** SQLite and the file system each name a full disk and a missing permission in their own way; callers get one code. */
async function plainly(work) {
  try { return await work(); } catch (error) {
    const words = `${error?.code || ""} ${error?.message || ""}`;
    if (/ENOSPC|EDQUOT|SQLITE_FULL|disk is full/iu.test(words)) throw coded("NO_SPACE", "The disk is full", error);
    if (/EACCES|EPERM|EROFS|readonly|unable to open/iu.test(words)) throw coded("NOT_WRITABLE", "The database's folder can't be written", error);
    throw error;
  }
}
