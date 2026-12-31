import { escapeHtml } from "../core/Security.js";
import { fieldOwnsKey } from "../core/TextFieldKeys.js";
// OsModelPicker -- the one model picker every first-party surface uses:
// the Assistant's per-conversation choice, Settings' AI routes (chat, voice
// conversation, background work, auto-mode reviewer, speech) and anything else that chooses a
// model.
//
// Models are grouped by the account they are used through -- "AppMage Cloud (you@…)",
// "Google Gemini (key …)", "On this computer" -- so the person always knows whose model it is.
// Each row shows the model, a short note (fast / strong, its weight in the AppMage plan's pool)
// and, when the model supports more than one, its thinking levels as chips: picking a chip picks
// the model and its level together, and only levels that model supports are offered.
//
// The picker only shows and reports a choice (onChange); the caller writes it where the code
// already reads it (AiAgentRpc.setThreadModel, Settings' routing / backgroundModel /
// autoReviewer). Data comes from AiAgentRpc.getThreadModelOptions / listModelChoices
// (server ModelChoices.js). It renders as a field (Settings), a compact button (a toolbar) or
// collapses to an icon button that opens the same compact popover (`collapseBelow`).

import { DesktopComponentBase } from "./DesktopComponentBase.js";

export const THINKING_LEVEL_LABELS = Object.freeze({ default: "Auto", low: "Low", medium: "Medium", high: "High", max: "Max" });
const TIER_LABELS = { fast: "Fast", strong: "Strong" };
const PROVIDER_ICONS = {
  "appmage-cloud": "bi-cloud-check",
  gemini: "bi-google",
  openai: "bi-openai",
  "codex-cli": "bi-openai",
  anthropic: "bi-anthropic",
  "claude-code": "bi-claude",
  deepseek: "bi-binoculars",
  deepgram: "bi-soundwave",
  elevenlabs: "bi-mic",
  "local-ai-engine": "bi-cpu",
};
const SEARCH_FROM = 8; // models listed before a search box appears
const UPPER_WORDS = new Set(["gpt", "ai", "tts", "llm", "stt"]);

/** "gemini-3.5-flash-lite" -> "Gemini 3.5 Flash Lite", "gpt-5.5" -> "GPT-5.5", "qwen3-8b" -> "Qwen3 8B".
 * The id stays the value; this is only what people read when the catalog has no name. */
export function modelDisplayName(id) {
  const text = String(id || "");
  if (!text) return "";
  const parts = text.split("-");
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (/^\d+(\.\d+)?b$/i.test(part)) { out.push(part.toUpperCase()); continue; }
    if (UPPER_WORDS.has(part.toLowerCase())) {
      const next = parts[i + 1];
      if (part.toLowerCase() === "gpt" && next && /^\d/.test(next)) { out.push(`GPT-${next}`); i++; continue; }
      out.push(part.toUpperCase());
      continue;
    }
    out.push(part.charAt(0).toUpperCase() + part.slice(1));
  }
  return out.join(" ");
}

export function providerIcon(providerId) {
  return PROVIDER_ICONS[providerId] || "bi-stars";
}

/** The levels one model offers here: its own, narrowed to `allowed` when the caller has a fixed scale. */
export function levelsFor(model, allowed = null) {
  const own = model?.thinkingLevels?.length ? model.thinkingLevels : ["default"];
  return allowed ? own.filter((level) => allowed.includes(level)) : own;
}

/** The level a pick lands on: the one asked for when the model has it, else the current one, else
 * the caller's preferred default, else the model's first. */
export function resolveLevel(model, { wanted = null, current = null, preferred = "default", allowed = null } = {}) {
  const levels = levelsFor(model, allowed);
  if (!levels.length) return allowed ? null : "default";
  for (const level of [wanted, current, preferred]) if (level && levels.includes(level)) return level;
  return levels[0];
}

/**
 * The picker's content, pure so it can be tested without a DOM.
 * @param {object} input
 *   groups: [{ id, providerId, label, provider, account, relation, local, unavailable?, models: [{ id, name, note, tier, weight, thinkingLevels }] }]
 *   value: { backendId, model, thinkingLevel } | null (null = the default option)
 *   auto: { backendId, model } | null -- what the default option resolves to now
 *   defaultOption: { label, note } | false -- the "no choice of my own" row (false: none)
 *   extras: [{ id, label, note }] -- further rows that are not a model (Settings: "Same as the
 *     conversation's model"); value { extra: id } selects one
 *   allowedLevels: string[] | null -- a fixed level scale (background work: low/medium/high)
 *   query: search text
 */
