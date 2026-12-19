// A page that fails to start because the session runtime was away
// (user-session-server restarting) starts again by itself.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { RpcTimeoutError } from "../src/client/core/RpcClient.js";
import {
  BOOT_RETRY_MAX_MS,
  bootRetryDelay,
  clearBootRetry,
  isRetryableBootError,
  scheduleBootRetry,
} from "../src/client/core/BootRetry.js";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

test("a getClientConfig timeout schedules a reload with growing, capped backoff", () => {
  const storage = memoryStorage();
  const timers = [];
  let reloads = 0;
  const options = { storage, reload: () => { reloads += 1; }, setTimer: (fn, ms) => timers.push({ fn, ms }) };
  const timeout = new RpcTimeoutError("AuthRpc.getClientConfig", 20_000);

  assert.deepEqual(scheduleBootRetry(timeout, options), { attempt: 1, delayMs: 1_000 });
  assert.deepEqual(scheduleBootRetry(timeout, options), { attempt: 2, delayMs: 2_000 });
  assert.deepEqual(timers.map((timer) => timer.ms), [1_000, 2_000]);
  timers[0].fn();
  assert.equal(reloads, 1);
  assert.equal(bootRetryDelay(50), BOOT_RETRY_MAX_MS);

  clearBootRetry(storage);
  assert.equal(scheduleBootRetry(timeout, options).attempt, 1);
});

test("only runtime-unavailable failures retry; real startup bugs still show their error", () => {
  assert.equal(isRetryableBootError({ code: "TRANSPORT_DISCONNECTED", retryable: true }), true);
  assert.equal(isRetryableBootError(new TypeError("x is undefined")), false);
  assert.equal(scheduleBootRetry(new TypeError("x is undefined"), { storage: memoryStorage(), setTimer: () => assert.fail("no retry") }), null);
});

test("index.html retries a failed start and clears the counter after a good one", async () => {
  const html = await readFile(new URL("../src/client/index.html", import.meta.url), "utf8");
  const failure = html.slice(html.indexOf("} catch (error) {", html.indexOf("loader-hidden")));
  assert.match(failure, /scheduleBootRetry\(error\)/);
  assert.match(html, /appclient-start-done[\s\S]{0,120}clearBootRetry/);
});

test("the boot's client-config request is bounded well below the generic 60 s", async () => {
  const source = await readFile(new URL("../src/client/core/SessionTokenHandler.js", import.meta.url), "utf8");
  assert.match(source, /getClientConfig`, \{\}, \{\}, \{ timeoutMs: 20_000 \}/);
});
