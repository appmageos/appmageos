// 2026-12-17 portable install: wallpaper traits were cached in ~/.cache inside the home (CoW,
// compressed Btrfs, outside the No_COW cache tier). The session's own account uses its cache
// tier, XDG_CACHE_HOME, which the user-dirs resolver sets to /var/cache/appmage/users/<uid>.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import WallpaperLibrary from "../src/server/helpers/WallpaperLibrary.js";

function withEnv(env, fn) {
  const saved = { HOME: process.env.HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("the session's own wallpaper traits cache lives in the cache tier", () => {
  const library = new WallpaperLibrary(null, { bundledDirs: [] });
  withEnv({ HOME: "/home/ana", XDG_CACHE_HOME: "/var/cache/appmage/users/1000" }, () => {
    assert.equal(library.cacheFileFor({ home: "/home/ana" }), "/var/cache/appmage/users/1000/appmage/wallpaper-traits.json");
    // Another account's home is not this session's cache tier.
    assert.equal(library.cacheFileFor({ home: "/home/ben" }), "/home/ben/.cache/appmage/wallpaper-traits.json");
  });
  assert.equal(library.cacheFileFor(null), null);
  assert.ok(os.homedir());
});