const plainT = (key, vars) => (vars ? String(key).replace(/\{\{?(\w+)\}?\}/gu, (m, name) => (vars[name] ?? m)) : key);

export function modelPickerView(input = {}, t = plainT) {
  const groups = (input.groups || []).filter((g) => g.models?.length);
  const value = input.value?.model ? input.value : null;
  const extra = !value && input.value?.extra ? (input.extras || []).find((x) => x.id === input.value.extra) || null : null;
  const allowed = input.allowedLevels || null;
  const query = String(input.query || "").trim().toLowerCase();
  const findModel = (backendId, modelId) => {
    const group = groups.find((g) => g.id === backendId) || (modelId ? groups.find((g) => g.models.some((m) => m.id === modelId)) : null);
    return { group: group || null, model: group?.models.find((m) => m.id === modelId) || null };
  };
  const nameOf = (model, id) => model?.name || modelDisplayName(id);
  const current = value ? findModel(value.backendId, value.model) : { group: null, model: null };
  const currentLevel = value ? (resolveLevel(current.model, { wanted: value.thinkingLevel, allowed }) || "default") : null;
  const autoFound = input.auto?.model ? findModel(input.auto.backendId, input.auto.model) : { group: null, model: null };
  const autoName = input.auto?.model ? nameOf(autoFound.model, input.auto.model) : "";
  const defaultBase = input.defaultOption?.label ? t(input.defaultOption.label) : t("Automatic");
  const defaultLabel = autoName ? `${defaultBase} — ${autoName}` : defaultBase;
  const levelLabel = (id) => t(THINKING_LEVEL_LABELS[id] || id);

  let label;
  let account = null;
  let icon = "bi-stars";
  if (value) {
    const levels = levelsFor(current.model, allowed);
    const name = nameOf(current.model, value.model);
    label = levels.length > 1 && currentLevel && currentLevel !== "default" ? `${name} · ${levelLabel(currentLevel)}` : name;
    account = current.group?.label || null;
    icon = providerIcon(current.group?.providerId);
  } else if (extra) {
    label = t(extra.label);
  } else {
    label = input.defaultOption === false ? t("Choose a model") : defaultLabel;
    account = autoFound.group?.label || null;
    if (autoFound.group) icon = providerIcon(autoFound.group.providerId);
  }

  const total = groups.reduce((n, g) => n + g.models.length, 0);
  const matches = (group, model) => !query || [model.id, model.name, model.note, group.label].some((text) => String(text || "").toLowerCase().includes(query));
  const shownGroups = groups.map((group) => {
    const unavailable = group.unavailable?.reason || null;
    return {
      id: group.id,
      providerId: group.providerId || null,
      label: group.label || group.provider || group.id,
      relation: group.relation === "machine" ? t("This computer's account") : group.relation === "personal" ? t("Personal only") : null,
      icon: providerIcon(group.providerId),
      unavailable: unavailable ? t(unavailable) : null,
      models: group.models.filter((model) => matches(group, model)).map((model) => {
        const active = Boolean(value && current.group?.id === group.id && current.model?.id === model.id);
        const levels = levelsFor(model, allowed);
        const level = active ? currentLevel : resolveLevel(model, { current: currentLevel, preferred: input.preferredLevel || "default", allowed });
        const notes = [
          model.tier ? t(TIER_LABELS[model.tier] || model.tier) : null,
          model.note || null, // catalog text, like the model name
          Number.isFinite(model.weight) ? t("{weight}× units", { weight: model.weight }) : null,
        ].filter(Boolean);
        // "Fast" and a note that says "Fast, low-cost" say the same thing once.
        const note = notes.filter((text, i) => !(i === 0 && notes[1] && notes[1].toLowerCase().startsWith(text.toLowerCase()))).join(" · ");
        return {
          id: model.id,
          name: nameOf(model, model.id),
          note,
          active,
          disabled: Boolean(unavailable) && !active,
          level,
          levels: levels.length > 1 ? levels.map((id) => ({ id, label: levelLabel(id), active: active && id === currentLevel })) : [],
        };
      }),
    };
  }).filter((group) => group.models.length);

  return {
    visible: groups.length > 0,
    label,
    account,
    icon,
    title: [account, label].filter(Boolean).join(" · "),
    unavailable: current.group?.unavailable?.reason ? t(current.group.unavailable.reason) : null,
    current: value ? { backendId: current.group?.id || value.backendId || null, providerId: current.group?.providerId || null, model: value.model, thinkingLevel: currentLevel } : null,
    extra: extra ? extra.id : null,
    defaultOption: input.defaultOption === false ? null : { label: defaultLabel, note: input.defaultOption?.note ? t(input.defaultOption.note) : (autoFound.group?.label || ""), active: !value && !extra },
    extras: (input.extras || []).map((x) => ({ id: x.id, label: t(x.label), note: x.note ? t(x.note) : "", active: Boolean(extra && extra.id === x.id) })),
    searchable: total >= SEARCH_FROM,
    empty: Boolean(query) && !shownGroups.length,
    groups: shownGroups,
  };
}

