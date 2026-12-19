// AppMage Cloud as an AI backend. It is listed only while an AppMage Account with the
// `ai` scope is signed in; its models are the ones the account's plan allows on this portal, basic
// first, then its voice models. Once listed it is the default in auto routing (resolveBackend)
// and for background agents; an explicit choice wins. See
// project/docs/architecture/specs/appmage-cloud-ai.md.
import { AI_CAPABILITIES } from "./AICapabilities.js";
import { APPMAGE_CLOUD_PROVIDER } from "./providers/AppMageCloudProvider.js";
import { allowanceWindows } from "./aiAllowance.js";

export const APPMAGE_CLOUD_BACKEND_ID = "appmage-cloud";

/** The router's model: first whenever the plan lists it, so Auto uses it. */
export const APPMAGE_ROUTER_MODEL = "appmage-haiku";

/** The plan's model ids from a usage list: the router model first, then cheapest first. */
const idsOf = (list) => (list || []).filter((m) => m && typeof m.id === "string")
  .sort((a, b) => (b.id === APPMAGE_ROUTER_MODEL) - (a.id === APPMAGE_ROUTER_MODEL) || (Number(a.weight) || 0) - (Number(b.weight) || 0))
  .map((m) => m.id);

/**
 * The backend descriptor for an AppMage Account's AI usage, or null when there is none. Chat
 * models first (the router's `appmage-` models), then the voice models the portal serves
 * (Deepgram through the router), which add listening and speech to its capabilities.
 *
 * Signed in with `ai` but the portal could not be reached (`reachable: false`): still
 * listed, with health "unreachable" and the last good snapshot's models (or no models yet), so a
 * conversation bound to it is told "can't reach AppMage Cloud", never "not configured", and
 * readiness can say offline / portal-unreachable instead of "sign in".
 */
export function appMageCloudBackend(usage, { signedIn = true, reachable = true } = {}) {
  const models = idsOf(usage?.models);
  const stt = idsOf(usage?.voice?.stt?.models);
  const tts = idsOf(usage?.voice?.tts?.models);
  if (!reachable && signedIn) return unreachableBackend(usage, { models, stt, tts });
  if (!models.length && !stt.length && !tts.length) {
    // Signed in, but the portal offers no model right now (0.3.0 deploy, 2026-12-18: its rate sheets
    // were not loaded yet). Still listed, with nothing it can do, so the readiness tracker's
    // no-chat-model recheck asks again and the Assistant comes back by itself once models are
    // offered, instead of saying "sign in" until the next login.
    return signedIn && usage ? { ...listedBase(), capabilities: [], models: [], health: "no-models" } : null;
  }
  const capabilities = [];
  if (models.length) capabilities.push(AI_CAPABILITIES.CHAT, AI_CAPABILITIES.VISION, AI_CAPABILITIES.TOOL_AGENT, AI_CAPABILITIES.CODING_AGENT);
  if (stt.length) capabilities.push(AI_CAPABILITIES.STT, AI_CAPABILITIES.STT_REALTIME);
  if (tts.length) capabilities.push(AI_CAPABILITIES.TTS, AI_CAPABILITIES.TTS_STREAMING);
  return {
    id: APPMAGE_CLOUD_BACKEND_ID,
    name: "AppMage Cloud",
    type: "cloud_api",
    providerId: APPMAGE_CLOUD_PROVIDER,
    provider: APPMAGE_CLOUD_PROVIDER,
    accountId: null,
    scope: "user",
    capabilities,
    models: [...models, ...stt, ...tts],
    health: "healthy",
    agentAccess: { enabled: true, services: ["ai"] },
    // Which AppMage login AI is billed to (the active one): its email, and whether it is this
    // computer's account or a personal login. Pickers name the group "AppMage Cloud (email)".
    ...(usage.account?.email ? { account: { email: usage.account.email, relation: usage.account.relation || null } } : {}),
    // What Settings and the Assistant show: plan, models with their pool weight, pool usage.
    cloud: {
      plan: usage.plan || null,
      models: usage.models || [],
      pool: usage.pool || null,
      voice: usage.voice || null,
      balance: usage.balance ?? null,
      currency: usage.currency || null,
      // This period's AI usage per person: the person's own, and everyone's for the admin.
      usage: usage.usage || null,
      // The plan's windows (5 hours, week, month): used, max, percent and reset time (aiAllowance.js).
      windows: allowanceWindows(usage),
    },
  };
}

/** The fields every listed AppMage Cloud entry has. */
function listedBase() {
  return {
    id: APPMAGE_CLOUD_BACKEND_ID,
    name: "AppMage Cloud",
    type: "cloud_api",
    providerId: APPMAGE_CLOUD_PROVIDER,
    provider: APPMAGE_CLOUD_PROVIDER,
    accountId: null,
    scope: "user",
    agentAccess: { enabled: true, services: ["ai"] },
  };
}

/** AppMage Cloud while the portal can't be reached: listed, never chosen in auto routing. */
function unreachableBackend(usage, { models, stt, tts }) {
  const known = models.length || stt.length || tts.length;
  const base = known ? appMageCloudBackend(usage) : null;
  return {
    ...(base || {
      id: APPMAGE_CLOUD_BACKEND_ID,
      name: "AppMage Cloud",
      type: "cloud_api",
      providerId: APPMAGE_CLOUD_PROVIDER,
      provider: APPMAGE_CLOUD_PROVIDER,
      accountId: null,
      scope: "user",
      // What AppMage Cloud offers on every plan; the real list comes back with the portal.
      capabilities: [AI_CAPABILITIES.CHAT, AI_CAPABILITIES.VISION, AI_CAPABILITIES.TOOL_AGENT, AI_CAPABILITIES.CODING_AGENT,
        AI_CAPABILITIES.STT, AI_CAPABILITIES.STT_REALTIME, AI_CAPABILITIES.TTS, AI_CAPABILITIES.TTS_STREAMING],
      models: [],
      agentAccess: { enabled: true, services: ["ai"] },
    }),
    health: "unreachable",
  };
}
