// The Assistant's stable prefix (system instruction + tools) is cached explicitly on Gemini.
// Measured 2026-12-07 on a test laptop: voice calls are ~3.2k tokens, under Gemini's 4,096-token
// implicit-cache floor, so they were never cached (0 cached tokens on back-to-back calls with the
// same prefix). These tests fail on the old provider, which always resent the whole prefix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";
import { AppMageCloudProvider } from "../src/server/ai/providers/AppMageCloudProvider.js";
import { GeminiPromptCache, geminiPromptCache, TTL_SECONDS, REFRESH_MARGIN_MS, FAILURE_BACKOFF_MS, explicitCacheModel } from "../src/server/ai/providers/GeminiPromptCache.js";
import { userMessageText } from "../src/server/ai/tools/AgentToolLoop.js";

// The shared cache must never be reached from these tests (it would call the real API).
const geminiPromptCacheFetches = [];
geminiPromptCache.fetchImpl = async (...args) => { geminiPromptCacheFetches.push(args); return new Response("{}", { status: 500 }); };

const SYSTEM = `You are the Assistant.\n${"Rules that never change between turns. ".repeat(250)}`;
const TOOLS = [{ type: "function", function: { name: "os", description: "Runs AppMageOS commands.", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } }];

function harness({ model = "gemini-3.5-flash-lite", ProviderClass = GeminiProvider, ownCache = true } = {}) {
  let clock = Date.parse("2026-12-07T10:00:00Z");
  const creates = [];
  const calls = [];
  let refuseCached = false;
  const cache = new GeminiPromptCache({
    now: () => clock,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      creates.push({ url, body });
      return new Response(JSON.stringify({ name: `cachedContents/c${creates.length}`, expireTime: new Date(clock + TTL_SECONDS * 1000).toISOString(), usageMetadata: { totalTokenCount: 2700 } }), { status: 200 });
    },
  });
  const provider = Object.create(ProviderClass.prototype);
  provider.log = { error: () => {}, warn: () => {}, info: () => {} };
  provider.apiConfig = { apiKey: "test-key", model };
  provider.modelSettings = {};
  provider.providerSettings = {};
  provider.baseUrl = "https://example.test/v1beta";
  provider.lastRequestTimes = new Map();
  if (ownCache) provider.promptCache = cache;
  else geminiPromptCacheFetches.length = 0;
  provider.waitForRateLimit = async () => {};
  provider.fetchWithRetry = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (refuseCached && body.cachedContent) return new Response(JSON.stringify({ error: { message: "CachedContent not found" } }), { status: 404 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3200, candidatesTokenCount: 5, cachedContentTokenCount: body.cachedContent ? 2700 : 0 } }), { status: 200 });
  };
  return {
    provider, cache, creates, calls,
    advance: (ms) => { clock += ms; },
    refuse: (on) => { refuseCached = on; },
    turn: (text, extra = {}) => provider.chat([
      { role: "system", content: SYSTEM },
      { role: "user", content: userMessageText({ content: text, timestamp: clock, ...extra }) },
    ], { tools: TOOLS }),
  };
}

test("two turns with different per-turn data share one byte-identical prefix; the third reuses its explicit cache", async () => {
  const h = harness();
  await h.turn("open files", { permissionNote: "[Permissions now: ask]", turnContext: "[Best fit] files open" });
  h.advance(65_000);
  await h.turn("what time is it", { turnContext: "[Named here] project Alpha (id p1)" });
  await h.cache.settle();
  const r3 = await h.turn("minimize it");
  assert.equal(h.creates.length, 1, "one cache for the shared prefix");
  const created = h.creates[0].body;
  assert.equal(created.model, "models/gemini-3.5-flash-lite");
  assert.deepEqual(created.systemInstruction, h.calls[0].systemInstruction);
  assert.deepEqual(created.tools, h.calls[0].tools);
  // The prefix of both uncached turns is identical; only the user message differs.
  assert.deepEqual(h.calls[0].systemInstruction, h.calls[1].systemInstruction);
  assert.deepEqual(h.calls[0].tools, h.calls[1].tools);
  assert.notDeepEqual(h.calls[0].contents, h.calls[1].contents);
  assert.ok(!JSON.stringify(created).includes("Named here") && !JSON.stringify(created).includes("Permissions now"), "per-turn data never enters the cached prefix");
  // The cached call names the cache and does not resend what it holds.
  const third = h.calls[2];
  assert.equal(third.cachedContent, "cachedContents/c1");
  assert.equal(third.systemInstruction, undefined);
  assert.equal(third.tools, undefined);
  assert.match(JSON.stringify(third.contents), /minimize it/u);
  assert.equal(r3.usage.cached_tokens, 2700);
});

