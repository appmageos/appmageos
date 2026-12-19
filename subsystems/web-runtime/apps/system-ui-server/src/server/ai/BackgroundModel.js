// The model background agents (agent spawn / sub-agents) run on. They do the long,
// multi-step work (themes, apps, applets, widgets, experiences, videos), so they get a strong
// model of their own instead of the conversation's, which may be a cheap chat or voice model.

export const DEFAULT_BACKGROUND_MODEL = Object.freeze({ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" });

const isHealthy = (backend) => !backend.health || backend.health === "healthy";
const ROUTER = "appmage-cloud";
const ROUTER_MODEL = "appmage-haiku";

/** The background setting nobody changed (the store's default copy compares equal). A model the
 * person picked (Settings' picker, setBackgroundModel: `chosen`, or an account's `backendId`) is
 * never the default, even when it is the same model: the person's own choice wins. */
export function isShippedDefault(setting) {
  return Boolean(setting) && !setting.chosen && !setting.backendId
    && setting.provider === DEFAULT_BACKGROUND_MODEL.provider && setting.model === DEFAULT_BACKGROUND_MODEL.model;
}

/** `appmage-<model>` when the router's plan has it, else its strongest chat model (highest weight). */
function routerModelFor(backend, model, { exactOnly = false } = {}) {
  const plan = (backend.cloud?.models || []).filter((m) => m && typeof m.id === "string");
  if (plan.some((m) => m.id === `appmage-${model}`)) return `appmage-${model}`;
  if (exactOnly) return null;
  return [...plan].sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))[0]?.id || null;
}

/**
 * Which backend, model and thinking level a sub-agent runs on.
 * Order: what the caller gave the agent; AppMage Cloud (the router) while the setting is the
 * shipped default; the background setting, when its provider has a configured account; the
 * parent conversation's model (the earlier behaviour).
 * @param {{ agent?: object, parent?: object|null, setting?: object|null, backends?: object[] }} input
 * @returns {{ backendId: string|null, model: string|null, thinkingLevel: string|null, source: "agent"|"background"|"parent"|"none", refused?: "local-only" }}
 */
export function chooseBackgroundModel({ agent = {}, parent = null, setting = DEFAULT_BACKGROUND_MODEL, backends = [] } = {}) {
  const level = setting?.thinkingLevel || DEFAULT_BACKGROUND_MODEL.thinkingLevel;
  if (agent.backendId) return { backendId: agent.backendId, model: agent.model || null, thinkingLevel: agent.thinkingLevel || level, source: "agent" };
  if (agent.model) return { backendId: parent?.backendId || null, model: agent.model, thinkingLevel: agent.thinkingLevel || level, source: "agent" };
  // AppMage Cloud, the router: the default once the AppMage Account is signed
  // in with `ai`. Only while the background setting is still the shipped default; a model the
  // person picked in Settings wins. The router's version of the default model when the plan has
  // it; when it doesn't (Free has no Gemini 4), a direct account with the default model keeps the
  // work (background work needs a strong model), and only without one the plan's strongest model.
  const router = isShippedDefault(setting) ? backends.find((b) => (b.providerId || b.provider) === ROUTER && (b.capabilities || []).includes("chat") && isHealthy(b) && b.agentAccess?.enabled !== false) : null;
  if (router) {
    // The router model (Haiku) runs background work whenever the plan has it.
    if ((router.cloud?.models || []).some((m) => m?.id === ROUTER_MODEL)) return { backendId: router.id, model: ROUTER_MODEL, thinkingLevel: agent.thinkingLevel || level, source: "background" };
    const same = routerModelFor(router, setting.model, { exactOnly: true });
    if (same) return { backendId: router.id, model: same, thinkingLevel: agent.thinkingLevel || level, source: "background" };
    const direct = backends.some((b) => (b.providerId || b.provider) === setting.provider && (b.capabilities || []).includes("chat") && isHealthy(b) && b.agentAccess?.enabled !== false);
    const strongest = direct ? null : routerModelFor(router, setting.model);
    if (strongest) return { backendId: router.id, model: strongest, thinkingLevel: agent.thinkingLevel || level, source: "background" };
  }
  if (setting?.provider && setting?.model) {
    const accounts = backends.filter((b) => (b.providerId || b.provider) === setting.provider && (b.capabilities || []).includes("chat") && b.agentAccess?.enabled !== false);
    // The account picked with the model first (a picker groups models by account), then the
    // parent's own account when it is the same provider (its credit is known to work).
    const backend = accounts.find((b) => b.id === setting.backendId && isHealthy(b))
      || accounts.find((b) => b.id === parent?.backendId && isHealthy(b)) || accounts.find(isHealthy);
    if (backend) return { backendId: backend.id, model: setting.model, thinkingLevel: agent.thinkingLevel || level, source: "background" };
  }
  // The parent's model, unless that is the on-device engine (or nothing but it could
  // answer): a 1-4B local model can't do multi-step background work, so it is refused with a reason.
  const parentBackend = parent?.backendId ? backends.find((b) => b.id === parent.backendId) : null;
  const anyCloud = backends.some((b) => b.type !== "local" && (b.capabilities || []).includes("chat") && isHealthy(b) && b.agentAccess?.enabled !== false);
  if (parentBackend ? parentBackend.type === "local" : (!parent?.backendId && backends.length > 0 && !anyCloud)) {
    return { backendId: null, model: null, thinkingLevel: agent.thinkingLevel || level, source: "none", refused: "local-only" };
  }
  return { backendId: parent?.backendId || null, model: parent?.model || null, thinkingLevel: agent.thinkingLevel || level, source: "parent" };
}
