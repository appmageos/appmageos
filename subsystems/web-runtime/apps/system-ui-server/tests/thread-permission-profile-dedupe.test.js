// Every Assistant conversation kept its own full copy of its permission profile
// (~20 KB of rules), so 15,000 conversations were 380 MB of one profile repeated (2026-12-16
// test laptop, ai-agent/thread-permissions), all of it in every home backup. A thread's file now names
// its copy by content hash and each distinct copy is stored once; a thread's copy still never
// follows later changes to its source. On the old code each file held the whole profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "thread-perm-dedupe-"));
const profileOf = () => ({ ...structuredClone(BUILT_IN_PROFILES[0]), sourceId: BUILT_IN_PROFILES[0].id, sourceVersion: BUILT_IN_PROFILES[0].version });
const dirOf = (dir) => path.join(dir, "ai-agent", "thread-permissions");

test("many threads with the same profile store it once and each file stays small", async () => {
  const dir = tmp();
  const store = new ThreadPermissionStore(dir);
  for (let i = 0; i < 50; i += 1) await store.setProfileState(`t${i}`, { profile: profileOf(), mode: "assisted" });
  const files = fs.readdirSync(dirOf(dir)).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 50);
  for (const name of files) assert.ok(fs.statSync(path.join(dirOf(dir), name)).size < 300, `${name} holds no profile copy`);
  assert.equal(fs.readdirSync(path.join(dirOf(dir), ".profiles")).filter((n) => n.endsWith(".json")).length, 1);
  assert.deepEqual((await store.getProfileState("t7")).profile, profileOf());
  assert.equal((await store.getProfileState("t7")).mode, "assisted");
});

test("a changed copy is its own copy; the other threads keep theirs", async () => {
  const dir = tmp();
  const store = new ThreadPermissionStore(dir);
  await store.setProfileState("a", { profile: profileOf() });
  await store.setProfileState("b", { profile: profileOf() });
  const changed = { ...profileOf(), rules: [...(profileOf().rules || []), { kind: "command", pattern: "ls *", action: "allow" }] };
  await store.setProfileState("a", { profile: changed });
  assert.deepEqual((await store.getProfileState("a")).profile, changed);
  assert.deepEqual((await store.getProfileState("b")).profile, profileOf());
  // An override next to the reference keeps both.
  await store.setOverride("b", "shell", "auto");
  assert.deepEqual(await store.getOverrides("b"), { shell: "auto" });
  assert.deepEqual((await store.getProfileState("b")).profile, profileOf());
});

test("files written before keep working and are compacted once, unchanged in meaning", async () => {
  const dir = tmp();
  fs.mkdirSync(dirOf(dir), { recursive: true });
  for (const id of ["old1", "old2"]) fs.writeFileSync(path.join(dirOf(dir), `${id}.json`), JSON.stringify({ profile: profileOf(), mode: "auto", shell: "auto" }));
  const store = new ThreadPermissionStore(dir);
  assert.deepEqual((await store.getProfileState("old1")).profile, profileOf());
  const result = await store.compactAll();
  assert.equal(result.rewritten, 2);
  const raw = JSON.parse(fs.readFileSync(path.join(dirOf(dir), "old2.json"), "utf8"));
  assert.equal(raw.profile, undefined);
  assert.match(raw.profileRef, /^[0-9a-f]{64}$/u);
  assert.equal(raw.mode, "auto");
  assert.deepEqual((await store.getProfileState("old2")).profile, profileOf());
  assert.deepEqual(await store.getOverrides("old2"), { shell: "auto" });
  assert.equal((await store.compactAll()).skipped, true);
});
