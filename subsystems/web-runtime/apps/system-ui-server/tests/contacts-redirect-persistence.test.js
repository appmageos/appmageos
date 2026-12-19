import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { ContactsStorage } from "../src/server/contacts/ContactsStorage.js";

async function freshDirectory() {
  return path.join(os.tmpdir(), `appmage_contacts_redirects_${crypto.randomBytes(4).toString("hex")}`);
}

test("Merge redirects survive a fresh storage reload from the same database", async () => {
  const baseDir = await freshDirectory();
  const first = new ContactsStorage({ baseDir });
  await first.init();
  first.redirects.set("old-a", "survivor");
  first.redirects.set("old-b", "survivor");
  await first.flushNow();
  const second = new ContactsStorage({ baseDir });
  await second.init();
  expect([...second.redirects.entries()].sort()).toEqual([["old-a", "survivor"], ["old-b", "survivor"]]);
  fs.rmSync(baseDir, { recursive: true, force: true });
});

test("A removed redirect does not come back, and an unrelated flush keeps the stored redirects", async () => {
  const baseDir = await freshDirectory();
  const first = new ContactsStorage({ baseDir });
  await first.init();
  first.redirects.set("old-a", "survivor");
  first.redirects.set("old-b", "survivor");
  await first.flushNow();
  first.redirects.delete("old-b");
  await first.flushNow();
  const second = new ContactsStorage({ baseDir });
  await second.init();
  expect([...second.redirects.entries()]).toEqual([["old-a", "survivor"]]);
  await second.flushNow();   // flushing again without changes must not drop the stored redirect
  const third = new ContactsStorage({ baseDir });
  await third.init();
  expect([...third.redirects.entries()]).toEqual([["old-a", "survivor"]]);
  fs.rmSync(baseDir, { recursive: true, force: true });
});

test("Self-redirects and empty ids are never stored", async () => {
  const baseDir = await freshDirectory();
  const first = new ContactsStorage({ baseDir });
  await first.init();
  first.redirects.set("same", "same");
  first.redirects.set("", "survivor");
  first.redirects.set("ok", "survivor");
  await first.flushNow();
  const second = new ContactsStorage({ baseDir });
  await second.init();
  expect([...second.redirects.entries()]).toEqual([["ok", "survivor"]]);
  fs.rmSync(baseDir, { recursive: true, force: true });
});

test("A failed flush leaves the previously stored redirects intact (transactional), and the database is not recreated", async () => {
  const baseDir = await freshDirectory();
  const first = new ContactsStorage({ baseDir });
  await first.init();
  first.redirects.set("old-a", "survivor");
  await first.flushNow();
  const mainDatabaseFiles = () => fs.readdirSync(baseDir).filter(name => !/-(wal|shm|journal)$/u.test(name)).sort();
  const dbFiles = mainDatabaseFiles();
  first.redirects.set("old-b", "survivor");
  const realBatch = first.sqliteDb.batch.bind(first.sqliteDb);
  first.sqliteDb.batch = async ops => realBatch([...ops, { type: "exec", sql: "INSERT INTO table_that_does_not_exist VALUES (1);" }]);   // fails at the end: the whole batch must roll back
  let failure = null;
  try { await first.flushNow(); } catch (error) { failure = error; }
  expect(failure?.message).toMatch(/no such table/u);
  expect(mainDatabaseFiles()).toEqual(dbFiles);
  const second = new ContactsStorage({ baseDir });
  await second.init();
  expect([...second.redirects.entries()]).toEqual([["old-a", "survivor"]]);
  fs.rmSync(baseDir, { recursive: true, force: true });
});