/** The value a pick produces: the model with the level the person tapped, or the one it keeps. */
export function pickValue(view, groupId, modelId, levelId = null, input = {}) {
  const group = (input.groups || []).find((g) => g.id === groupId);
  const model = group?.models.find((m) => m.id === modelId);
  if (!group || !model) return null;
  const level = resolveLevel(model, { wanted: levelId, current: view?.current?.thinkingLevel, preferred: input.preferredLevel || "default", allowed: input.allowedLevels || null });
  return { backendId: group.id, providerId: group.providerId || null, model: model.id, thinkingLevel: level || "default" };
}

export class OsModelPicker extends DesktopComponentBase {
  static styles = `
    .amp { position: relative; display: inline-flex; min-inline-size: 0; max-inline-size: 100%; }
    .amp[hidden] { display: none; }
    .amp-trigger { display: inline-flex; align-items: center; gap: 8px; min-inline-size: 0; max-inline-size: 100%; border: 1px solid transparent; border-radius: var(--os-radius-sm, 8px); background: transparent; color: var(--bs-secondary-color, var(--os-text-secondary)); font: inherit; cursor: pointer; text-align: start; transition: background var(--os-motion-duration-fast, 120ms), color var(--os-motion-duration-fast, 120ms), border-color var(--os-motion-duration-fast, 120ms), transform var(--os-motion-duration-fast, 120ms), box-shadow var(--os-motion-duration-fast, 120ms); }
    .amp-trigger:hover, .amp.open .amp-trigger { background: color-mix(in srgb, var(--bs-body-color, currentColor) 8%, transparent); color: var(--bs-body-color, inherit); }
    .amp-trigger:active { transform: translateY(1px) scale(.99); }
    .amp-trigger:focus-visible { outline: 2px solid var(--bs-primary, var(--os-accent)); outline-offset: 1px; }
    .amp-trigger:disabled { opacity: .6; cursor: progress; }
    .amp-trigger-icon { display: inline-grid; place-items: center; flex: none; inline-size: 20px; block-size: 20px; border-radius: var(--os-radius-sm, 6px); color: var(--bs-primary, var(--os-accent)); background: color-mix(in srgb, var(--bs-primary, var(--os-accent)) 12%, transparent); font-size: .8rem; transition: transform var(--os-motion-duration-fast, 120ms); }
    .amp-trigger:hover .amp-trigger-icon { transform: scale(1.08); }
    .amp-trigger.unavailable .amp-trigger-icon { color: var(--bs-warning, #f59e0b); background: color-mix(in srgb, var(--bs-warning, #f59e0b) 14%, transparent); }
    .amp-trigger-text { display: flex; flex-direction: column; min-inline-size: 0; line-height: 1.2; }
    .amp-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .amp-trigger-account { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--os-text-2xs, .7rem); opacity: .75; }
    .amp-trigger-chev { flex: none; font-size: var(--os-text-2xs, .7rem); opacity: .7; margin-inline-start: auto; }
    .amp[data-display="compact"] .amp-trigger { block-size: 28px; padding: 2px 8px 2px 4px; font-size: var(--os-text-xs, .78rem); }
    .amp[data-display="compact"] .amp-trigger-account { display: none; }
    .amp[data-display="compact"] .amp-trigger-label { max-inline-size: 220px; }
    .amp[data-display="field"] { inline-size: min(100%, 340px); }
    .amp[data-display="field"] .amp-trigger { inline-size: 100%; min-block-size: 42px; padding: 6px 10px; border-color: var(--bs-border-color, var(--os-border-color)); background: var(--bs-body-bg, var(--os-surface-1)); color: var(--bs-body-color, inherit); font-size: var(--os-text-sm, .86rem); }
    .amp[data-display="field"] .amp-trigger:hover { border-color: color-mix(in srgb, var(--bs-primary, var(--os-accent)) 45%, var(--bs-border-color, var(--os-border-color))); }
    .amp[data-display="field"] .amp-trigger:disabled { cursor: not-allowed; }
    .amp.collapsed .amp-trigger { inline-size: 30px; block-size: 30px; padding: 0; justify-content: center; }
    .amp.collapsed .amp-trigger-text, .amp.collapsed .amp-trigger-chev { display: none; }
    .amp-pop { position: fixed; z-index: 2147483000; display: flex; flex-direction: column; inline-size: min(420px, calc(100vw - 16px)); max-block-size: min(460px, calc(100vh - 16px)); padding: 6px; background: color-mix(in srgb, var(--bs-body-bg, var(--os-surface-1, #fff)) 96%, var(--bs-secondary-bg, transparent)); color: var(--bs-body-color, inherit); border: 1px solid var(--bs-border-color-translucent, var(--os-border-color)); border-radius: var(--os-radius-md, 12px); box-shadow: var(--os-shadow-xl); backdrop-filter: blur(20px); font-size: var(--os-text-sm, .86rem); animation: amp-in var(--os-motion-duration-fast, 140ms) var(--os-motion-easing-standard, ease-out); transform-origin: var(--amp-origin, top center); }
    .amp-pop[hidden] { display: none; }
    @keyframes amp-in { from { opacity: 0; transform: translateY(var(--amp-shift, -4px)) scale(.98); } to { opacity: 1; transform: none; } }
    @media (prefers-reduced-motion: reduce) { .amp-pop, .amp-trigger, .amp-row, .amp-chip, .amp-trigger-icon { animation: none; transition: none; } }
    .amp-search { display: flex; align-items: center; gap: 6px; margin: 2px 2px 6px; padding: 0 8px; border: 1px solid var(--bs-border-color-translucent, var(--os-border-color)); border-radius: var(--os-radius-sm, 8px); background: color-mix(in srgb, var(--bs-body-color, currentColor) 4%, transparent); transition: border-color var(--os-motion-duration-fast, 120ms); }
    .amp-search[hidden] { display: none; }
    .amp-search:focus-within { border-color: var(--bs-primary, var(--os-accent)); }
    .amp-search input { flex: 1; min-inline-size: 0; block-size: 30px; border: 0; background: transparent; color: inherit; font: inherit; outline: none; }
    .amp-list { overflow-y: auto; display: flex; flex-direction: column; gap: 1px; overscroll-behavior: contain; }
    .amp-group { display: flex; align-items: center; gap: 8px; padding: 10px 8px 4px; color: var(--bs-secondary-color, var(--os-text-secondary)); font-size: var(--os-text-2xs, .72rem); }
    .amp-group:first-child { padding-block-start: 4px; }
    .amp-group i { font-size: .85rem; color: var(--bs-body-color, inherit); opacity: .85; }
    .amp-group-label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; letter-spacing: .02em; }
    .amp-group-relation { flex: none; padding: 1px 6px; border-radius: var(--os-radius-pill, 999px); background: color-mix(in srgb, var(--bs-body-color, currentColor) 8%, transparent); font-size: .66rem; }
    .amp-group-note { display: flex; align-items: center; gap: 6px; padding: 0 8px 4px; color: var(--bs-warning-text-emphasis, #b45309); font-size: var(--os-text-2xs, .72rem); }
    .amp-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 8px; padding: 6px 8px; border-radius: var(--os-radius-sm, 8px); transition: background var(--os-motion-duration-fast, 120ms); }
    .amp-row:hover, .amp-row:focus-within { background: color-mix(in srgb, var(--bs-body-color, currentColor) 7%, transparent); }
    .amp-row.active { background: color-mix(in srgb, var(--bs-primary, var(--os-accent)) 12%, transparent); }
    .amp-row.disabled { opacity: .5; }
    .amp-pick { display: flex; flex-direction: column; min-inline-size: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; outline: none; }
    .amp-pick:disabled { cursor: not-allowed; }
    :root:not([data-input-modality="pointer"]) .amp-row:has(.amp-pick:focus-visible) { box-shadow: inset 0 0 0 2px var(--bs-primary, var(--os-accent)); }
    .amp-row:active:not(.disabled) { transform: scale(.995); }
    .amp-name { display: flex; align-items: center; gap: 6px; min-inline-size: 0; font-weight: 500; }
    .amp-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .amp-row.active .amp-name { font-weight: 650; }
    .amp-check { flex: none; color: var(--bs-primary, var(--os-accent)); }
    .amp-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bs-secondary-color, var(--os-text-secondary)); font-size: var(--os-text-2xs, .72rem); }
    .amp-chips { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--os-radius-pill, 999px); background: color-mix(in srgb, var(--bs-body-color, currentColor) 6%, transparent); opacity: .55; transition: opacity var(--os-motion-duration-fast, 120ms); }
    .amp-row:hover .amp-chips, .amp-row:focus-within .amp-chips, .amp-row.active .amp-chips { opacity: 1; }
    .amp-chip { border: 0; padding: 2px 8px; border-radius: var(--os-radius-pill, 999px); background: transparent; color: var(--bs-secondary-color, var(--os-text-secondary)); font: inherit; font-size: .68rem; cursor: pointer; transition: background var(--os-motion-duration-fast, 120ms), color var(--os-motion-duration-fast, 120ms), transform var(--os-motion-duration-fast, 120ms); }
    .amp-chip:hover { color: var(--bs-body-color, inherit); background: color-mix(in srgb, var(--bs-body-color, currentColor) 8%, transparent); }
    .amp-chip:active { transform: scale(.94); }
    .amp-chip:focus-visible { outline: 2px solid var(--bs-primary, var(--os-accent)); outline-offset: 1px; }
    .amp-chip[aria-checked="true"] { background: var(--bs-primary, var(--os-accent)); color: var(--bs-body-bg, #fff); font-weight: 600; }
    .amp-chip:disabled { cursor: not-allowed; }
    @media (max-width: 480px) { .amp-row { grid-template-columns: minmax(0, 1fr); row-gap: 4px; } .amp-chips { justify-self: start; } }
    .amp-empty { padding: 14px 8px; color: var(--bs-secondary-color, var(--os-text-secondary)); text-align: center; }
    .amp-sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  `;

