// One change of a database after an update: whole or not at all, with one copy of the database from before it.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AsyncSqliteDatabase } from "../src/server/database/AsyncSqliteDatabase.js";
import { changeOnce, keptCopyPath } from "../src/server/database/changeOnce.js";

async function withDatabase(run, { rows = 3 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "change-once-"));
  const dbPath = path.join(dir, "it's.db"), db = new AsyncSqliteDatabase(dbPath);
  await db.init();
  await db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
  for (let i = 0; i < rows; i += 1) await db.run("INSERT INTO notes (text) VALUES (?)", [`note ${i}`]);
  const build = () => [{ type: "exec", sql: "ALTER TABLE notes ADD COLUMN mark TEXT" }, { type: "run", sql: "UPDATE notes SET mark = ?", params: ["new"] }];
  const columns = async () => (await db.all("PRAGMA table_info(notes)")).map((c) => c.name);
  const version = async () => (await db.get("PRAGMA user_version")).user_version;
  try { await run({ dir, dbPath, db, build, columns, version, change: (more) => changeOnce({ db, dbPath, version: 1, build, ...more }) }); }
  finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
}

test("the change is made once and the copy holds everything from before it, also what was only in the write-ahead log", () => withDatabase(async ({ dir, dbPath, db, columns, change }) => {
  assert.deepEqual(await change(), { changed: true, copy: keptCopyPath(dbPath) });
  assert.deepEqual(await columns(), ["id", "text", "mark"]);
  const copy = new AsyncSqliteDatabase(keptCopyPath(dbPath));
  await copy.init();
  assert.deepEqual((await copy.all("SELECT * FROM notes")).map((r) => ({ ...r })), [0, 1, 2].map((i) => ({ id: i + 1, text: `note ${i}` })));
  await copy.close();
  assert.equal((await stat(keptCopyPath(dbPath))).mode & 0o777, 0o600);
  await db.run("UPDATE notes SET mark = 'mine'");
  assert.deepEqual(await change(), { changed: false, copy: null });
  assert.equal((await db.get("SELECT mark FROM notes")).mark, "mine");
  assert.equal((await readdir(dir)).filter((n) => n.includes("before-update")).length, 1);
}));

test("the steps still missing are asked for from the version the database has", () => withDatabase(async ({ db, version, change }) => {
  await db.exec("PRAGMA user_version = 2");
  let asked = null;
  await change({ version: 3, build: (given, from) => { asked = [given === db, from]; return []; } });
  assert.deepEqual([asked, await version()], [[true, 2], 3]);
}));

test("a statement that fails in the middle leaves rows, columns and version as they were, and the change can be made again", () => withDatabase(async ({ db, build, columns, version, change }) => {
  await assert.rejects(change({ build: () => [...build(), { type: "exec", sql: "INSERT INTO nowhere VALUES (1)" }, { type: "exec", sql: "DELETE FROM notes" }] }), /nowhere/u);
  assert.deepEqual([await columns(), await version(), (await db.get("SELECT COUNT(*) AS n FROM notes")).n], [["id", "text"], 0, 3]);
  assert.equal((await change()).changed, true);
}));

test("without room or permission for the copy nothing is changed and nothing half made stays", () => withDatabase(async ({ dir, columns, change }) => {
  await assert.rejects(change({ freeBytes: async () => 1000 }), { code: "NO_SPACE" });
  if (process.getuid() !== 0) {
    await chmod(dir, 0o500);
    try { await assert.rejects(change(), { code: "NOT_WRITABLE" }); } finally { await chmod(dir, 0o700); }
  }
  assert.deepEqual(await columns(), ["id", "text"]);
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes("before-update")), []);
}));

test("after a power cut between copy and change the next start makes a fresh copy, also over a half-written one", () => withDatabase(async ({ dir, dbPath, db, columns, change }) => {
  await assert.rejects(change({ build: () => { throw new Error("power cut"); } }), /power cut/u);
  await writeFile(`${keptCopyPath(dbPath)}.part`, "half");
  await db.run("INSERT INTO notes (text) VALUES ('written meanwhile')");
  await change();
  assert.deepEqual(await columns(), ["id", "text", "mark"]);
  assert.deepEqual((await readdir(dir)).filter((n) => n.includes("before-update")), [path.basename(keptCopyPath(dbPath))]);
  const copy = new AsyncSqliteDatabase(keptCopyPath(dbPath));
  await copy.init();
  assert.equal((await copy.get("SELECT COUNT(*) AS n FROM notes")).n, 4);
  await copy.close();
}));

test("the kept copy goes after its time and not before", () => withDatabase(async ({ dbPath, change }) => {
  const copy = keptCopyPath(dbPath);
  await change(); await change();
  assert.ok(await stat(copy));
  const old = new Date(Date.now() - 31 * 24 * 3600 * 1000);
  await utimes(copy, old, old);
  await change();
  await assert.rejects(stat(copy), { code: "ENOENT" });
}));

test("a new, empty database needs no copy and gets the version too", () => withDatabase(async ({ version, change }) => {
  assert.deepEqual([await change(), await version()], [{ changed: true, copy: null }, 1]);
}, { rows: 0 }));
