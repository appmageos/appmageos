// An account out of credit is shown as unavailable with the reason, and background
// work does not pick it; a later working turn clears it.
import test from "node:test";
import assert from "node:assert/strict";
import { ModelAccountHealth, billingFailure, isBillingRefusal } from "../src/server/helpers/model-account-health.js";
import { chooseBackgroundModel } from "../src/server/ai/BackgroundModel.js";

test("billing refusals are recognised, other failures are not", () => {
  assert.match(billingFailure(new Error("429 {\"type\":\"credit_balance\"} Your credit balance is too low")), /Out of credit/);
  assert.match(billingFailure(Object.assign(new Error("insufficient_quota"), { status: 429 })), /quota or credit/);
  assert.match(billingFailure({ status: 402, message: "Payment Required" }), /payment required/);
  assert.equal(billingFailure(new Error("429 rate limit, try again in 2s")), null);
  assert.equal(billingFailure(new Error("network unreachable")), null);
});

test("a marked account is unavailable until a turn works or the mark lapses", async () => {
  let now = 0;
  const health = new ModelAccountHealth({ ttlMs: 1000, now: () => now });
  await health.mark("openai-1", "Out of credit");
  assert.deepEqual(health.annotate([{ id: "openai-1" }, { id: "gemini-1" }]).map((b) => b.health || "ok"), ["unavailable", "ok"]);
  await health.clear("openai-1");
  assert.equal(health.get("openai-1"), null);
  await health.mark("openai-1", "Out of credit");
  now = 2000;
  assert.equal(health.get("openai-1"), null, "lapsed");
});

test("background work skips an account that is out of credit", async () => {
  const health = new ModelAccountHealth();
  const backends = [
    { id: "g-broke", providerId: "gemini", capabilities: ["chat"] },
    { id: "g-ok", providerId: "gemini", capabilities: ["chat"] },
  ];
  await health.mark("g-broke", "Out of credit");
  const chosen = chooseBackgroundModel({ setting: { provider: "gemini", model: "gemini-4-hydrogen" }, backends: health.annotate(backends) });
  assert.equal(chosen.backendId, "g-ok");
});

test("marks survive a restart (kept in the user's config)", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-acct-"));
  const file = path.join(dir, "ai-account-health.json");
  await new ModelAccountHealth({ file }).mark("openai-1", "Out of credit");
  const later = new ModelAccountHealth({ file });
  await later.load();
  assert.equal(later.get("openai-1")?.reason, "Out of credit");
  await later.clear("openai-1");
  const after = new ModelAccountHealth({ file });
  await after.load();
  assert.equal(after.get("openai-1"), null);
  await rm(dir, { recursive: true, force: true });
});

test("the agent service marks the account on a billing failure and lists it as unavailable", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/services/AIAgentService.js", import.meta.url), "utf8");
  assert.match(source, /billingFailure\(err\)[\s\S]{0,160}_accountHealth\(\)\)\?\.mark\(activeConfig\?\.backendId/u);
  assert.match(source, /_accountHealth\(\)\)\?\.clear\(activeConfig\?\.backendId\)/u);
  // The pickers' groups (ModelChoices) keep an account out of credit listed with the reason.
  assert.match(source, /modelChoiceGroups\(\{ activity, backends, health/u);
  const choices = await readFile(new URL("../src/server/ai/ModelChoices.js", import.meta.url), "utf8");
  assert.match(choices, /health\?\.get\?\.\(backend\.id\)/u);
  assert.match(source, /health\.annotate\(backends/u);
});

test("a temporary spend-cap throttle is a rate limit, not an empty account", () => {
  const body = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED",
    message: "Your project is temporarily rate-limited to prevent exceeding its monthly spending cap. Please raise your project spend cap or wait before retrying." } });
  assert.equal(billingFailure({ status: 429, message: `Gemini stream API error: 429 ${body}` }), null);
  assert.equal(isBillingRefusal(429, body), false);
});

// Follow-up: a gateway hiccup (one 5xx/52x) skips the account for a minute, not the
// 15-minute billing back-off; credit refusals and AppMage Cloud's own 503 PROVIDER_UNAVAILABLE
// ("busy") keep the back-off.
test("a 5xx hiccup is skipped for a minute; credit and the gateway's own busy keep 15 minutes", async () => {
  const { accountCooldownMs, OUTAGE_COOLDOWN_MS, BILLING_BACKOFF_MS } = await import("../src/server/helpers/model-account-health.js");
  const { providerHttpError } = await import("../src/server/ai/providerFailure.js");
  const { gatewayRefusal } = await import("../src/server/ai/providers/AppMageCloudProvider.js").catch(() => ({}));
  assert.equal(OUTAGE_COOLDOWN_MS, 60 * 1000);
  assert.equal(accountCooldownMs(providerHttpError("Gemini", 502, "<html>Bad gateway</html>")), OUTAGE_COOLDOWN_MS);
  assert.equal(accountCooldownMs(providerHttpError("AppMage Cloud", 522, "")), OUTAGE_COOLDOWN_MS);
  assert.equal(accountCooldownMs({ status: 500, message: "OpenAI API error: 500" }), OUTAGE_COOLDOWN_MS);
  assert.equal(accountCooldownMs({ status: 503, code: "PROVIDER_UNAVAILABLE", message: "AppMage Cloud is busy right now." }), BILLING_BACKOFF_MS);
  if (gatewayRefusal) assert.equal(accountCooldownMs(gatewayRefusal(503, { code: "PROVIDER_UNAVAILABLE" })), BILLING_BACKOFF_MS);
  assert.equal(accountCooldownMs({ status: 402 }), BILLING_BACKOFF_MS);

  let now = 0;
  const health = new ModelAccountHealth({ now: () => now });
  await health.mark("appmage-cloud", "Busy right now", { ttlMs: accountCooldownMs(providerHttpError("AppMage Cloud", 502, "")) });
  await health.mark("openai-1", "Out of credit");
  now = 30_000;
  assert.equal(health.get("appmage-cloud")?.until, 60_000);
  now = 61_000;
  assert.equal(health.get("appmage-cloud"), null, "the hiccup lapsed after a minute");
  assert.equal(health.get("openai-1")?.reason, "Out of credit", "credit still backs off 15 minutes");
});

test("the agent service marks with the failure's own cool-down", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/services/AIAgentService.js", import.meta.url), "utf8");
  assert.equal((source.match(/\.mark\([^)]*\{ ttlMs: accountCooldownMs\(err\) \}\)/gu) || []).length, 2);
});