  /**
   * @param {object} config
   *   display: "field" (Settings), "compact" (a toolbar) -- with collapseBelow (px of the parent's
   *     width) it collapses to an icon button; iconOnly: always the icon button.
   *   label: the accessible name ("Model for this conversation").
   *   defaultOption: { label, note } | false; allowedLevels; preferredLevel; onChange(value).
   */
  constructor(config = {}) {
    super(config);
    this.display = config.display || "field";
    this.iconOnly = Boolean(config.iconOnly);
    this.collapseBelow = Number(config.collapseBelow) || 0;
    this.ariaLabel = config.label || "Model";
    this.onChange = typeof config.onChange === "function" ? config.onChange : null;
    this.translate = typeof config.t === "function" ? config.t : null;
    this.input = { groups: config.groups || [], value: config.value || null, auto: config.auto || null, extras: config.extras || [], defaultOption: config.defaultOption ?? {}, allowedLevels: config.allowedLevels || null, preferredLevel: config.preferredLevel || "default", query: "" };
    this.disabled = false;
    this.busy = false;
    this.element = null;
    this.trigger = null;
    this.pop = null;
    this._onOutside = (e) => { if (this.pop && !this.pop.hidden && !this.element.contains(e.target) && !this.pop.contains(e.target)) this.close(); };
    this._onViewport = () => { if (this.pop && !this.pop.hidden) this._place(); };
  }

