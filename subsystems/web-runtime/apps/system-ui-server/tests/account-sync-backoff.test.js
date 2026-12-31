import test from "node:test";
import assert from "node:assert/strict";
import { AccountSyncBackoff } from "../src/server/services/AccountSyncBackoff.js";

test("a refused sign-in waits for the person to sign in again, logged once", () => {
  let now = 0;
  const backoff = new AccountSyncBackoff({ now: () => now });
  const expired = new Error("Token has been expired or revoked.");
  assert.equal(backoff.ready("a", "t1"), true);
  assert.equal(backoff.failed("a", expired, "t1"), true, "the first failure is logged");
  for (const minutes of [1, 30, 600]) {
    now = minutes * 60_000;
    assert.equal(backoff.ready("a", "t1"), false, `still waiting after ${minutes} min with the same sign-in`);
  }
  assert.equal(backoff.failed("a", expired, "t1"), false, "the same reason is not logged again");
  assert.equal(backoff.problem("a").needsSignIn, true);
  assert.equal(backoff.ready("a", "t2"), true, "a new sign-in is tried at once");
});

test("other failures are retried after 1, 2, 4 … minutes, at most hourly, and a success resets", () => {
  let now = 0;
  const backoff = new AccountSyncBackoff({ now: () => now });
  const steps = [];
  for (let i = 0; i < 9; i += 1) {
    backoff.failed("m", new Error("server said 500"));
    let wait = 0;
    while (!backoff.ready("m")) { now += 60_000; wait += 1; }
    steps.push(wait);
  }
  assert.deepEqual(steps, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
  backoff.succeeded("m");
  backoff.failed("m", new Error("server said 500"));
  now += 60_000;
  assert.equal(backoff.ready("m"), true, "after a success the pacing starts again at one minute");
});

test("Mail's sync loop goes through the backoff (2026-12-18: an expired token logged twice a minute)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/services/UnifiedMailService.js", import.meta.url), "utf8");
  assert.match(source, /_syncBackoff\.ready\(acc\.id/);
  assert.match(source, /if \(this\._syncBackoff\.failed\(acc\.id, err, signInKey\)\)/);
});

test("words that only sound like a refused sign-in don't stop the checks until a new sign-in", () => {
  let now = 0;
  const backoff = new AccountSyncBackoff({ now: () => now });
  for (const error of [Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }), Object.assign(new Error("Request 401 of the session expired"), { status: 503 }),
    Object.assign(new Error("User rate limit exceeded"), { status: 403 })]) {
    backoff.failed("a", error, "key");
    now += 24 * 60 * 60_000;
    assert.equal(backoff.ready("a", "key"), true, error.message);
    backoff.succeeded("a");
  }
  backoff.failed("a", Object.assign(new Error("Please"), { status: 401 }), "key");
  now += 24 * 60 * 60_000;
  assert.equal(backoff.ready("a", "key"), false);
});