test("a cache close to expiry is recreated in the background; a refused cache is dropped and the call sent uncached", async () => {
  const h = harness();
  await h.turn("a"); await h.turn("b"); await h.cache.settle();
  await h.turn("c");
  assert.equal(h.calls.at(-1).cachedContent, "cachedContents/c1");
  h.advance(TTL_SECONDS * 1000 - REFRESH_MARGIN_MS + 1000);
  await h.turn("d"); // still usable, but a fresh one is being made
  assert.equal(h.calls.at(-1).cachedContent, "cachedContents/c1");
  await h.cache.settle();
  await h.turn("e");
  assert.equal(h.calls.at(-1).cachedContent, "cachedContents/c2");
  assert.equal(h.creates.length, 2);
  // The server lost it: the same call goes out uncached and the cache is dropped.
  h.refuse(true);
  const reply = await h.turn("f");
  assert.equal(reply.message.content, "ok");
  assert.equal(h.calls.at(-2).cachedContent, "cachedContents/c2");
  assert.equal(h.calls.at(-1).cachedContent, undefined);
  assert.ok(h.calls.at(-1).systemInstruction && h.calls.at(-1).tools);
  h.refuse(false);
  await h.cache.settle();
  await h.turn("g");
  await h.cache.settle();
  assert.equal(h.creates.length, 3, "recreated after the refusal");
});

test("a failed create backs off; Gemini 4, the cloud gateway, one-off and large requests never use an explicit cache", async () => {
  const failing = harness();
  failing.cache.fetchImpl = async (url, init) => { failing.creates.push(JSON.parse(init.body)); return new Response("too small", { status: 400 }); };
  await failing.turn("a"); await failing.turn("b"); await failing.cache.settle();
  await failing.turn("c"); await failing.cache.settle();
  assert.equal(failing.creates.length, 1, "no retry storm");
  assert.ok(failing.calls.every((c) => !c.cachedContent && c.systemInstruction));
  failing.advance(FAILURE_BACKOFF_MS + 1);
  await failing.turn("d"); await failing.cache.settle();
  assert.equal(failing.creates.length, 2);

  for (const h of [harness({ model: "gemini-4-hydrogen" }), harness({ model: "appmage-gemini-4-hydrogen", ProviderClass: AppMageCloudProvider }), harness({ ProviderClass: AppMageCloudProvider, ownCache: false })]) {
    await h.turn("a"); await h.turn("b"); await h.cache.settle(); await geminiPromptCache.settle(); await h.turn("c");
    assert.equal(h.creates.length + geminiPromptCacheFetches.length, 0);
    assert.ok(h.calls.every((c) => !c.cachedContent));
  }
  // The router hook: the cloud provider sets its own promptCache, whose fetchImpl signs the create.
  const routed = harness({ model: "appmage-gemini-3.5-flash-lite", ProviderClass: AppMageCloudProvider });
  routed.provider.apiConfig.apiKey = undefined;
  const signed = [];
  const inner = routed.cache.fetchImpl;
  routed.cache.fetchImpl = async (url, init) => { signed.push({ url, headers: init.headers }); return inner(url, { ...init, headers: { ...init.headers, Authorization: "Bearer t" } }); };
  await routed.turn("a"); await routed.turn("b"); await routed.cache.settle(); await routed.turn("c");
  assert.equal(signed[0].url, "https://example.test/v1beta/cachedContents");
  assert.equal(signed[0].headers["x-goog-api-key"], undefined, "no key header without a key");
  assert.equal(routed.creates[0].body.model, "models/appmage-gemini-3.5-flash-lite");
  assert.equal(routed.calls.at(-1).cachedContent, "cachedContents/c1");
  const once = harness();
  await once.turn("only once"); await once.cache.settle();
  assert.equal(once.creates.length, 0, "a prefix seen once is not cached");

  const big = harness();
  const long = "history ".repeat(6000);
  await big.turn(long); await big.turn(long); await big.cache.settle(); await big.turn(long);
  assert.equal(big.creates.length, 0, "large requests are left to implicit caching");
  assert.ok(explicitCacheModel("gemini-3.8-flash") && explicitCacheModel("gemini-2.5-flash") && !explicitCacheModel("gemini-4-hydrogen"));
});
