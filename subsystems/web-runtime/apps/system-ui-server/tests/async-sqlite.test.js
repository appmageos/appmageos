import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import fs from "fs";
import path from "path";
import os from "os";
import { AsyncSqliteDatabase } from "../src/server/database/AsyncSqliteDatabase.js";

describe("AsyncSqliteDatabase non-blocking worker engine", () => {
  const tmpDir = path.join(os.tmpdir(), `test_async_sqlite_${Date.now()}`);
  const dbPath = path.join(tmpDir, "test.db");
  let db;

  before(async () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    db = new AsyncSqliteDatabase(dbPath);
    await db.init();
  });

  after(async () => {
    if (db) await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("executes table creation and pragma setup", async () => {
    await db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT,
        created_at TEXT NOT NULL
      );
    `);

    const tables = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='users'");
    assert.strictEqual(tables.length, 1);
    assert.strictEqual(tables[0].name, "users");
  });

  it("handles async prepared statements (run, get, all)", async () => {
    const insertStmt = db.prepare("INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, ?)");
    const res = await insertStmt.run(["u1", "Alice", "alice@example.com", "2026-08-26T00:00:00.000Z"]);
    assert.ok(res);

    await insertStmt.run(["u2", "Bob", "bob@example.com", "2026-08-26T00:00:00.000Z"]);

    const user1 = await db.prepare("SELECT * FROM users WHERE id = ?").get(["u1"]);
    assert.strictEqual(user1.name, "Alice");
    assert.strictEqual(user1.email, "alice@example.com");

    const allUsers = await db.prepare("SELECT * FROM users ORDER BY id ASC").all();
    assert.strictEqual(allUsers.length, 2);
    assert.strictEqual(allUsers[0].name, "Alice");
    assert.strictEqual(allUsers[1].name, "Bob");
  });

  it("executes transactional batches atomically", async () => {
    await db.batch([
      { sql: "INSERT INTO users VALUES (?, ?, ?, ?)", params: ["u3", "Charlie", "charlie@example.com", "2026-08-26T00:00:00.000Z"] },
      { sql: "INSERT INTO users VALUES (?, ?, ?, ?)", params: ["u4", "Diana", "diana@example.com", "2026-08-26T00:00:00.000Z"] }
    ]);

    const count = await db.get("SELECT COUNT(*) as total FROM users");
    assert.strictEqual(count.total, 4);
  });

  it("handles errors gracefully without crashing the worker", async () => {
    await assert.rejects(async () => {
      // Duplicate primary key
      await db.prepare("INSERT INTO users VALUES (?, ?, ?, ?)").run(["u1", "Duplicate", "dup@example.com", "2026-08-26"]);
    }, /UNIQUE constraint failed/);

    // Database should still be functional after an error
    const count = await db.get("SELECT COUNT(*) as total FROM users");
    assert.strictEqual(count.total, 4);
  });
});
