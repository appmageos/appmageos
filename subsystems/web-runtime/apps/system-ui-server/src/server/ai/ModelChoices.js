// ModelChoices -- what a model picker lists, grouped by the account a model is used through:
// "AppMage Cloud (you@…)", "Google Gemini (key …)", a
// local engine. Each model carries the thinking levels it supports (ModelProfiles) and a short
// note (fast / strong, and its weight in the AppMage plan's AI pool where known), so the person
// always knows which account's model they use and what it costs.
//
// One builder for every picker: the Assistant's per-conversation picker
// (AIAgentService.getThreadModelOptions) and Settings' routes (AIAgentService.listModelChoices).
// Facts come from the one catalog (models.config.js, LocalModelCatalog.js); nothing is copied.

import MODELS_CONFIG from "./models.config.js";
import { LOCAL_MODEL_CATALOG, isOffered } from "./LocalModelCatalog.js";
import { chatModelsFor, family, modelProfile } from "./ModelProfiles.js";

export const PROVIDER_TITLES = Object.freeze({
  "appmage-cloud": "AppMage Cloud",
  gemini: "Google Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic Claude",
  deepseek: "DeepSeek",
  deepgram: "Deepgram",
  elevenlabs: "ElevenLabs",
  "local-ai-engine": "On this computer",
  "claude-code": "Claude Code",
  "codex-cli": "OpenAI Codex",
});

/** Which catalog entries an activity picks from (the same split Settings used client-side). */
const ACTIVITY_FILTERS = {
  stt: (m) => m.type === "stt",
  "stt-realtime": (m) => m.type === "stt" && Boolean(m.realtime || m.capabilities?.streaming),
  tts: (m) => m.type === "tts",
  "tts-streaming": (m) => m.type === "tts" && Boolean(m.realtime || m.capabilities?.streaming || m.streaming || m.latency),
  embeddings: (m) => m.type === "embeddings",
  image_generation: (m) => m.type === "image_generation",
  video_generation: (m) => m.type === "video_generation",
};
/** The backend capability an activity needs (avatar is chat). */
// Image and video generation are not backend capabilities: any account whose provider has such
// models in the catalog offers them (null = no capability check).
const ACTIVITY_CAPABILITY = { chat: "chat", avatar: "chat", stt: "stt", "stt-realtime": "stt-realtime", tts: "tts", "tts-streaming": "tts-streaming", embeddings: "embeddings", image_generation: null, video_generation: null };
const LOCAL_KIND = { stt: "stt", "stt-realtime": "stt", tts: "tts", "tts-streaming": "tts", embeddings: "embed" };

export const MODEL_CHOICE_ACTIVITIES = Object.freeze(Object.keys(ACTIVITY_CAPABILITY));

const idOf = (model) => (typeof model === "string" ? model : model?.id);
const catalogEntry = (id) => MODELS_CONFIG.models.find((entry) => entry.id === id) || null;
const localEntry = (id) => LOCAL_MODEL_CATALOG.find((entry) => entry.id === id) || null;
const isLocal = (backend) => backend.type !== "cloud_api" && backend.type !== "cli_session";

/** "Gemini 3.5 Flash Lite (Fast, low-cost)" -> { name: "Gemini 3.5 Flash Lite", note: "Fast, low-cost" }. */
function splitName(name) {
  const match = /^(.*?)\s*\(([^()]+)\)\s*$/u.exec(String(name || ""));
  return match ? { name: match[1].trim(), note: match[2].trim() } : { name: String(name || "").trim(), note: "" };
}

/**
 * The account a backend stands for: the provider's title, the account's own name (an AppMage
 * login's email, an Online Accounts label) and, for AppMage, whether it is this computer's
 * account or a personal login. `label` is what a group heading reads.
 */
export function accountOf(backend = {}) {
  const providerId = backend.providerId || backend.provider || null;
  const provider = PROVIDER_TITLES[providerId] || MODELS_CONFIG.providers?.[providerId]?.name || backend.name || backend.id || "";
  let account = null;
  let relation = null;
  if (backend.account) {
    account = backend.account.email || backend.account.name || null;
    relation = backend.account.relation || null;
  } else if (!isLocal(backend)) {
    const name = String(backend.label || backend.name || "").trim();
    const generic = [provider, MODELS_CONFIG.providers?.[providerId]?.name, providerId].filter(Boolean).map((n) => n.toLowerCase());
    if (name && !generic.includes(name.toLowerCase())) account = name;
  }
  return { provider, account, relation, local: isLocal(backend), label: account ? `${provider} (${account})` : provider };
}

/**
 * A short note for one model: its catalog description ("Fast, low-cost"), whether it is the fast
 * or the strong one, and its weight in the AppMage plan's pool (units per ~1k tokens) when known.
 */