  t(key, replacements) {
    const text = this.translate ? this.translate(key, replacements) : super.t(key, replacements);
    // Without a translation manager t() returns the key as is: fill its placeholders anyway.
    return replacements ? plainT(text, replacements) : text;
  }

  /** Builds the trigger into `parent` (the popover lives on the document body while open). */
  mount(parent) {
    this.applyStyles("os-model-picker-style", OsModelPicker.styles);
    this.element = this.el("div", "amp");
    this.element.dataset.display = this.display;
    this.trigger = this.el("button", "amp-trigger");
    this.trigger.type = "button";
    this.trigger.setAttribute("aria-haspopup", "dialog");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.innerHTML = `<span class="amp-trigger-icon" aria-hidden="true"><i class="bi bi-stars"></i></span><span class="amp-trigger-text"><span class="amp-trigger-label"></span><span class="amp-trigger-account"></span></span><i class="bi bi-chevron-expand amp-trigger-chev" aria-hidden="true"></i>`;
    this.trigger.addEventListener("click", () => this.toggle());
    this.trigger.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); this.open(); }
    });
    this.element.append(this.trigger);
    parent?.append?.(this.element);
    if (this.iconOnly) this.element.classList.add("collapsed");
    else if (this.collapseBelow && typeof ResizeObserver === "function" && parent) {
      this._resize = new ResizeObserver(([entry]) => this.element.classList.toggle("collapsed", entry.contentRect.width < this.collapseBelow));
      this._resize.observe(parent);
    }
    this._renderTrigger();
    return this.element;
  }

  /** New choices and/or value (a reload, another window's change). */
  setData({ groups, value, auto } = {}) {
    if (groups) this.input.groups = groups;
    if (value !== undefined) this.input.value = value;
    if (auto !== undefined) this.input.auto = auto;
    this._renderTrigger();
    if (this.isOpen()) this._renderList();
  }

  setValue(value) { this.setData({ value }); }
  /** The current choice: { backendId, providerId, model, thinkingLevel }, { extra }, or null (the default row). */
  getValue() {
    const view = this.view();
    return view.current || (view.extra ? { extra: view.extra } : null);
  }
  view() { return modelPickerView(this.input, (k, r) => this.t(k, r)); }
  isOpen() { return Boolean(this.pop && !this.pop.hidden); }

  setDisabled(disabled) {
    this.disabled = Boolean(disabled);
    this._renderTrigger();
  }

  setBusy(busy) {
    this.busy = Boolean(busy);
    if (this.busy) this.close();
    this._renderTrigger();
  }

  _renderTrigger() {
    if (!this.trigger) return;
    const view = this.view();
    this.trigger.querySelector(".amp-trigger-icon i").className = `bi ${view.icon}`;
    this.trigger.querySelector(".amp-trigger-label").textContent = view.label;
    this.trigger.querySelector(".amp-trigger-account").textContent = view.account || "";
    this.trigger.classList.toggle("unavailable", Boolean(view.unavailable));
    this.trigger.disabled = this.disabled || this.busy || !view.visible;
    this.trigger.setAttribute("aria-busy", String(this.busy));
    const label = this.t(this.ariaLabel);
    const title = [view.title, view.unavailable].filter(Boolean).join(" — ");
    this.trigger.setAttribute("aria-label", `${label}: ${title || view.label}`);
    this.trigger.title = title || label;
  }

  toggle(open = !this.isOpen()) {
    if (open) this.open();
    else this.close();
  }

  open() {
    if (this.trigger.disabled) return;
    if (!this.pop) this._buildPopover();
    this.input.query = "";
    if (this.search) this.search.value = "";
    this.pop.hidden = false;
    this.element.classList.add("open");
    this.trigger.setAttribute("aria-expanded", "true");
    this._renderList();
    this._place();
    // WebKitGTK sends no pointerdown on the click that activates its window (seen live 2026-12-08),
    // so a press outside is also caught by mousedown.
    document.addEventListener("pointerdown", this._onOutside, true);
    document.addEventListener("mousedown", this._onOutside, true);
    window.addEventListener("resize", this._onViewport);
    window.addEventListener("scroll", this._onViewport, true);
    const target = this.view().searchable ? this.search : (this.pop.querySelector(".amp-row.active .amp-pick") || this.pop.querySelector(".amp-pick:not(:disabled)"));
    target?.focus?.();
    target?.scrollIntoView?.({ block: "nearest" });
  }

  close({ focusTrigger = false } = {}) {
    if (!this.pop || this.pop.hidden) return;
    this.pop.hidden = true;
    this.element?.classList.remove("open");
    this.trigger?.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this._onOutside, true);
    document.removeEventListener("mousedown", this._onOutside, true);
    window.removeEventListener("resize", this._onViewport);
    window.removeEventListener("scroll", this._onViewport, true);
    if (focusTrigger) this.trigger?.focus?.();
  }

  _buildPopover() {
    this.pop = this.el("div", "amp-pop");
    this.pop.hidden = true;
    this.pop.setAttribute("role", "dialog");
    this.pop.setAttribute("aria-label", this.t(this.ariaLabel));
    this.searchWrap = this.el("label", "amp-search");
    this.searchWrap.innerHTML = `<i class="bi bi-search" aria-hidden="true"></i><span class="amp-sr"></span><input type="search" autocomplete="off" spellcheck="false">`;
    this.searchWrap.querySelector(".amp-sr").textContent = this.t("Search models");
    this.search = this.searchWrap.querySelector("input");
    this.search.placeholder = this.t("Search models");
    this.search.addEventListener("input", () => { this.input.query = this.search.value; this._renderList(); });
    this.list = this.el("div", "amp-list");
    this.status = this.el("div", "amp-sr");
    this.status.setAttribute("role", "status");
    this.pop.append(this.searchWrap, this.list, this.status);
    this.pop.addEventListener("keydown", (e) => this._onKey(e));
    document.body.append(this.pop);
  }

  _renderList() {
    const view = this.view();
    this.searchWrap.hidden = !view.searchable;
    const rows = [];
    if (view.defaultOption && !this.input.query) rows.push(this._row({ id: null, name: view.defaultOption.label, note: view.defaultOption.note, active: view.defaultOption.active, levels: [], disabled: false }, null));
    if (!this.input.query) for (const x of view.extras) rows.push(this._row({ id: null, extra: x.id, name: x.label, note: x.note, active: x.active, levels: [], disabled: false }, null));
    for (const group of view.groups) {
      const head = this.el("div", "amp-group");
      head.id = `amp-g-${Math.random().toString(36).slice(2, 9)}`;
      head.innerHTML = `<i class="bi ${escapeHtml(group.icon)}" aria-hidden="true"></i><span class="amp-group-label"></span>`;
      head.querySelector(".amp-group-label").textContent = group.label;
      if (group.relation) head.append(this.el("span", "amp-group-relation", group.relation));
      rows.push(head);
      if (group.unavailable) {
        const note = this.el("div", "amp-group-note");
        note.setAttribute("role", "note");
        note.innerHTML = `<i class="bi bi-exclamation-circle" aria-hidden="true"></i><span></span>`;
        note.querySelector("span").textContent = group.unavailable;
        rows.push(note);
      }
      for (const model of group.models) rows.push(this._row(model, group));
    }
    if (view.empty) rows.push(this.el("div", "amp-empty", this.t("No model matches")));
    this.list.replaceChildren(...rows);
    if (this.input.query) this.status.textContent = this.t("{count} models", { count: view.groups.reduce((n, g) => n + g.models.length, 0) });
  }

  _row(model, group) {
    const row = this.el("div", `amp-row${model.active ? " active" : ""}${model.disabled ? " disabled" : ""}`);
    const pick = this.el("button", "amp-pick");
    pick.type = "button";
    pick.disabled = model.disabled;
    pick.setAttribute("aria-pressed", String(model.active));
    pick.dataset.model = model.id || "";
    pick.innerHTML = `<span class="amp-name"><span></span>${model.active ? '<i class="bi bi-check2 amp-check" aria-hidden="true"></i>' : ""}</span>${model.note ? '<span class="amp-note"></span>' : ""}`;
    pick.querySelector(".amp-name span").textContent = model.name; pick.querySelector(".amp-name span").dataset.i18nSkip = "";
    if (model.note) { pick.querySelector(".amp-note").textContent = model.note; pick.querySelector(".amp-note").dataset.i18nSkip = ""; }
    pick.setAttribute("aria-label", [model.name, group?.label, model.note, model.active ? this.t("Selected") : null].filter(Boolean).join(", "));
    pick.addEventListener("click", () => this._pick(group?.id || null, model.id, null, model.extra || null));
    row.append(pick);
    if (model.levels.length) {
      const chips = this.el("div", "amp-chips");
      chips.setAttribute("role", "radiogroup");
      chips.setAttribute("aria-label", this.t("Thinking for {model}", { model: model.name }));
      for (const level of model.levels) {
        const chip = this.el("button", "amp-chip", level.label);
        chip.type = "button";
        chip.disabled = model.disabled;
        chip.setAttribute("role", "radio");
        chip.setAttribute("aria-checked", String(level.active));
        chip.title = this.t("Thinking: {level}", { level: level.label });
        chip.addEventListener("click", () => this._pick(group.id, model.id, level.id));
        chips.append(chip);
      }
      row.append(chips);
    }
    return row;
  }

  _pick(groupId, modelId, levelId, extraId = null) {
    const view = this.view();
    const value = modelId ? pickValue(view, groupId, modelId, levelId, this.input) : (extraId ? { extra: extraId } : null);
    this.close({ focusTrigger: true });
    const same = value?.model
      ? Boolean(view.current && view.current.backendId === value.backendId && view.current.model === value.model && view.current.thinkingLevel === value.thinkingLevel)
      : value?.extra ? view.extra === value.extra : (!view.current && !view.extra);
    if (same) return;
    this.input.value = value;
    this._renderTrigger();
    try { this.onChange?.(value); } catch (error) { this.log.warn("Model picker change handler failed", error); }
  }

  _onKey(e) {
    if (fieldOwnsKey(e)) return; // the search field's own keys (Home and End too)
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close({ focusTrigger: true }); return; }
    if (e.key === "Tab") { this.close(); return; }
    const picks = [...this.pop.querySelectorAll(".amp-pick:not(:disabled)")];
    const active = document.activeElement;
    const rowPick = active?.closest?.(".amp-row")?.querySelector(".amp-pick");
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      if (!picks.length) return;
      const at = picks.indexOf(rowPick);
      let next;
      if (e.key === "Home") next = picks[0];
      else if (e.key === "End") next = picks[picks.length - 1];
      else if (active === this.search) next = e.key === "ArrowDown" ? picks[0] : picks[picks.length - 1];
      else next = picks[(at + (e.key === "ArrowDown" ? 1 : -1) + picks.length) % picks.length];
      next?.focus();
      next?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && active !== this.search) {
      const row = active?.closest?.(".amp-row");
      if (!row) return;
      e.preventDefault();
      const items = [row.querySelector(".amp-pick"), ...row.querySelectorAll(".amp-chip:not(:disabled)")];
      const rtl = getComputedStyle(this.pop).direction === "rtl";
      const forward = (e.key === "ArrowRight") !== rtl;
      const at = items.indexOf(active);
      items[Math.max(0, Math.min(items.length - 1, at + (forward ? 1 : -1)))]?.focus();
      return;
    }
    // Typing anywhere in the list searches.
    if (this.view().searchable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && active !== this.search) {
      this.search.focus();
    }
  }

  /** Below the trigger, or above it when there is more room there (a composer at the bottom). */
  _place() {
    const rect = this.trigger.getBoundingClientRect();
    const pop = this.pop;
    const gap = 6;
    const margin = 8;
    const width = Math.min(420, window.innerWidth - margin * 2);
    const below = window.innerHeight - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const height = Math.min(pop.scrollHeight || 460, 460);
    const up = below < Math.min(height, 300) && above > below;
    pop.style.maxBlockSize = `${Math.max(160, Math.min(460, up ? above : below))}px`;
    pop.style.insetBlockStart = up ? "auto" : `${rect.bottom + gap}px`;
    pop.style.insetBlockEnd = up ? `${window.innerHeight - rect.top + gap}px` : "auto";
    const rtl = getComputedStyle(this.element).direction === "rtl";
    const start = rtl ? window.innerWidth - rect.right : rect.left;
    pop.style.insetInlineStart = `${Math.max(margin, Math.min(start, window.innerWidth - width - margin))}px`;
    pop.style.setProperty("--amp-shift", up ? "4px" : "-4px");
    pop.style.setProperty("--amp-origin", up ? "bottom center" : "top center");
  }

  destroy() {
    this.close();
    this._resize?.disconnect();
    this.pop?.remove();
    this.element?.remove();
    super.destroy?.();
  }
}
