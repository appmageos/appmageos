// agentControls -- the rules behind the conversation's one control box: the
// permission profile, the model (with search), its thinking level and the run mode, in one box.
//
// SOURCE OF TRUTH. MageLink Chat (its own src/client/components/agentControls.js)
// carries a byte-identical copy, checked by MageLink's test/agent-controls-parity.test.js, and
// both read the same server data: AiAgentRpc.getThreadModelOptions, getThreadPermissionState and
// listPermissionProfiles. Change this file here first, then copy it there. See
// project/docs/architecture/design/subsystems/ai-abstraction/assistant-chat-parity.md.
//
// Pure: no DOM, no imports, no network. Labels are English keys; callers pass their own t().

export const THINKING_LEVELS = Object.freeze(["default", "low", "medium", "high", "max"]);
export const THINKING_LABELS = Object.freeze({ default: "Auto", low: "Low", medium: "Medium", high: "High", max: "Max" });

export const RUN_MODES = Object.freeze([
  { id: "assisted", icon: "bi-person-check", label: "Ask first", hint: "Asks you before anything your profile doesn't allow" },
  { id: "auto", icon: "bi-lightning-charge", label: "Auto", hint: "A reviewer model decides what your profile leaves open; risky actions still ask" },
  { id: "locked", icon: "bi-lock", label: "Locked", hint: "Does only what your profile allows; refuses the rest without asking" },
]);

const PROVIDER_ICONS = {
  "appmage-cloud": "bi-cloud-check",
  gemini: "bi-google",
  openai: "bi-openai",
  "codex-cli": "bi-openai",
  anthropic: "bi-anthropic",
  "claude-code": "bi-claude",
  deepseek: "bi-binoculars",
  "local-ai-engine": "bi-cpu",
};
const TIER_LABELS = { fast: "Fast", strong: "Strong" };
const UPPER_WORDS = new Set(["gpt", "ai", "tts", "llm", "stt"]);
/** A model search box shows from this many models on. */
export const SEARCH_FROM = 6;

const plainT = (key, vars) => (vars ? String(key).replace(/\{\{?(\w+)\}?\}/gu, (m, name) => (vars[name] ?? m)) : String(key));

export function providerIcon(providerId) {
  return PROVIDER_ICONS[providerId] || "bi-stars";
}

/** "gemini-3.5-flash-lite" -> "Gemini 3.5 Flash Lite", "gpt-5.5" -> "GPT-5.5", "qwen3-8b" -> "Qwen3 8B". */
export function modelName(id) {
  const parts = String(id || "").split("-").filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (/^\d+(\.\d+)?b$/iu.test(part)) { out.push(part.toUpperCase()); continue; }
    if (UPPER_WORDS.has(part.toLowerCase())) {
      const next = parts[i + 1];
      if (part.toLowerCase() === "gpt" && next && /^\d/u.test(next)) { out.push(`GPT-${next}`); i++; continue; }
      out.push(part.toUpperCase());
      continue;
    }
    out.push(part.charAt(0).toUpperCase() + part.slice(1));
  }
  return out.join(" ");
}

function groupsOf(options) {
  return (Array.isArray(options?.backends) ? options.backends : []).filter((g) => g && Array.isArray(g.models) && g.models.length);
}

/** One model of the thread's choices, by account and id (any account when the id is unique). */
export function findModel(options, backendId, modelId) {
  const groups = groupsOf(options);
  const group = groups.find((g) => g.id === backendId) || (modelId ? groups.find((g) => g.models.some((m) => m.id === modelId)) : null) || null;
  return { group, model: group?.models.find((m) => m.id === modelId) || null };
}

/** The model the thread runs on now: its own pin, else what "Default" resolves to. */
export function runningModel(options) {
  if (options?.backendId) return { ...findModel(options, options.backendId, options.model), pinned: true, id: options.model || null };
  const auto = options?.auto;
  return { ...findModel(options, auto?.backendId, auto?.model), pinned: false, id: auto?.model || null };
}

/** The thinking levels a model offers, in order ("default" alone when it names none). */
export function thinkingLevelsFor(model) {
  const own = Array.isArray(model?.thinkingLevels) && model.thinkingLevels.length ? model.thinkingLevels : ["default"];
  return THINKING_LEVELS.filter((level) => own.includes(level));
}

/** The level to keep: the one asked for when the model has it, else Auto, else its first. */
export function validLevel(levels, wanted) {
  if (wanted && levels.includes(wanted)) return wanted;
  if (levels.includes("default")) return "default";
  return levels[0] || "default";
}

/**
 * What the box shows, from the three server answers (any may be missing or {error}).
 * @param {{ options?: object, permission?: object, profiles?: object, query?: string }} input
 * @param {(key: string, vars?: object) => string} [t]
 */
