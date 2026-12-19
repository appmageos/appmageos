// 2026-12-06 ("model must work"): an AI account out of credit is recognised from the provider's
// real refusal, is not retried as a rate limit, is skipped for the back-off window (then tried
// again), and a turn moves to the next working account -- an explicit Settings choice still
// fails fast. Error bodies below are the exact shapes seen on a test laptop that night.
import { describe, it, expect } from "bun:test";
import { billingFailure, isBillingRefusal, ModelAccountHealth, BILLING_BACKOFF_MS } from "../src/server/helpers/model-account-health.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";
import { OpenAIProvider } from "../src/server/ai/providers/OpenAIProvider.js";
import { failoverNotice } from "../src/server/services/AIAgentService.js";
import { CallPacer, retryAfterMs } from "../src/server/ai/CallPacer.js";
import { rateLimitsFor } from "../src/server/ai/AIInferenceManager.js";

const OPENAI_NO_CREDIT = `OpenAI API error: 429 {
  "error": {
    "code": "credit_balance_exhausted",
    "message": "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing.",
    "type": "insufficient_quota"
  }
}`;
const GEMINI_SPENDING_CAP_BODY = `{
  "error": {
    "code": 429,
    "message": "Your project is temporarily rate-limited to prevent exceeding its monthly spending cap. Please raise your project spending cap to continue.",
    "status": "RESOURCE_EXHAUSTED"
  }
}`;
const GEMINI_TRANSIENT_BODY = `{
  "error": { "code": 429, "message": "Resource has been exhausted. Please try again later.", "status": "RESOURCE_EXHAUSTED" }
}`;

describe("billing refusals", () => {
  it("are recognised from the real OpenAI and Gemini bodies", () => {
    expect(billingFailure(Object.assign(new Error(OPENAI_NO_CREDIT), { status: 429 }))).toMatch(/Out of credit/);
    expect(billingFailure(new Error(`Gemini stream API error: 429 ${GEMINI_SPENDING_CAP_BODY}`))).toBe("Out of credit (monthly spending cap reached)");
    expect(isBillingRefusal(429, GEMINI_SPENDING_CAP_BODY)).toBe(true);
    expect(isBillingRefusal(429, OPENAI_NO_CREDIT)).toBe(true);
  });

  it("leave an ordinary rate limit alone", () => {
    expect(isBillingRefusal(429, GEMINI_TRANSIENT_BODY)).toBe(false);
    expect(billingFailure(new Error("socket connection was closed unexpectedly"))).toBe(null);
  });

  it("back off for about 15 minutes", () => {
    expect(BILLING_BACKOFF_MS).toBe(15 * 60 * 1000);
    expect(new ModelAccountHealth().ttlMs).toBe(BILLING_BACKOFF_MS);
  });
});

