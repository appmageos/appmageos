// 2026-12-17, fresh portable install: a root process (most likely user-session-server@0) resolved its uid with
// `process.getuid() || 1000`, so uid 0 became "1000" and it created /var/lib/appmage/machines/users/1000 as
// root:root 0700 before that account had signed in. Its own session then failed every Box listing with
// "Machines storage listing failed for components (EACCES)": App Center could not list or install Android,
// Windows, Ubuntu or Arch apps. (On a dev VM the person's own session had made users/1000 first, so it never
// showed there.) An install that already carries such a directory is repaired at login by
// mkosi.extra/usr/lib/appmage/appmage_machines_owner.py (tests/test_machines_owner.py). These tests fail on the old code.
import { test, expect, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { rm, stat } from "node:fs/promises";
import { MachinesMetadataStore } from "../src/server/services/machines/storage/MachinesMetadataStore.js";

const temps = [];
const realGetuid = process.getuid;
const tempDir = () => { const dir = path.join(os.tmpdir(), `machines-owner-${crypto.randomUUID()}`); temps.push(dir); return dir; };
const exists = target => stat(target).then(() => true, () => false);

afterEach(async () => {
  process.getuid = realGetuid;
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("a root process with no uid uses its own directory (users/0), never users/1000", async () => {
  const baseDir = tempDir();
  process.getuid = () => 0;
  const store = new MachinesMetadataStore({ baseDir });
  expect(store.getUserDir()).toBe(path.join(baseDir, "users", "0"));
  const listed = await store.listComponents("user");
  expect(listed).toEqual([]);
  await store.initStore("user");
  expect(await exists(path.join(baseDir, "users", "1000"))).toBe(false);
  expect(await exists(path.join(baseDir, "users", "0", "components"))).toBe(true);
});

test("a process never creates another account's Box directory", async () => {
  const baseDir = tempDir();
  process.getuid = () => 0;
  const store = new MachinesMetadataStore({ baseDir });
  await expect(store.initStore("user", 1000)).rejects.toMatchObject({ code: "FOREIGN_USER_SCOPE" });
  expect(await exists(path.join(baseDir, "users", "1000"))).toBe(false);
});
