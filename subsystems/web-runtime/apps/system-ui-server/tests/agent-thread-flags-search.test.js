import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { AsyncSqliteDatabase } from "../src/server/database/AsyncSqliteDatabase.js";

function tmpUserDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-threadflags-"));
}

test("setFlag toggles pinned/starred/archived independently", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await store.setFlag("t1", "pinned", true);
  await store.setFlag("t1", "starred", true);
  const [thread] = await store.listThreads();
  assert.equal(thread.pinned, true);
  assert.equal(thread.starred, true);
  assert.equal(thread.archived, false);
  await store.close();
});

test("setFlag rejects an unknown flag name", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await assert.rejects(() => store.setFlag("t1", "bogus", true));
  await store.close();
});

test("setFlag does not bump updatedAt (pinning shouldn't reorder a 'most recent' sort)", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  const before = (await store.listThreads())[0].updatedAt;
  await new Promise((r) => setTimeout(r, 5));
  await store.setFlag("t1", "pinned", true);
  const after = (await store.listThreads())[0].updatedAt;
  assert.equal(before, after);
  await store.close();
});

test("incrementUnread accumulates, markRead resets to zero", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hi" }]);
  await store.incrementUnread("t1");
  await store.incrementUnread("t1");
  assert.equal((await store.listThreads())[0].unreadCount, 2);
  await store.markRead("t1");
  assert.equal((await store.listThreads())[0].unreadCount, 0);
  await store.close();
});

test("searchMessages finds a matching message with a snippet, across threads", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "what is my favorite color" }]);
  await store.append("t2", [{ role: "assistant", content: "your favorite color is teal, you told me earlier" }]);
  const results = await store.searchMessages("favorite color");
  assert.equal(results.length, 2);
  assert.ok(results.some((r) => r.threadId === "t1"));
  assert.ok(results.some((r) => r.threadId === "t2" && /teal/.test(r.snippet)));
  await store.close();
});

test("searchMessages is case-insensitive and returns [] for an empty query", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "Hello World" }]);
  assert.equal((await store.searchMessages("hello world")).length, 1);
  assert.deepEqual(await store.searchMessages(""), []);
  assert.deepEqual(await store.searchMessages("   "), []);
  await store.close();
});

test("searchMessages respects maxResults", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `needle ${i}` })));
  const results = await store.searchMessages("needle", { maxResults: 3 });
  assert.equal(results.length, 3);
  await store.close();
});

test("legacy JsonThreadStore data is imported automatically on first init", async () => {
  const userDir = tmpUserDir();
  const legacyDir = path.join(userDir, "ai-agent", "threads");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "legacy1.json"),
    JSON.stringify({
      threadId: "legacy1",
      title: "Old thread",
      pinned: true,
      starred: false,
      archived: false,
      unreadCount: 2,
      createdAt: 1000,
      updatedAt: 2000,
      messages: [{ role: "user", content: "hello from the old store" }],
    })
  );
  fs.writeFileSync(path.join(legacyDir, "legacy1.archive.jsonl"), `${JSON.stringify({ role: "user", content: "archived line", archivedAt: 500 })}\n`);

  const store = new SqliteThreadStore(userDir);
  const threads = await store.listThreads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].threadId, "legacy1");
  assert.equal(threads[0].title, "Old thread");
  assert.equal(threads[0].pinned, true);
  assert.equal(threads[0].unreadCount, 2);
  // Both the old live message and the old archived (pre-compaction) message land in
  // the new full display history -- there's no more separate archive table for the
  // archived one to go (see SqliteThreadStore's header comment).
  const imported = (await store.load("legacy1")).map((m) => m.content);
  assert.deepEqual(imported, ["archived line", "hello from the old store"]);
  await store.close();
});

test("an existing threads.db predating the compaction columns gets them added, not rebuilt (ALTER TABLE, not CREATE)", async () => {
  const userDir = tmpUserDir();
  const dbDir = path.join(userDir, "ai-agent");
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dbDir, "threads.db");

  // Simulate a threads.db created by an older build, before compacted_summary/
  // compacted_through_seq existed -- CREATE TABLE IF NOT EXISTS is a no-op against an
  // already-existing table, so this only works if _migrateSchema also does the
  // ALTER TABLE forward-migration (this is a regression test for exactly the gap
  // caught live against real VM data during this migration -- "no such column:
  // compacted_summary" the first time loadAgentContext/compactContext ran against a
  // pre-existing db file).
  const raw = new AsyncSqliteDatabase(dbPath);
  await raw.init();
  await raw.exec(`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY, title TEXT, pinned INTEGER NOT NULL DEFAULT 0,
      starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, seq INTEGER NOT NULL,
      role TEXT, content TEXT, data TEXT NOT NULL, created_at INTEGER NOT NULL
    );
  `);
  await raw.run("INSERT INTO threads (thread_id, pinned, starred, archived, unread_count, created_at, updated_at) VALUES (?, 0, 0, 0, 0, ?, ?)", ["old-thread", Date.now(), Date.now()]);
  await raw.run("INSERT INTO messages (thread_id, seq, role, content, data, created_at) VALUES (?, 0, 'user', 'hello', ?, ?)", ["old-thread", JSON.stringify({ role: "user", content: "hello" }), Date.now()]);
  await raw.close();

  const store = new SqliteThreadStore(userDir);
  await store.append("old-thread", [{ role: "assistant", content: "hi there" }]);
  const context = await store.loadAgentContext("old-thread");
  assert.deepEqual(context.map((m) => m.content), ["hello", "hi there"]);
  await store.close();
});

test("AIAgentService increments unread on background thread turn outcome and markThreadRead clears it", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const userDir = tmpUserDir();
  const service = new AIAgentService({
    name: "AIAgentService",
    eventBus: { on: () => {} },
    io: { emit: () => {} },
    getService: async () => null,
  });
  service._threadStores = new Map();
  service.historyCompactor = { maybeCompact: async () => {} };
  service.identity = { requireCurrentUser: () => ({ name: "testuser", home: userDir }) };
  service.osConfig = { getCurrentUserConfigDir: () => userDir };

  const store = service._storeForCurrentUser();

  // 1. Initial user message on thread-1
  await store.append("thread-1", [{ role: "user", content: "Hello background task" }]);
  assert.equal((await store.listThreads())[0].unreadCount, 0);

  // 2. Turn completes on thread-1 (e.g. while user moved to thread-2)
  await service._handleLoopOutcome("thread-1", store, {
    type: "message",
    message: { role: "assistant", content: "Task finished in background!", timestamp: Date.now() },
    usage: { prompt_tokens: 10, completion_tokens: 20 }
  }, null);

  const threadsAfterFinish = await store.listThreads();
  const thread1 = threadsAfterFinish.find(t => t.threadId === "thread-1");
  assert.ok(thread1);
  assert.equal(thread1.unreadCount, 1);

  // 3. User switches to thread-1 and marks read
  await service.markThreadRead("thread-1");
  const threadsAfterRead = await store.listThreads();
  assert.equal(threadsAfterRead.find(t => t.threadId === "thread-1").unreadCount, 0);

  // 4. Failed turn also increments unread so user knows it failed
  await service._handleTurnFailure("thread-1", store, new Error("API rate limit"));
  const threadsAfterFail = await store.listThreads();
  assert.equal(threadsAfterFail.find(t => t.threadId === "thread-1").unreadCount, 1);

  await store.close();
});

