// 0.3 release gate (2026-12-16): a person's app data and settings live in their home,
// so an encrypted home encrypts them. Where each account's data lives is decided in ONE place, the
// resolver /usr/lib/appmage/appmage_user_dirs.py (CLI appmage-user-dirs; session code reads the
// environment it writes through helpers/user-data-paths.js). See user-home-persistence.md section 1b.
//
// This test fails on a new hand-built per-user path anywhere in shipped code or guest tooling:
//   - /var/lib/appmage/users/... or /var/cache/appmage/users/... (ask the resolver instead);
//   - /home/<a literal account name>/ in shipped code (a real bug found 2026-12-16: the gateway
//     served chat media from one developer's home for every account).
// Comments are ignored. Each remaining exception is listed with its reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

const VAR_PATH = /\/var\/(?:lib|cache)\/appmage\/users\b/u;
// Placeholder names used in examples, and the account inside a Box container image.
const HOME_EXAMPLE_NAMES = new Set(["me", "u", "user", "box", "test", "alice", "bob", "example", "you", "username", "name"]);
const HOME_LITERAL = /\/(?:var\/)?home\/([a-z_][a-z0-9_-]*)\//gu;

const VAR_ALLOWED = new Map([
  ["mkosi.extra/usr/lib/appmage/appmage_user_dirs.py", "the resolver itself"],
  ["mkosi.extra/usr/lib/appmage/appmage_dbus_server/account_storage.py", "account removal isolates the store by uid (claude-boxes; retires with TASK-879 work)"],
  ["mkosi.extra/usr/lib/appmage/appmage_cache_policy.py", "the cache tier's root for trimming every account (claude-cache, TASK-107); each account's cache path comes from the resolver"],
  ["mkosi.extra/usr/lib/appmage/appmage_dbus_server/cache_admin.py", "a comment naming the cache tier; the code asks appmage_cache_policy"],
  ["subsystems/web-runtime/apps/system-ui-server/src/server/helpers/CacheTier.js", "checks that the resolver's answer is one of the two cache places before anything is cleared"],
  ["scripts/lib/it-shared-storage-guest.py", "release test helper: asks the resolver first, then inspects the known places from outside the account"],
  ["scripts/sync-all.sh", "dev sync clears every account's WebKit cache under the cache tier (glob, not one account)"],
]);

function shippedAndGuestFiles() {
  const out = execFileSync("git", ["ls-files", "subsystems/web-runtime", "mkosi.extra", "mkosi.initrd.include", "scripts"], { cwd: repo, encoding: "utf8" });
  return out.split("\n").filter(Boolean).filter(file =>
    /\.(?:js|mjs|cjs|py|sh|rs|service|conf|socket|path|timer)$|\/[^./]+$/u.test(file)
    && !/(?:^|\/)(?:tests?|docs|vendor|node_modules|fixtures)\//u.test(file)
    && !/\.test\.(?:js|mjs)$|\.min\.js$/u.test(file));
}

function codeLines(text) {
  return text.split("\n").map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => !/^\s*(?:#|\/\/|\*|\/\*|;)/u.test(line));
}

test("no hand-built per-user /var data path outside the resolver", async () => {
  const offenders = [];
  for (const file of shippedAndGuestFiles()) {
    if (VAR_ALLOWED.has(file)) continue;
    let text;
    try { text = await readFile(path.join(repo, file), "utf8"); } catch { continue; }
    if (!VAR_PATH.test(text)) continue;
    for (const { line, number } of codeLines(text)) if (VAR_PATH.test(line)) offenders.push(`${file}:${number}: ${line.trim().slice(0, 140)}`);
  }
  assert.deepEqual(offenders, [], "ask appmage_user_dirs (CLI appmage-user-dirs, helpers/user-data-paths.js) instead");
});

test("no literal account home in shipped code", async () => {
  const offenders = [];
  for (const file of shippedAndGuestFiles()) {
    if (file.startsWith("scripts/")) continue; // host-side developer tooling runs on the developer's machine
    let text;
    try { text = await readFile(path.join(repo, file), "utf8"); } catch { continue; }
    for (const { line, number } of codeLines(text)) {
      for (const match of line.matchAll(HOME_LITERAL)) {
        if (!HOME_EXAMPLE_NAMES.has(match[1])) offenders.push(`${file}:${number}: ${line.trim().slice(0, 140)}`);
      }
    }
  }
  assert.deepEqual(offenders, [], "resolve the account's home (getpwuid / the resolver), never a literal name");
});

test("the static check fails on the old code", () => {
  // The exact lines this change removed (gateway chat media, session secret, unit).
  assert.ok(VAR_PATH.test("const dir = `/var/lib/appmage/users/${uid}`;"));
  assert.ok(VAR_PATH.test("Environment=XDG_CACHE_HOME=/var/cache/appmage/users/%i"));
  const literal = [..."`/home/alex/.local/share/appmage/chat/media/${filename}`".matchAll(HOME_LITERAL)].map(m => m[1]);
  assert.deepEqual(literal, ["alex"]);
  assert.equal(codeLines("  // /var/lib/appmage/users/<uid> in a comment").length, 0);
});
