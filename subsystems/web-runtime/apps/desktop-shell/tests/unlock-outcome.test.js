// The lock screen's words: a wait and a check without an answer never say that the password is wrong, and the wait
// reaches the page over the RPC connection.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { countDown, unlockOutcome } from "../src/client/UnlockOutcome.js";
import { RpcError } from "../../system-ui-server/src/client/core/RpcClient.js";
import { errorEnvelope } from "../../user-session-server/src/shared/protocol.js";

const t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
const overTheWire = (error) => new RpcError(errorEnvelope(1, Object.assign(new Error("raw words of the system"), error)).error);

test("each answer has its own words, and none shows the system's text", () => {
  assert.deepEqual(unlockOutcome(null, t), { text: "Incorrect password. Please try again.", waitSeconds: 0 });
  assert.deepEqual(unlockOutcome(overTheWire({ code: "TOO_MANY_ATTEMPTS", retryAfterSeconds: 65 }), t), { text: "Too many attempts. Try again in 1:05.", waitSeconds: 65 });
  assert.deepEqual(unlockOutcome(overTheWire({ code: "TOO_MANY_ATTEMPTS" }), t), { text: "Too many attempts. Wait a few minutes, then try again.", waitSeconds: 0 });
  for (const code of ["PASSWORD_CHECK_UNAVAILABLE", "TRANSPORT_DISCONNECTED", undefined]) assert.deepEqual(unlockOutcome(overTheWire({ code }), t), { text: "The password couldn't be checked. Try again.", waitSeconds: 0 });
});

test("the wait follows the clock, so a suspend in between does not make it longer", () => {
  let now = 0, next = null;
  const seen = [];
  const stop = countDown(15, { onTick: (left) => seen.push(left), onEnd: () => seen.push("end"), now: () => now, elapsed: () => 0, setTimer: (fn) => { next = fn; return 1; }, clearTimer: () => { next = null; } });
  now = 1000; next();
  now = 60_000; next();
  assert.deepEqual(seen, [15, 14, "end"]);
  stop();
  countDown(5, { onTick: () => {}, onEnd: () => {}, now: () => now, elapsed: () => 0, setTimer: (fn) => { next = fn; return 1; }, clearTimer: () => { next = null; } })();
  assert.equal(next, null);
});

test("a clock set back a year does not keep the field closed", () => {
  let now = 0, page = 0, next = null;
  const seen = [];
  countDown(15, { onTick: (left) => seen.push(left), onEnd: () => seen.push("end"), now: () => now, elapsed: () => page, setTimer: (fn) => { next = fn; return 1; }, clearTimer: () => {} });
  now = -365 * 24 * 3600_000; page = 1000; next();
  now += 14_000; page = 15_000; next();
  assert.deepEqual(seen, [15, 14, "end"]);
});

test("the lock screen gives the field back after a failure, whatever it was", async () => {
  const source = await readFile(new URL("../src/client/components/lock/OsLockScreen.js", import.meta.url), "utf8");
  assert.match(source, /onEnd: \(\) => \{ message\.textContent = ""; ready\(\); \}/);
  assert.match(source, /if \(!waitSeconds\) \{ ready\(\); return; \}/);
  assert.doesNotMatch(source, /Authentication error|err\.message/);
});
