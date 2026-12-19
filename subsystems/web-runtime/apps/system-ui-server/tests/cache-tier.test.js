// Settings storage, per-app caches of the signed-in account
// (2026-12-17): the OS never trims a cache; the person clears one, never while its app runs.
// The 0.2 "Application Caches" clear removed ~/.cache/appmage (no longer the cache tier) and
// every file in the shared /var/tmp, and reported at least 240 MB freed whatever happened.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readdir, rm, symlink, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import CacheTier, { cacheRoot, KNOWN } from "../src/server/helpers/CacheTier.js";
import DiskService from "../src/server/services/DiskService.js";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cache-tier-"));
  const put = async (rel, bytes) => { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), Buffer.alloc(bytes, 1)); };
  await put("appmage/browser/WebKitCache/Version 17/Records/r1", 65536);
  await put("appmage/studio/sounds/s1", 16384);
  await put("appmage/wallpaper-traits.json", 4096);
  await put("shell/WebKitCache/r", 8192);
  await put("mesa_shader_cache/index", 8192);
  return root;
}

test("only the account's own cache tier is accepted", () => {
  assert.equal(cacheRoot({ XDG_CACHE_HOME: "/var/cache/appmage/users/1000" }, 1000), "/var/cache/appmage/users/1000");
  assert.equal(cacheRoot({ XDG_CACHE_HOME: "/run/user/1000/cache" }, 1000), "/run/user/1000/cache");
  assert.equal(cacheRoot({ XDG_CACHE_HOME: "/var/cache/appmage/users/1001" }, 1000), null);
  assert.equal(cacheRoot({ XDG_CACHE_HOME: "/home/ana/.cache" }, 1000), null);
  assert.equal(cacheRoot({}, 1000), null);
});

test("caches are listed per app, largest first, with why one cannot be cleared", async () => {
  const root = await fixture();
  try {
    const tier = new CacheTier({ root, runningAppIds: async () => ["org.appmage.Studio"] });
    const { items, totalBytes } = await tier.list();
    const byKey = Object.fromEntries(items.map(i => [i.key, i]));
    assert.equal(items[0].key, "appmage/browser");
    assert.equal(byKey["appmage/browser"].appId, "org.appmage.Browser");
    assert.equal(byKey["appmage/studio"].reason, "app-running");
    assert.equal(byKey.shell.reason, "in-use");
    assert.equal(byKey.mesa_shader_cache.clearable, true);
    assert.ok(totalBytes >= 65536 + 16384 + 4096 + 8192 + 8192);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a running app's cache and the desktop's are refused; a closed app's is cleared after its service stops", async () => {
  const root = await fixture();
  try {
    const stopped = [];
    const tier = new CacheTier({ root, runningAppIds: async () => ["org.appmage.Studio"], stopUserService: async u => stopped.push(u) });
    await assert.rejects(tier.clear("appmage/studio"), { code: "APP_RUNNING" });
    assert.equal((await readdir(path.join(root, "appmage/studio"))).length, 1);
    await assert.rejects(tier.clear("shell"), { code: "IN_USE" });
    await assert.rejects(tier.clear("../../etc"), { code: "UNKNOWN_CACHE" });
    const result = await tier.clear("appmage/browser");
    assert.deepEqual(stopped, ["appmage-browser.service"]);
    assert.ok(result.freedBytes >= 65536);
    assert.deepEqual(await readdir(path.join(root, "appmage/browser")), []);
    await tier.clear("appmage/wallpaper-traits.json");
    await assert.rejects(stat(path.join(root, "appmage/wallpaper-traits.json")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("clearing never follows a symlink out of the cache", async () => {
  const root = await fixture();
  const outside = await mkdtemp(path.join(os.tmpdir(), "outside-"));
  try {
    await writeFile(path.join(outside, "precious"), "keep");
    await symlink(outside, path.join(root, "mesa_shader_cache", "link"));
    const tier = new CacheTier({ root });
    await tier.clear("mesa_shader_cache");
    assert.deepEqual(await readdir(outside), ["precious"]);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("Clean Storage clears the cache tier only, reports what it really freed and skips running apps", async () => {
  const root = await fixture();
  try {
    const service = Object.create(DiskService.prototype);
    service.appServer = { getService: async () => null };
    service._cacheTier = new CacheTier({ root, runningAppIds: async () => ["org.appmage.Studio"] });
    const result = await service.cleanStorage({ targets: ["caches"] });
    assert.ok(result.freedBytes >= 65536 && result.freedBytes < 240 * 1024 * 1024, String(result.freedBytes));
    assert.deepEqual(result.skipped.map(s => s.key).sort(), ["appmage/studio", "shell"]);
    assert.equal((await readdir(path.join(root, "appmage/studio/sounds"))).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("every cache label Settings shows is in every dictionary (labels are data, the i18n scanner cannot see them)", () => {
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(readFileSync(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const { label } of Object.values(KNOWN)) assert.ok(dict[label], `${lang}: ${label}`);
  }
});
