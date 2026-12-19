// ModelProfiles -- per chat model: its context window and the thinking (reasoning) levels it
// accepts (context management reads contextWindow).
//
// Facts about models come from the one model catalog, models.config.js (cloud models) and
// LocalModelCatalog.js (local models): context window, type, tool use, reasoning. This file
// only adds how each provider takes a thinking level, since that is a property of the
// provider's API, not of the model entry.
//
// The Assistant offers one neutral scale -- default | low | medium | high | max -- mapped to
// each provider's own request field (checked against each provider's docs 2026-12-03):
//   OpenAI      reasoning.effort (Responses) / reasoning_effort (Chat Completions): low|medium|high|xhigh
//   Anthropic   output_config.effort: low|medium|high|xhigh|max (adaptive thinking; Claude 4.6+)
//   Gemini 3+   generationConfig.thinkingConfig.thinkingLevel: low|medium|high
// "default" sends nothing, so the provider's own default applies. Other providers (DeepSeek,
// local engines) and models the rules do not match offer no levels, and the picker hides.

import MODELS_CONFIG from "./models.config.js";
import { LOCAL_MODEL_CATALOG } from "./LocalModelCatalog.js";

export const THINKING_LEVELS = Object.freeze(["default", "low", "medium", "high", "max"]);

const EFFORT_BY_FAMILY = {
  openai: { models: /^(gpt-[5-9]|o[1-9])/u, native: { low: "low", medium: "medium", high: "high", max: "xhigh" } },
  anthropic: { models: /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|(?:opus|sonnet)-4-[6-9])/u, native: { low: "low", medium: "medium", high: "high", max: "max" } },
  gemini: { models: /^gemini-(?:[3-9]|\d{2})/u, native: { low: "low", medium: "medium", high: "high" } },
  // AppMage Cloud speaks Gemini's API: its basic model and the Gemini models it serves.
  "appmage-cloud": { models: /^(?:appmage-|gemini-(?:[3-9]|\d{2}))/u, native: { low: "low", medium: "medium", high: "high" } },
};

/** The API family a backend's provider id belongs to (accounts like "codex" speak OpenAI's API). */
export function family(providerId) {
  const provider = String(providerId || "").toLowerCase();
  if (/openai|codex|terra/u.test(provider)) return "openai";
  if (/anthropic|claude/u.test(provider)) return "anthropic";
  if (/gemini|google|antigravity/u.test(provider)) return "gemini";
  return provider || null;
}

/** Ids in the catalog use dots in places the APIs use hyphens (claude-haiku-4.5 / -4-5). */
function normalize(model) {
  return String(model || "").toLowerCase().replace(/^models\//u, "").replace(/(\d)\.(\d)/gu, "$1-$2");
}

function catalogEntry(model) {
  const id = normalize(model);
  return MODELS_CONFIG.models.find((entry) => normalize(entry.id) === id) || null;
}

function localEntry(model) {
  return LOCAL_MODEL_CATALOG.find((entry) => entry.id === model) || null;
}

/** { contextWindow: number|null, levels: string[] (always starts with "default"), native } */
export function modelProfile(providerId, model, { localContextMax = null } = {}) {
  const entry = catalogEntry(model);
  const local = localEntry(model);
  const rule = EFFORT_BY_FAMILY[family(providerId)];
  const reasons = entry ? entry.capabilities?.reasoning !== false : true;
  const supported = Boolean(rule && reasons && rule.models.test(normalize(model)));
  return {
    // A local engine's own reported context (what it actually runs with) beats the catalog maximum.
    contextWindow: entry?.contextWindow ?? localContextMax ?? local?.contextMax ?? null,
    levels: ["default", ...(supported ? Object.keys(rule.native) : [])],
    native: supported ? rule.native : {},
  };
}

/** The provider's own value for `level`, or null to send nothing (default/unsupported). */
export function nativeThinkingLevel(providerId, model, level) {
  if (!level || level === "default") return null;
  return modelProfile(providerId, model).native[level] || null;
}

/** The models a thread can switch to on one backend: chat models that can use tools (the
 * Assistant's turns need tools), from the catalog for cloud providers and from the backend's
 * own list for local engines. `backendModels` are the ids or { id } the backend reports. */
export function chatModelsFor(providerId, backendModels = []) {
  const fam = family(providerId);
  const reported = backendModels.map((model) => (typeof model === "string" ? model : model?.id)).filter(Boolean);
  const isChat = (id) => {
    const entry = catalogEntry(id);
    if (entry) return entry.type === "chat" && entry.capabilities?.toolUse !== false;
    const local = localEntry(id);
    return local ? local.capabilities?.includes("chat") : false;
  };
  const fromCatalog = MODELS_CONFIG.models
    .filter((entry) => family(entry.provider) === fam && entry.type === "chat" && entry.capabilities?.toolUse !== false)
    .map((entry) => entry.id);
  const ids = [...reported.filter(isChat), ...fromCatalog];
  return [...new Set(ids)];
}
