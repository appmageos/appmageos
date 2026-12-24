// AppMage Cloud: Gemini-shaped calls to the portal's AI gateway, signed with the
// AppMage account session; refusals classified for the person and for failover.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { AppMageCloudProvider, gatewayRefusal } from "../src/server/ai/providers/AppMageCloudProvider.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { billingFailure, SERVICE_BUSY, ALLOWANCE_USED } from "../src/server/helpers/model-account-health.js";
import AIAgentService, { failoverNotice } from "../src/server/services/AIAgentService.js";
import { modelProfile } from "../src/server/ai/ModelProfiles.js";

const TOKEN = "tok-SECRET-123";
const FRESH = "tok-FRESH-456";
const realFetch = globalThis.fetch;
let calls;
let replies;

function account({ token = TOKEN } = {}) {
  const a = { refreshed: 0 };
  a.portalUrl = async () => "http://portal.test:4035/";
  a.accessToken = async () => token;
  a.refreshAccessToken = async () => { a.refreshed += 1; return FRESH; };
  a.aiUsage = async () => ({ plan: "Free", models: [{ id: "gemini-3.5-flash-lite", weight: 1 }, { id: "appmage-basic", weight: 0.5 }], pool: { used: 8, free: 2000 } });
  return a;
}

async function provider(acc = account(), model = "appmage-basic") {
  const p = new AppMageCloudProvider({}, { pacer: { pause() {} } });
  p.delay = async () => {};
  await p.initialize({ model, providerSettings: { account: acc } });
  return p;
}

const sse = (...chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { status: 200 });
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

async function drain(gen) { const out = []; for await (const e of gen) out.push(e); return out; }
/** streamChat reports a failure as its last event; as an Error like the backend manager sees it. */
async function streamError(gen) {
  const last = (await drain(gen)).at(-1);
  if (last?.type !== "error") throw new Error(`expected an error event, got ${last?.type}`);
  return Object.assign(new Error(last.error), { status: last.status, code: last.code, resetsAt: last.resetsAt, window: last.window });
}

beforeEach(() => {
  calls = [];
  replies = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return replies.shift()(); };
});
afterEach(() => { globalThis.fetch = realFetch; });

