// Coverage for AIProviderBase.fetchWithRetry/isTransientNetworkError (2026-08-28) --
// a live, repeated failure this session: Bun's fetch() throwing "The socket connection
// was closed unexpectedly" against Gemini's API, confirmed NOT caused by the backend
// process itself crashing/restarting (checked the service's own journal, no restart at
// the failure's timestamp) -- a transient dropped TCP connection that usually succeeds
// moments later, so it's worth retrying automatically rather than surfacing immediately.
import { test, after } from "node:test";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";

restoreGlobalsAfter(["fetch"], after);
import assert from "node:assert/strict";
import { AIProviderBase } from "../src/server/ai/providers/AIProviderBase.js";

function makeProvider() {
  const provider = Object.create(AIProviderBase.prototype);
  provider.log = { warn: () => {}, error: () => {}, info: () => {} };
  provider.delay = async () => {}; // no real waiting in tests
  return provider;
}

test("isTransientNetworkError matches known transport-level failure messages", () => {
  const provider = makeProvider();
  assert.equal(provider.isTransientNetworkError(new Error("The socket connection was closed unexpectedly")), true);
  assert.equal(provider.isTransientNetworkError(new Error("connect ECONNRESET")), true);
  assert.equal(provider.isTransientNetworkError(new Error("fetch failed")), true);
  assert.equal(provider.isTransientNetworkError(new Error("Gemini API error: 503 high demand")), false);
  assert.equal(provider.isTransientNetworkError(new Error("Invalid API key")), false);
});

test("fetchWithRetry retries a transient failure and succeeds once the underlying fetch recovers", async () => {
  const provider = makeProvider();
  let calls = 0;
  const fakeResponse = { ok: true };
  global.fetch = async () => {
    calls += 1;
    if (calls < 3) throw new Error("The socket connection was closed unexpectedly");
    return fakeResponse;
  };
  const response = await provider.fetchWithRetry("https://example.test", {}, { maxRetries: 3, baseDelayMs: 1 });
  assert.equal(response, fakeResponse);
  assert.equal(calls, 3);
});

test("fetchWithRetry gives up and throws after exhausting maxRetries", async () => {
  const provider = makeProvider();
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly");
  };
  // One coded "could not be reached" error; the library's words only as its cause (log).
  await assert.rejects(
    () => provider.fetchWithRetry("https://example.test", {}, { maxRetries: 2, baseDelayMs: 1 }),
    (error) => error.code === "NETWORK_UNREACHABLE" && /could not be reached/.test(error.message)
      && !/socket/.test(error.message) && /socket connection was closed/.test(error.cause?.message),
  );
  assert.equal(calls, 3); // initial attempt + 2 retries
});

test("fetchWithRetry does NOT retry a non-transient error (fails fast)", async () => {
  const provider = makeProvider();
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw new Error("Invalid URL");
  };
  await assert.rejects(() => provider.fetchWithRetry("https://example.test", {}, { maxRetries: 3, baseDelayMs: 1 }));
  assert.equal(calls, 1);
});

test("fetchWithRetry does NOT retry once the caller's own signal has been aborted", async () => {
  const provider = makeProvider();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly");
  };
  await assert.rejects(() => provider.fetchWithRetry("https://example.test", { signal: controller.signal }, { maxRetries: 3, baseDelayMs: 1 }));
  assert.equal(calls, 1);
});
