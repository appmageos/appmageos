// The account's plan briefly offered no chat model (portal price list changed, 2026-12-18). The OS
// stayed on "Voice needs your AppMage Account" and kept an old model list until someone intervened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AssistantReadinessTracker } from "../src/server/ai/AssistantReadiness.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const cloud = (chat) => ({ id: "appmage-cloud", providerId: "appmage-cloud", type: "cloud_api", health: "healthy", agentAccess: { enabled: true, services: ["ai"] },
  capabilities: [...(chat ? ["chat", "tool-agent"] : []), "stt", "stt-realtime", "tts", "tts-streaming"],
  models: [...(chat ? ["appmage-haiku"] : []), "appmage-nova-3", "appmage-aura-2"], cloud: { models: chat ? [{ id: "appmage-haiku", weight: 1 }] : [] } });

function tracker(list) {
  const t = new AssistantReadinessTracker({ listBackends: async () => list.now, connectivity: async () => ({ state: "available" }), settings: async () => null, accountPending: async () => false });
  t.start();
  return t;
}

test("a signed-in account without a chat model is asked again, and recovers by itself", async () => {
  const list = { now: [cloud(false)] };
  const t = tracker(list);
  t._recheckMs = 5;
  try {
    assert.equal((await t.refresh()).chat, false);
    list.now = [cloud(true)];
    for (let i = 0; i < 100 && !t.current.chat; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([t.current.reason, t.current.chat, t.current.voice], ["ready", true, true]);
    assert.equal(t._recheck, null, "and stops asking once it works");
  } finally { t.stop(); }
});

test("nobody signed in: nothing is asked again", async () => {
  const t = tracker({ now: [] });
  try { await t.refresh(); assert.equal(t._recheck, null); } finally { t.stop(); }
});

test("the model list follows the plan at once, not an older list", async () => {
  const self = Object.create(AIAgentService.prototype);
  self.backendManager = { listBackends: async () => [cloud(true)], resolveBackend: async () => null };
  self.providerModels = { available: async () => new Set(["appmage-nova-3", "appmage-aura-2"]) };
  self._accountHealth = async () => new Map();
  const { groups } = await self._modelChoices("chat");
  assert.deepEqual(groups.map((g) => [g.id, g.models.map((m) => m.id)]), [["appmage-cloud", ["appmage-haiku"]]]);
});
