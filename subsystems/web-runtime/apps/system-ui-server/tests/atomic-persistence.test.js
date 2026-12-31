import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  writeJsonAtomic,
  readJsonSafe,
  deleteJsonSafe,
  withFileLock,
  fileLockRegistry,
  Scope,
  normalizeScope,
  assertValidScope,
  isValidScope
} from "../../user-session-server/src/runtime-kit/index.js";

test("writeJsonAtomic creates file with restrictive permissions (0o600)", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const filePath = path.join(tmpDir, "secret.json");
  await writeJsonAtomic(filePath, { key: "secret_value" }, { mode: 0o600 });

  const stat = await fs.stat(filePath);
  assert.equal(stat.mode & 0o777, 0o600);

  const read = await readJsonSafe(filePath);
  assert.deepEqual(read, { key: "secret_value" });
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("writeJsonAtomic preserves custom permissions on replace", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const filePath = path.join(tmpDir, "custom-mode.json");
  // Create initial with 0o644
  await writeJsonAtomic(filePath, { version: 1 }, { mode: 0o644 });
  const initialStat = await fs.stat(filePath);
  assert.equal(initialStat.mode & 0o777, 0o644);

  // Overwrite without explicit mode -> should preserve 0o644
  await writeJsonAtomic(filePath, { version: 2 });
  const updatedStat = await fs.stat(filePath);
  assert.equal(updatedStat.mode & 0o777, 0o644);
  assert.deepEqual(await readJsonSafe(filePath), { version: 2 });
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("readJsonSafe quarantines corrupt/truncated JSON", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const corruptFile = path.join(tmpDir, "corrupt.json");
  await fs.writeFile(corruptFile, "{ key: broken json", "utf8");

  const fallback = { fallback: true };
  const result = await readJsonSafe(corruptFile, fallback, { quarantineCorrupt: true });
  assert.deepEqual(result, fallback);

  // Original corrupt file should have been moved away to quarantine
  let exists = true;
  try {
    await fs.stat(corruptFile);
  } catch {
    exists = false;
  }
  assert.equal(exists, false);

  // Quarantined file should exist in same directory with .corrupt suffix
  const files = await fs.readdir(tmpDir);
  const quarantined = files.find(f => f.startsWith("corrupt.json.corrupt."));
  assert.ok(quarantined, "Corrupt file should be quarantined with timestamp");
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("deleteJsonSafe removes file cleanly and handles missing gracefully", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const fileToDelete = path.join(tmpDir, "to-delete.json");
  await writeJsonAtomic(fileToDelete, { dummy: true });
  assert.equal(await deleteJsonSafe(fileToDelete), true);
  assert.equal(await deleteJsonSafe(fileToDelete), false);
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("withFileLock serializes concurrent updates without corruption", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const counterFile = path.join(tmpDir, "counter.json");
  await writeJsonAtomic(counterFile, { counter: 0 });

  // Spawn 20 concurrent update tasks
  const tasks = Array.from({ length: 20 }, (_, i) => {
    return withFileLock(counterFile, async () => {
      const current = await readJsonSafe(counterFile, { counter: 0 });
      await new Promise(res => setTimeout(res, 2)); // Simulate async non-blocking task
      await writeJsonAtomic(counterFile, { counter: current.counter + 1 });
    });
  });

  await Promise.all(tasks);

  const finalResult = await readJsonSafe(counterFile);
  assert.equal(finalResult.counter, 20, "All 20 concurrent increments must be serialized");
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("Scope constants match canonical specifications", () => {
  assert.equal(Scope.USER, "user");
  assert.equal(Scope.GROUP, "group");
  assert.equal(Scope.DEVICE, "device");
  assert.equal(Scope.ORGANIZATION, "organization");
});

test("normalizeScope normalizes valid scope representations", () => {
  assert.equal(normalizeScope("user"), "user");
  assert.equal(normalizeScope("GROUP"), "group");
  assert.equal(normalizeScope("device"), "device");
  assert.equal(normalizeScope(null, Scope.USER), "user");
  assert.equal(normalizeScope(undefined, Scope.DEVICE), "device");
});

test("isValidScope and assertValidScope enforce strict validity", () => {
  assert.equal(isValidScope("user"), true);
  assert.equal(isValidScope("group"), true);
  assert.equal(isValidScope("device"), true);
  assert.equal(isValidScope("organization"), true);
  assert.equal(isValidScope("bogus"), false);

  assert.doesNotThrow(() => assertValidScope("user"));
  assert.throws(() => assertValidScope("bogus"), /Invalid scope/);
});

test("per-Box operation locks leave no retained paths after success, failure or queued work", async () => {
  const key = path.join(os.tmpdir(), "boxes", "cleanup-" + process.pid);
  const order = [];
  let release;
  const pause = new Promise(resolve => { release = resolve; });
  const first = withFileLock(key, async () => { order.push(1); await pause; throw Error("interrupted"); });
  const second = withFileLock(key, async () => {
    assert.equal(fileLockRegistry._locks.has(key), true);
    order.push(2);
  });
  const failure = assert.rejects(first, /interrupted/);
  await withFileLock(key + "-other", async () => order.push(3));
  release();
  await Promise.all([failure, second]);
  assert.deepEqual(order, [1, 3, 2]);
  assert.equal(fileLockRegistry._locks.has(key), false);
  assert.equal(fileLockRegistry._locks.has(key + "-other"), false);
  await assert.rejects(withFileLock(key, async () => { throw Error("cancelled"); }), /cancelled/);
  assert.equal(fileLockRegistry._locks.has(key), false);
});

/** Counts the syncs of every file handle while `run` works. */
async function countSyncs(run) {
  const probe = await fs.open(os.tmpdir(), "r");
  const proto = Object.getPrototypeOf(probe), original = proto.sync;
  await probe.close();
  let syncs = 0;
  proto.sync = function sync(...args) { syncs += 1; return original.apply(this, args); };
  try { await run(); } finally { proto.sync = original; }
  return syncs;
}

test("only rebuildable state is saved without a sync", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-persist-test-"));
  const file = path.join(tmpDir, "state.json");
  try {
    assert.equal(await countSyncs(() => writeJsonAtomic(file, { n: 1 })), 2, "the file and its folder");
    assert.equal(await countSyncs(() => writeJsonAtomic(file, { n: 2 }, { rebuildable: true })), 0);
    assert.deepEqual(await readJsonSafe(file), { n: 2 });
    assert.deepEqual(await fs.readdir(tmpDir), ["state.json"], "still replaced in one step");
  } finally { await fs.rm(tmpDir, { recursive: true, force: true }); }
});

test("the rebuildable option is used for window memory, model-account marks and previews of files only", async () => {
  const root = new URL("../src/server/", import.meta.url).pathname;
  const users = [];
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js") || entry.name.includes("transpiled")) continue;
    if (/rebuildable: true/.test(await fs.readFile(path.join(entry.parentPath, entry.name), "utf8"))) users.push(entry.name);
  }
  assert.deepEqual(users.sort(), ["DesktopWindowService.js", "ThumbnailService.js", "model-account-health.js"]);
});
