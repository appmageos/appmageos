import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat, readdir, rm, utimes } from "node:fs/promises";
import path from "node:path";
import { OfficeFileService } from "../src/server/services/office/OfficeFileService.js";
import { OfficeRecoveryService } from "../src/server/services/office/OfficeRecoveryService.js";
import { OfficeRecentFilesService } from "../src/server/services/office/OfficeRecentFilesService.js";

async function fixture(t) {
  const root = await mkdtemp("/tmp/appmage-office-persistence-");
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Office async file writes preserve content/mode and reject changed documents", async t => {
  const root = await fixture(t), file = path.join(root, "draft.txt"), service = new OfficeFileService(null);
  assert.deepEqual(await service.stat(file), { exists: false });
  const first = await service.writeFileAtomic(file, "original", "txt");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await service.readFile(file)).content, "original");
  await service.writeFileAtomic(file, "second", "txt", first.stat.mtime);
  const old = await service.stat(file);
  await utimes(file, new Date(), new Date(old.mtime + 1000));
  await assert.rejects(service.writeFileAtomic(file, "lost update", "txt", old.mtime), { code: "DOCUMENT_CHANGED" });
  assert.equal(await readFile(file, "utf8"), "second");
  const binary = path.join(root, "draft.docx");
  await service.writeFileAtomic(binary, "data:application/octet-stream;base64,AAECAw==", "docx");
  assert.equal((await service.readFile(binary)).content, "data:application/octet-stream;base64,AAECAw==");
  assert.equal((await readdir(root)).some(name => name.includes(".tmp.")), false);
});

test("Office recovery validates identities before I/O and ignores mismatched or corrupt snapshots", async t => {
  const root = await fixture(t), service = new OfficeRecoveryService(null);
  service.recoveryDir = path.join(root, "recovery");
  assert.deepEqual(await service.listSnapshots(), { snapshots: [] });
  await assert.rejects(stat(service.recoveryDir), { code: "ENOENT" });
  for (const sessionId of ["../escape", "/tmp/escape", "a/b", "", "x".repeat(129), null]) {
    await assert.rejects(service.saveSnapshot({ sessionId, data: "private" }), { code: "INVALID_SESSION_ID" });
    await assert.rejects(service.clearSnapshot(sessionId), { code: "INVALID_SESSION_ID" });
  }
  await service.saveSnapshot({ sessionId: "owned-1", title: "Owned", data: "synthetic", timestamp: 1 });
  assert.equal((await stat(service.snapshotPath("owned-1"))).mode & 0o777, 0o600);
  await writeFile(service.snapshotPath("wrong"), JSON.stringify({ sessionId: "elsewhere" }));
  await writeFile(service.snapshotPath("broken"), "{");
  assert.deepEqual((await service.listSnapshots()).snapshots.map(row => row.sessionId), ["owned-1"]);
  await service.clearSnapshot("owned-1");
  await service.clearSnapshot("owned-1");
  assert.deepEqual(await service.listSnapshots(), { snapshots: [] });
});

test("Office recent files serialize overlapping writes, deduplicate, bound and recover corrupt JSON", async t => {
  const root = await fixture(t), service = new OfficeRecentFilesService(null);
  service.storageFile = path.join(root, "recent.json");
  assert.deepEqual(await service.getRecentFiles(), { files: [] });
  await Promise.all(Array.from({ length: 12 }, (_, i) => service.recordRecentFile({ path: `/synthetic/${i}`, title: `Owned ${i}`, timestamp: i + 1 })));
  assert.equal((await service.getRecentFiles()).files.length, 12);
  await service.recordRecentFile({ path: "/synthetic/0", title: "Updated" });
  assert.equal((await service.getRecentFiles()).files[0].title, "Updated");
  assert.equal((await service.getRecentFiles()).files.length, 12);
  await Promise.all(Array.from({ length: 40 }, (_, i) => service.recordRecentFile({ path: `/synthetic/more-${i}` })));
  assert.equal((await service.getRecentFiles()).files.length, 30);
  assert.equal((await stat(service.storageFile)).mode & 0o777, 0o600);
  await writeFile(service.storageFile, "broken");
  assert.deepEqual(await service.getRecentFiles(), { files: [] });
  await service.recordRecentFile({ path: "/synthetic/new" });
  assert.equal((await service.getRecentFiles()).files.length, 1);
});