export function modelNote(backend = {}, id) {
  const entry = catalogEntry(id);
  const upstream = entry?.upstreamModel ? catalogEntry(entry.upstreamModel) : null;
  const named = splitName((upstream || entry)?.name);
  const local = localEntry(id);
  const plan = (backend.cloud?.models || []).filter((m) => m && typeof m.id === "string");
  const weight = Number(plan.find((m) => m.id === id)?.weight);
  let tier = null;
  const weights = [...new Set(plan.map((m) => Number(m.weight)).filter(Number.isFinite))];
  if (Number.isFinite(weight) && weights.length > 1) {
    if (weight === Math.min(...weights)) tier = "fast";
    else if (weight === Math.max(...weights)) tier = "strong";
  }
  const text = named.note || "";
  if (!tier && text) {
    if (/fast|lite|mini|nano|low-cost|throughput|companion|ultra-fast|efficien/iu.test(text)) tier = "fast";
    else if (/pro\b|deep|frontier|flagship|maximum|strong|intelligence|reasoning/iu.test(text)) tier = "strong";
  }
  if (!tier && local) tier = local.qualityTier === "premium" ? "strong" : "fast";
  return {
    name: named.name || null,
    note: text || (local ? "On this computer" : ""),
    tier,
    ...(Number.isFinite(weight) ? { weight } : {}),
  };
}

/** The model ids one backend offers for an activity. */
function modelIdsFor(backend, activity, live) {
  const reported = (backend.models || []).map(idOf).filter(Boolean);
  const providerId = backend.providerId || backend.provider;
  // AppMage Cloud lists only what the account's plan allows here (its usage list), never the
  // whole router catalog.
  const plan = providerId === "appmage-cloud" ? new Set(reported) : null;
  let ids;
  if (activity === "chat" || activity === "avatar") {
    ids = chatModelsFor(providerId, backend.models || []);
  } else {
    const filter = ACTIVITY_FILTERS[activity];
    const fam = family(providerId);
    const fromCatalog = filter ? MODELS_CONFIG.models.filter((m) => filter(m) && family(m.provider) === fam).map((m) => m.id) : [];
    const kind = LOCAL_KIND[activity];
    const fromLocal = reported.filter((id) => {
      const entry = catalogEntry(id);
      if (entry) return Boolean(filter?.(entry));
      return kind ? localEntry(id)?.kind === kind : false;
    });
    ids = [...new Set([...fromLocal, ...fromCatalog])];
  }
  // A retired on-device model is a choice only where it is on disk.
  ids = ids.filter((id) => {
    const entry = isLocal(backend) ? localEntry(id) : null;
    return isOffered(entry, Boolean(backend.downloaded?.[entry?.kind]?.includes(id)));
  });
  if (plan) ids = ids.filter((id) => plan.has(id));
  if (live) ids = ids.filter((id) => live.has(id));
  return ids;
}

/**
 * Picker groups for one activity: one per account that can do it, models with their note and
 * thinking levels. `health` (ModelAccountHealth) marks accounts out of credit: they stay listed
 * with the reason. `live` maps backend id -> Set of the ids the provider lists for that key (or
 * null when unknown). `keep` ({ backendId, model }) stays listed even when the live list lacks it,
 * so the current choice always shows.
 */
export function modelChoiceGroups({ activity = "chat", backends = [], health = null, live = new Map(), keep = null } = {}) {
  const capability = activity in ACTIVITY_CAPABILITY ? ACTIVITY_CAPABILITY[activity] : activity;
  const groups = [];
  for (const backend of backends) {
    if (capability && Array.isArray(backend.capabilities) && !backend.capabilities.includes(capability)) continue;
    const kept = keep?.backendId === backend.id;
    if (!kept && (backend.health === "paused" || backend.health === "offline" || backend.health === "failed")) continue;
    const liveSet = live?.get?.(backend.id) || null;
    let ids = modelIdsFor(backend, activity, liveSet);
    if (kept && keep.model && !ids.includes(keep.model)) ids = [...ids, keep.model];
    if (!ids.length) continue;
    const who = accountOf(backend);
    const unavailable = health?.get?.(backend.id) || (backend.health === "unavailable" && backend.unavailableReason ? { reason: backend.unavailableReason } : null);
    groups.push({
      id: backend.id,
      providerId: backend.providerId || backend.provider || null,
      label: who.label,
      provider: who.provider,
      account: who.account,
      relation: who.relation,
      local: who.local,
      ...(unavailable ? { unavailable } : {}),
      models: ids.map((id) => {
        const reported = (backend.models || []).find((m) => idOf(m) === id && typeof m === "object");
        const profile = modelProfile(backend.providerId || backend.provider, id, { localContextMax: reported?.contextMax ?? null });
        const thinking = capability === "chat";
        return { id, ...modelNote(backend, id), contextWindow: profile.contextWindow, thinkingLevels: thinking ? profile.levels : ["default"] };
      }),
    });
  }
  // AppMage Cloud first (the default once signed in), then the person's accounts, local last.
  const rank = (g) => (g.providerId === "appmage-cloud" ? 0 : g.local ? 2 : 1);
  return groups.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map(({ g }) => g);
}