export function controlView(input = {}, t = plainT) {
  const options = input.options && !input.options.error ? input.options : null;
  const permission = input.permission && !input.permission.error ? input.permission : null;
  const profileList = input.profiles && !input.profiles.error && Array.isArray(input.profiles.profiles) ? input.profiles.profiles : [];
  const query = String(input.query || "").trim().toLowerCase();

  // Model
  const groups = groupsOf(options);
  const running = runningModel(options);
  const runningName = running.model?.name || (running.id ? modelName(running.id) : "");
  const levels = thinkingLevelsFor(running.model);
  const level = validLevel(levels, options?.thinkingLevel || "default");
  const total = groups.reduce((n, g) => n + g.models.length, 0);
  const matches = (group, model) => !query || [model.id, model.name, model.note, group.label].some((text) => String(text || "").toLowerCase().includes(query));
  const shownGroups = groups.map((group) => {
    const unavailable = group.unavailable?.reason ? t(group.unavailable.reason) : null;
    return {
      id: group.id,
      label: group.label || group.provider || group.id,
      icon: providerIcon(group.providerId),
      relation: group.relation === "machine" ? t("This computer's account") : group.relation === "personal" ? t("Personal only") : null,
      unavailable,
      models: group.models.filter((model) => matches(group, model)).map((model) => {
        const active = Boolean(options?.backendId && options.backendId === group.id && options.model === model.id);
        const notes = [model.tier ? t(TIER_LABELS[model.tier] || model.tier) : null, model.note || null, Number.isFinite(model.weight) ? plainT(t("{weight}× units", { weight: model.weight }), { weight: model.weight }) : null].filter(Boolean);
        const note = notes.filter((text, i) => !(i === 0 && notes[1] && notes[1].toLowerCase().startsWith(text.toLowerCase()))).join(" · ");
        return { id: model.id, name: model.name || modelName(model.id), note, active, disabled: Boolean(unavailable) && !active };
      }),
    };
  }).filter((group) => group.models.length);
  const defaultLabel = runningName && !options?.backendId ? t("Default — {{model}}", { model: runningName }) : t("Default");
  const model = {
    visible: groups.length > 0,
    searchable: total >= SEARCH_FROM,
    empty: Boolean(query) && !shownGroups.length,
    defaultRow: query ? null : { label: defaultLabel, note: !options?.backendId ? (running.group?.label || "") : "", active: Boolean(options) && !options.backendId },
    groups: shownGroups,
  };

  // Thinking: only the running model's own levels, re-read whenever the model changes.
  const thinking = {
    visible: levels.length > 1,
    current: level,
    levels: levels.map((id) => ({ id, label: t(THINKING_LABELS[id] || id), active: id === level })),
  };

  // Mode
  const modeId = RUN_MODES.some((m) => m.id === permission?.mode) ? permission.mode : null;
  const mode = {
    visible: Boolean(permission),
    current: modeId,
    autoFallback: Boolean(permission?.autoFallback && modeId === "auto"),
    modes: RUN_MODES.map((m) => ({ id: m.id, icon: m.icon, label: t(m.label), hint: t(m.hint), active: m.id === modeId })),
  };

  // Permission profile
  const current = permission?.profile ? (permission.profile.sourceId || permission.profile.id) : null;
  const items = profileList.map((p) => ({ id: p.id, label: profileLabel(p, input.profiles?.defaultId, t), description: p.description || "", active: p.id === current }));
  if (current && !items.some((p) => p.id === current)) items.push({ id: current, label: permission.profile.name || current, description: permission.profile.description || "", active: true });
  const activeProfile = items.find((p) => p.active) || null;
  const profile = { visible: Boolean(permission) && items.length > 0, items, current, updateAvailable: Boolean(permission?.updateAvailable) };

  // The box itself: "Model · Level" then "Profile · Mode" (the profile only when it is not the default).
  const modelLabel = runningName ? (thinking.visible && level !== "default" ? `${runningName} · ${t(THINKING_LABELS[level])}` : runningName) : t("Default");
  const modeLabel = modeId ? t(RUN_MODES.find((m) => m.id === modeId).label) : "";
  const showProfile = activeProfile && current !== input.profiles?.defaultId;
  const permissionLabel = [showProfile ? (permission.profile.name || activeProfile.label) : null, modeLabel].filter(Boolean).join(" · ");
  const unavailable = running.group?.unavailable?.reason ? t(running.group.unavailable.reason) : null;
  const summary = {
    icon: providerIcon(running.group?.providerId),
    modelLabel,
    permissionLabel,
    modeIcon: modeId ? RUN_MODES.find((m) => m.id === modeId).icon : null,
    mode: modeId,
    unavailable,
    title: [running.group?.label, modelLabel, activeProfile ? t("Profile: {{name}}", { name: permission.profile.name || activeProfile.label }) : null, modeLabel ? t("Mode: {{mode}}", { mode: modeLabel }) : null, unavailable].filter(Boolean).join(" · "),
  };
  return { visible: model.visible || mode.visible, summary, model, thinking, mode, profile };
}

/** A profile's name; "(default)" marks the default unless its name already says it. */
export function profileLabel(profile, defaultId, t = plainT) {
  const name = String(profile?.name || profile?.id || "");
  if (profile?.id !== defaultId || /^default$/iu.test(name.trim())) return name;
  return t("{{name}} (default)", { name });
}

/**
 * AiAgentRpc.setThreadModel params for picking a model (or the default row, model null): the
 * thinking level is kept when the new model offers it, else Auto.
 */
export function modelChangeParams(options, threadId, pick) {
  const current = options?.thinkingLevel || "default";
  if (!pick || !pick.model) {
    const auto = findModel(options, options?.auto?.backendId, options?.auto?.model).model;
    return { threadId, useDefault: true, thinkingLevel: validLevel(thinkingLevelsFor(auto), current) };
  }
  const { model } = findModel(options, pick.backendId, pick.model);
  return { threadId, backendId: pick.backendId, model: pick.model, thinkingLevel: validLevel(thinkingLevelsFor(model), current) };
}

/** AiAgentRpc.setThreadModel params for a thinking level on the model the thread runs on. */
export function levelChangeParams(options, threadId, level) {
  const levels = thinkingLevelsFor(runningModel(options).model);
  const thinkingLevel = validLevel(levels, level);
  return options?.backendId
    ? { threadId, backendId: options.backendId, model: options.model, thinkingLevel }
    : { threadId, useDefault: true, thinkingLevel };
}

/** The options after a setThreadModel answer (the server's own result wins). */
export function applyModelResult(options, result) {
  if (!options || !result) return options;
  return { ...options, backendId: result.backendId ?? null, model: result.model ?? null, thinkingLevel: result.thinkingLevel || "default" };
}