describe("providers do not retry a billing refusal", () => {
  it("Gemini fails on the first spending-cap 429 but retries a per-minute one once", async () => {
    const provider = new GeminiProvider({}, {});
    await provider.initialize({ apiKey: "k", model: "gemini-3.5-flash-lite", providerSettings: { rateLimitDefaultWaitMs: 1 } });
    let calls = 0;
    let body = GEMINI_SPENDING_CAP_BODY;
    provider.fetchWithRetry = async () => { calls += 1; return new Response(body, { status: 429 }); };
    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toThrow(/spending cap/);
    expect(calls).toBe(1);
    calls = 0;
    body = GEMINI_TRANSIENT_BODY;
    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("OpenAI fails on the first credit_balance_exhausted 429", async () => {
    const provider = new OpenAIProvider({}, {});
    await provider.initialize({ apiKey: "k", model: "gpt-6.1-terra", providerSettings: { rateLimitBaseDelayMs: 1, rateLimitMaxRetries: 3 } });
    let calls = 0;
    provider._request = async () => { calls += 1; throw Object.assign(new Error(OPENAI_NO_CREDIT), { status: 429 }); };
    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toThrow(/credit/);
    expect(calls).toBe(1);
  });
});

function manager({ health, routing = null, defaultAccount = "acc-openai" } = {}) {
  const accounts = [
    { id: "acc-openai", providerId: "openai", label: "OpenAI", services: { ai: { enabled: true } } },
    { id: "acc-gemini", providerId: "gemini", label: "Gemini", services: { ai: { enabled: true } } },
  ];
  const accountService = {
    _serviceDefaults: { ai: defaultAccount },
    listAccounts: async () => accounts,
    resolveCredentials: async () => ({ apiKey: "k" }),
  };
  const appServer = { getService: (name) => (name === "UserAccountService" ? accountService : null) };
  const settingsStore = { read: async () => (routing ? { routing: { chat: routing } } : {}) };
  const m = new AIBackendManager(appServer, { isRegisteredProvider: () => false }, settingsStore);
  m.registerLocalBackend({ id: "local-ai-engine", name: "On-device", providerId: "local-ai-engine", capabilities: ["chat", "tool-agent"] });
  if (health) m.setHealthSource(async () => health);
  return m;
}

describe("choosing the account for a turn", () => {
  it("moves a conversation bound to an account out of credit to the next online account", async () => {
    const health = new ModelAccountHealth();
    await health.mark("cloud:openai:acc-openai", "Out of credit (quota or credit used up)");
    const resolved = await manager({ health }).resolveBackend({ activity: "chat", threadBackendId: "cloud:openai:acc-openai", threadModel: "gpt-6.1-terra", requireAgentAccess: true });
    expect(resolved.backendId).toBe("cloud:gemini:acc-gemini");
    expect(resolved.model).not.toBe("gpt-6.1-terra");
    expect(resolved.failedOver).toMatchObject({ fromBackendId: "cloud:openai:acc-openai", reason: "Out of credit (quota or credit used up)" });
    expect(failoverNotice({ ...resolved.failedOver, toProviderId: resolved.providerId })).toBe("OpenAI is out of credit, so Gemini answered.");
  });

  it("moves off a default account out of credit (cloud before on-device)", async () => {
    const health = new ModelAccountHealth();
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const resolved = await manager({ health }).resolveBackend({ activity: "chat", requireAgentAccess: true });
    expect(resolved.backendId).toBe("cloud:gemini:acc-gemini");
    expect(resolved.failedOver?.fromBackendId).toBe("cloud:openai:acc-openai");
  });

  it("honours a conversation pinned to a working account", async () => {
    const health = new ModelAccountHealth();
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const resolved = await manager({ health }).resolveBackend({ activity: "chat", threadBackendId: "cloud:gemini:acc-gemini", threadModel: "gemini-3.5-flash-lite" });
    expect(resolved.backendId).toBe("cloud:gemini:acc-gemini");
    expect(resolved.model).toBe("gemini-3.5-flash-lite");
    expect(resolved.failedOver).toBeUndefined();
  });

  it("keeps an account fixed in Settings: fails fast with the reason", async () => {
    const health = new ModelAccountHealth();
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const m = manager({ health, routing: { mode: "fixed", backendId: "cloud:openai:acc-openai", model: "gpt-6.1-terra" } });
    await expect(m.resolveBackend({ activity: "chat" })).rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
  });

  it("tries the account again once the back-off lapses", async () => {
    let now = 0;
    const health = new ModelAccountHealth({ now: () => now });
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const m = manager({ health });
    expect((await m.resolveBackend({ activity: "chat", threadBackendId: "cloud:openai:acc-openai" })).backendId).toBe("cloud:gemini:acc-gemini");
    now = BILLING_BACKOFF_MS + 1;
    const again = await m.resolveBackend({ activity: "chat", threadBackendId: "cloud:openai:acc-openai" });
    expect(again.backendId).toBe("cloud:openai:acc-openai");
    expect(again.failedOver).toBeUndefined();
  });

  it("shows the account as unavailable with the reason (Settings reads this list)", async () => {
    const health = new ModelAccountHealth();
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const listed = await manager({ health }).listBackends({});
    expect(listed.find((b) => b.id === "cloud:openai:acc-openai")).toMatchObject({ health: "unavailable", unavailableReason: "Out of credit" });
  });

  it("when every online account is out of credit, probes the one marked longest ago", async () => {
    let now = 0;
    const health = new ModelAccountHealth({ now: () => now });
    await health.mark("cloud:gemini:acc-gemini", "Out of credit");
    now = 10;
    await health.mark("cloud:openai:acc-openai", "Out of credit");
    const m = manager({ health });
    m.unregisterLocalBackend("local-ai-engine");
    expect((await m.resolveBackend({ activity: "chat" })).backendId).toBe("cloud:gemini:acc-gemini");
  });
});

describe("a turn refused for billing", () => {
  const AIAgentService = require("../src/server/services/AIAgentService.js").default;
  const refused = Object.assign(new Error(OPENAI_NO_CREDIT), { status: 429 });
  const fakeService = (health, m) => ({ backendManager: m, _accountHealth: async () => health, log: { warn() {} } });

  it("is marked and moved to the next working account when nothing was shown yet", async () => {
    const health = new ModelAccountHealth();
    const m = manager({ health });
    const next = await AIAgentService.prototype._billingFailover.call(fakeService(health, m), refused, {
      progressed: false, signal: null, activeConfig: { backendId: "cloud:openai:acc-openai" },
      params: { activity: "chat", threadBackendId: "cloud:openai:acc-openai", requireAgentAccess: true },
    });
    expect(health.get("cloud:openai:acc-openai")?.reason).toMatch(/Out of credit/);
    expect(next.resolved.backendId).toBe("cloud:gemini:acc-gemini");
    expect(failoverNotice(next.failover)).toBe("OpenAI is out of credit, so Gemini answered.");
  });

  it("is not run again once it has shown or done something", async () => {
    const health = new ModelAccountHealth();
    const next = await AIAgentService.prototype._billingFailover.call(fakeService(health, manager({ health })), refused, {
      progressed: true, signal: null, activeConfig: { backendId: "cloud:openai:acc-openai" }, params: { activity: "chat" },
    });
    expect(next).toBe(null);
  });
});

describe("per-minute limits", () => {
  const GEMINI_PER_MINUTE = `{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 15","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"7s"}]}}`;

  it("read the wait the provider asked for", () => {
    expect(retryAfterMs({ body: GEMINI_PER_MINUTE })).toBe(7000);
    expect(retryAfterMs({ body: "Rate limit reached. Please try again in 1.5s." })).toBe(1500);
    expect(retryAfterMs({ headers: new Headers({ "retry-after": "3" }) })).toBe(3000);
    expect(retryAfterMs({ body: "nothing here" })).toBe(null);
    expect(isBillingRefusal(429, GEMINI_PER_MINUTE)).toBe(false);
  });

  it("a per-minute 429 waits what Gemini asked, retries once, and holds queued calls", async () => {
    const pacer = new CallPacer();
    const provider = new GeminiProvider({}, { pacer });
    await provider.initialize({ apiKey: "k", model: "gemini-3.5-flash-lite", providerSettings: {} });
    provider.pacerKey = "gemini:gemini-3.5-flash-lite";
    const waits = [];
    provider.delay = async (ms) => { waits.push(ms); };
    let calls = 0;
    provider.fetchWithRetry = async () => {
      calls += 1;
      return calls === 1 ? new Response(GEMINI_PER_MINUTE, { status: 429 }) : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 });
    };
    const reply = await provider.chat([{ role: "user", content: "hi" }]);
    expect(calls).toBe(2);
    expect(waits).toEqual([7000]);
    expect(reply.message?.content || reply.content).toContain("ok");
    expect(pacer.waitFor("gemini:gemini-3.5-flash-lite")).toBeGreaterThan(0);
  });

  it("a long wait is not retried: the turn fails quickly instead", async () => {
    const provider = new GeminiProvider({}, {});
    await provider.initialize({ apiKey: "k", model: "gemini-3.5-flash-lite", providerSettings: {} });
    let calls = 0;
    provider.fetchWithRetry = async () => { calls += 1; return new Response(GEMINI_PER_MINUTE.replace("7s", "45s"), { status: 429 }); };
    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toThrow(/429/);
    expect(calls).toBe(1);
  });

  it("pace calls under requests and tokens per minute", async () => {
    let now = 0;
    const slept = [];
    const pacer = new CallPacer({ limitsFor: () => ({ rpm: 2, tpm: 100 }), now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } });
    await pacer.acquire("k", { tokens: 10 });
    await pacer.acquire("k", { tokens: 10 });
    expect(pacer.waitFor("k", 10)).toBe(60000); // third request in the minute
    now = 30000;
    expect(pacer.waitFor("k", 10)).toBe(30000);
    now = 61000;
    expect(pacer.waitFor("k", 10)).toBe(0);
    await pacer.acquire("k", { tokens: 90 });
    expect(pacer.waitFor("k", 20)).toBeGreaterThan(0); // 110 tokens > 100
    const fast = new CallPacer({ limitsFor: () => ({ rpm: 1 }), now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; }, maxQueueMs: 5000 });
    await fast.acquire("x");
    const { waitedMs } = await fast.acquire("x"); // 60 s needed > 5 s queue: goes ahead
    expect(waitedMs).toBe(0);
  });

  it("limits come from config, model entry first", () => {
    expect(rateLimitsFor("gemini:gemini-3.5-flash-lite")).toEqual({ rpm: 4000, tpm: 4000000 });
    expect(rateLimitsFor("gemini:gemini-4-hydrogen")).toEqual({ rpm: 1000, tpm: 1000000 });
    expect(rateLimitsFor("openai:gpt-6.1-terra")).toBe(null);
  });
});