describe("AppMage Cloud provider", () => {
  it("sends the Gemini-shaped request with tools to the gateway, signed with the session, no key in the URL", async () => {
    replies.push(() => sse({ candidates: [{ content: { parts: [{ text: "Opening" }] } }] }, { candidates: [{ content: { parts: [{ functionCall: { name: "open_app", args: { app: "Files" } }, thoughtSignature: "sig" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } }, { appmagePool: { poolUnits: 1, used: 9 } }));
    const p = await provider();
    const events = await drain(p.streamChat([{ role: "system", content: "be brief" }, { role: "user", content: "open files" }], { tools: [{ name: "open_app", description: "Open an app", parameters: { type: "object", properties: { app: { type: "string" } } } }], thinking_level: "low" }));
    expect(calls[0].url).toBe("http://portal.test:4035/public/ai/v1/gemini/models/appmage-basic:streamGenerateContent?alt=sse");
    expect(calls[0].url).not.toContain("key=");
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(calls[0].init.body);
    expect(body.tools[0].functionDeclarations[0].name).toBe("open_app");
    expect(body.systemInstruction.parts[0].text).toBe("be brief");
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(events.map((e) => e.type)).toEqual(["text_delta", "tool_call_start", "tool_call_delta", "done"]);
    expect(events[1]).toMatchObject({ toolName: "open_app", thoughtSignature: "sig" });
    expect(JSON.parse(events[2].argumentChunk)).toEqual({ app: "Files" });
    expect(events[3].usage.total_tokens).toBe(15); // the trailing appmagePool event is ignored
  });

  it("a 401 refreshes the access token once and retries", async () => {
    replies.push(() => json(401, { ok: false, code: "AUTH_REQUIRED" }), () => sse({ candidates: [{ content: { parts: [{ text: "hi" }] } }] }));
    const acc = account();
    const events = await drain((await provider(acc)).streamChat([{ role: "user", content: "hi" }]));
    expect(acc.refreshed).toBe(1);
    expect(calls[1].init.headers.Authorization).toBe(`Bearer ${FRESH}`);
    expect(events[0]).toEqual({ type: "text_delta", content: "hi" });
  });

  it("a second 401 says to add the account again", async () => {
    replies.push(() => json(401, {}), () => json(401, {}));
    expect(await streamError((await provider()).streamChat([{ role: "user", content: "hi" }]))).toMatchObject({ status: 401, message: expect.stringMatching(/Online Accounts/) });
  });

  it("402 is a readable billing refusal, so failover moves on", async () => {
    replies.push(() => json(402, { ok: false, code: "POOL_EMPTY", message: "Your Free plan's AI allowance is used up for this month. Upgrade or add credit.", upgrade: true }));
    const err = await streamError((await provider()).streamChat([{ role: "user", content: "hi" }]));
    expect(err.status).toBe(402);
    expect(err.message).toMatch(/Free plan's AI allowance is used up.*Upgrade or add credit/);
    // The allowance is "used up", never "payment required" (aiAllowance.js says when it's back).
    expect(billingFailure(err)).toBe(ALLOWANCE_USED);
    expect(err.message).not.toMatch(/payment required/i);
    expect(billingFailure({ message: err.message })).toBeTruthy(); // still billing if only the text survives
  });

  it("429 USAGE_LIMIT (a 5-hour or weekly window used up) fails over with its reset time, never retried as a per-minute limit", async () => {
    replies.push(() => json(429, { ok: false, code: "USAGE_LIMIT", message: "You've reached your 5-hour limit. It resets at 2026-12-16T14:00:00.000Z.", upgrade: true }, { "retry-after": "3600" }));
    const before = Date.now();
    const err = await streamError((await provider()).streamChat([{ role: "user", content: "hi" }]));
    expect(calls.length).toBe(1);
    expect(err).toMatchObject({ status: 429, code: "USAGE_LIMIT" });
    expect(Date.parse(err.resetsAt) - before).toBeGreaterThanOrEqual(3600_000 - 1000);
    expect(billingFailure(err)).toBe(ALLOWANCE_USED);
    expect(err.message).not.toMatch(/payment required|resets at 20/i);
  });

  it("403 model-not-in-plan is the plan message and not billing", async () => {
    replies.push(() => json(403, { ok: false, code: "MODEL_NOT_IN_PLAN", message: "gemini-4-hydrogen isn't in your Free plan. Upgrade your plan to use it.", upgrade: true, models: ["appmage-basic"] }));
    const err = await (await provider(account(), "gemini-4-hydrogen")).chat([{ role: "user", content: "hi" }]).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: "MODEL_NOT_IN_PLAN", models: ["appmage-basic"] });
    expect(err.message).toBe("AppMage Cloud: gemini-4-hydrogen isn't in your Free plan. Upgrade your plan to use it.");
    expect(billingFailure(err)).toBeNull();
  });

  it("a gateway 429 is paced and retried once, not treated as billing", async () => {
    replies.push(() => json(429, { ok: false, code: "RATE_LIMITED", message: "Too many requests. Try again in a minute." }, { "retry-after": "1" }), () => json(200, { candidates: [{ content: { parts: [{ text: "ok" }] } }] }));
    const p = await provider();
    const paused = [];
    p.manager = { pacer: { pause: (key, ms) => paused.push(ms) } };
    const reply = await p.chat([{ role: "user", content: "hi" }]);
    expect(calls.length).toBe(2);
    expect(paused).toEqual([1000]);
    expect(JSON.stringify(reply)).toContain("ok");
  });

  it("the upstream spend-cap throttle stays a temporary 429, not out of credit", async () => {
    const body = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Your project … is temporarily rate-limited to prevent exceeding its monthly spending cap. Please raise your project spend cap or wait before retrying." } };
    replies.push(() => json(429, body));
    const err = await streamError((await provider()).streamChat([{ role: "user", content: "hi" }]));
    expect(err.message).toMatch(/^AppMage Cloud stream API error: 429/);
    expect(billingFailure(err)).toBeNull();
  });

  it("never puts the access token in its logs or errors", async () => {
    const lines = [];
    replies.push(() => json(402, { message: "used up" }));
    const p = await provider();
    for (const level of ["info", "warn", "error", "debug"]) p.log[level] = (...a) => lines.push(a.join(" "));
    const err = await streamError(p.streamChat([{ role: "user", content: "hi" }]));
    expect(lines.join("\n") + err.message).not.toContain("SECRET");
  });

  it("the gateway's own provider outage (503 PROVIDER_UNAVAILABLE) is 'busy', fails over, and never says credit", async () => {
    replies.push(() => json(503, { ok: false, code: "PROVIDER_UNAVAILABLE", message: "AppMage Cloud is busy right now. Please try again later.", error: { code: 503, status: "UNAVAILABLE", message: "AppMage Cloud is busy right now. Please try again later." } }, { "retry-after": "900" }));
    const err = await streamError((await provider()).streamChat([{ role: "user", content: "hi" }]));
    expect(err).toMatchObject({ status: 503, code: "PROVIDER_UNAVAILABLE", message: "AppMage Cloud is busy right now. Please try again later." });
    expect(billingFailure(err)).toBe(SERVICE_BUSY); // marks the account, so the turn moves on
    expect(failoverNotice({ fromProviderId: "appmage-cloud", fromName: "AppMage Cloud", toProviderId: "gemini", reason: SERVICE_BUSY })).toBe("AppMage Cloud is busy right now, so Gemini answered.");
    const appended = [];
    const service = Object.create(AIAgentService.prototype);
    service._broadcastTurnOutcome = () => {};
    const { message } = await service._handleTurnFailure("t", { append: async (_t, m) => appended.push(...m), incrementUnread: async () => {} }, err);
    expect(message.content).toBe("I can't answer right now: AppMage Cloud is busy, and no other AI account is working. Please try again later, or connect another account in Settings › Online Accounts.");
    expect(message.content).not.toMatch(/credit/i);
  });

  it("the model list is the plan's models", async () => {
    expect(await (await provider()).listModels()).toEqual(["gemini-3.5-flash-lite", "appmage-basic"]);
    expect(gatewayRefusal(500)).toBeNull();
    expect(modelProfile("appmage-cloud", "appmage-basic").levels).toEqual(["default", "low", "medium", "high"]);
  });
});

describe("AppMage Cloud backend", () => {
  it("is listed only with an account's AI models, cheapest first, with plan and pool", async () => {
    expect(appMageCloudBackend(null)).toBeNull();
    expect(appMageCloudBackend({ models: [] }, { signedIn: false })).toBeNull();
    // Signed in while the portal offers no model: listed, with nothing it can do yet.
    expect(appMageCloudBackend({ models: [] })).toMatchObject({ models: [], capabilities: [], health: "no-models" });
    const b = appMageCloudBackend(await account().aiUsage());
    expect(b).toMatchObject({ id: "appmage-cloud", providerId: "appmage-cloud", models: ["appmage-basic", "gemini-3.5-flash-lite"], health: "healthy" });
    expect(b.capabilities).toContain("chat");
    expect(b.cloud).toMatchObject({ plan: "Free", pool: { used: 8, free: 2000 } });
  });

  it("a backend source joins listBackends and a failing one is skipped", async () => {
    const m = new AIBackendManager({ getService: async () => null }, { isRegisteredProvider: () => true }, null);
    m.registerBackendSource(async () => appMageCloudBackend(await account().aiUsage()));
    m.registerBackendSource(async () => { throw new Error("portal down"); });
    const ids = (await m.listBackends({})).map((b) => b.id);
    expect(ids).toContain("appmage-cloud");
  });
});
