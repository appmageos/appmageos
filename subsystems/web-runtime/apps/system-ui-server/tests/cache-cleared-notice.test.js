// The notification after the low-space valve cleared caches (appmage_cache_policy.py
// low_space writes /run/appmage/cache-cleared.json). Told once per person, translated, with how
// much was freed and for whom.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { cacheClearedNotice, notifyCacheCleared } from "../src/server/desktop/CacheClearedNotice.js";

const t = (key, params = {}) => `<${Object.entries(params).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), key)}>`;

test("nothing cleared, or nothing new, no notice", () => {
  assert.equal(cacheClearedNotice([], 0, t, 1000), null);
  assert.equal(cacheClearedNotice([{ uid: 1001, name: "ben", freed: 1024, at: 50 }], 50, t, 1000), null);
});

test("says how much was freed and for whom, the reader as 'you'", () => {
  const built = cacheClearedNotice([
    { uid: 1000, name: "ana", freed: 3 * 1024 ** 3, at: 100 },
    { uid: 1001, name: "ben", freed: 512 * 1024 ** 2, at: 101 },
  ], 0, t, 1000);
  assert.equal(built.latest, 101);
  assert.equal(built.notice.title, "<The disk was almost full>");
  assert.match(built.notice.text, /3\.5 GiB/u);
  assert.match(built.notice.text, /<you>, ben/u);
  assert.equal(built.notice.target.tab, "storage-analyzer");
});

test("shown once: the next sign-in does not repeat it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cache-notice-"));
  try {
    const statePath = path.join(dir, "cache-cleared.json");
    await writeFile(statePath, JSON.stringify({ cleared: [{ uid: 1001, name: "ben", freed: 2048, at: 200 }] }));
    const env = { HOME: dir, XDG_STATE_HOME: path.join(dir, "state"), APPMAGE_STATE_DIR: path.join(dir, "state/appmage") };
    const added = [];
    const notifications = { addNotification: async (n) => added.push(n) };
    await notifyCacheCleared({ appServer: null, notifications, translate: async () => t, env, statePath, uid: 1000 });
    await notifyCacheCleared({ appServer: null, notifications, translate: async () => t, env, statePath, uid: 1000 });
    assert.equal(added.length, 1);
    assert.match(added[0].text, /ben/u);
    // A missing state file (nothing ever cleared) is silent.
    assert.equal(await notifyCacheCleared({ appServer: null, notifications, translate: async () => t, env, statePath: path.join(dir, "none"), uid: 1000 }), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
