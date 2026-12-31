import { notSavedText } from "../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";
/**
 * Settings → AI → Avatar panel (admin/user, mirrors ai-agent/ai-provider-keys'
 * grouping and layout conventions).
 *
 * Surfaces full 3D Mascot Studio & Personalization:
 * - Model selection (Spark V2 Articulated / Spark Classic)
 * - Display footprint size (Compact 50% [Default], Mini 70%, Standard 100%, Grand 130%)
 * - 12 Curated Masterpiece Color Themes
 * - 10 Geometric Shell Patterns (with Clean Minimal default)
 * - Speech Voice
 * - Autonomous Wander, Sound cues, Speech bubble
 * - Live Motion & Expression Playground (20+ categorized animations, facial expressions, speech testing)
 */

import {
  AVATAR_MODELS,
  AVATAR_SIZES,
  AVATAR_THEMES,
  AVATAR_PATTERNS,
  AVATAR_VOICES
} from "@appmage/app-sdk/avatar-data";

import { ANIMATION_CATEGORIES } from "@appmage/app-sdk/avatar-data";

const EMOTION_PRESETS = [
  { id: "happy", name: "Happy 😊", icon: "bi-emoji-smile", color: "#38bdf8" },
  { id: "Excited", name: "Excited 🤩", icon: "bi-stars", color: "#f59e0b" },
  { id: "HeartEyes", name: "Love ❤️", icon: "bi-heart-fill", color: "#f43f5e" },
  { id: "Thinking", name: "Thinking 🤔", icon: "bi-lightbulb", color: "#10b981" },
  { id: "Surprised", name: "Surprised 😲", icon: "bi-emoji-dizzy", color: "#a855f7" },
  { id: "relaxed", name: "Relaxed 😌", icon: "bi-cup-hot", color: "#34d399" },
  { id: "Sleepy", name: "Sleepy 😴", icon: "bi-moon-stars", color: "#818cf8" },
  { id: "EvilGrin", name: "Evil Grin 😈", icon: "bi-emoji-sunglasses", color: "#c084fc" },
  { id: "angry", name: "Angry 😠", icon: "bi-emoji-angry", color: "#ef4444" },
  { id: "Warning", name: "Warning ⚠️", icon: "bi-exclamation-triangle-fill", color: "#f97316" },
  { id: "sad", name: "Sad 😢", icon: "bi-emoji-tear", color: "#94a3b8" },
  { id: "Cry", name: "Cry 😭", icon: "bi-droplet-fill", color: "#60a5fa" },
  { id: "DeadEyes", name: "KO 😵", icon: "bi-x-circle-fill", color: "#eab308" },
  { id: "Frustrated", name: "Frustrated 😣", icon: "bi-emoji-frown", color: "#fb7185" },
  { id: "neutral", name: "Neutral 😐", icon: "bi-emoji-neutral", color: "#cbd5e1" },
];

export default class AvatarSettingsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("AvatarSettingsPanel") : (window.Logger ? new window.Logger("AvatarSettingsPanel") : console));
  }

  static id = 'avatar';
  static label = 'Avatar';
  static icon = 'bi bi-person-bounding-box';
  static position = 212;
  static adminOnly = false;
  static immediate = false;

  static AVATAR_MODELS = AVATAR_MODELS;
  static AVATAR_SIZES = AVATAR_SIZES;
  static AVATAR_THEMES = AVATAR_THEMES;
  static AVATAR_PATTERNS = AVATAR_PATTERNS;

  static VOICES = AVATAR_VOICES;

  constructor() {
    this.activeCategory = "emotes";
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    // The Assistant's own settings: the desktop reads the avatar there when it starts.
    this._aiSettings = (await shell.rpc('AiAgentRpc.getAgentSettings')) || {};
    await this._render(shell, container);
  }

  async _render(shell, container) {
    container.innerHTML = '';
    const avatar = this._aiSettings.avatar || {};

    const currentModelId = avatar.modelId || AvatarSettingsPanel.AVATAR_MODELS[0].id;
    const currentSizeId = avatar.sizeId || AvatarSettingsPanel.AVATAR_SIZES[0].id;
    const currentThemeId = avatar.themeId || AvatarSettingsPanel.AVATAR_THEMES[0].id;
    const currentPatternId = avatar.patternId || AvatarSettingsPanel.AVATAR_PATTERNS[0].id;

    const currentCategoryItems = ANIMATION_CATEGORIES[this.activeCategory]?.items || [];

    const root = document.createElement('div');
    root.className = 'avatar-settings-panel';
    root.innerHTML = `
      <div class="settings-group glass">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;">
          <i class="bi bi-person-bounding-box" style="font-size:calc(var(--os-text-base) * 1.429);color:var(--os-accent, var(--bs-primary));"></i>
          <h3 class="group-title" style="margin:0;" data-i18n="Avatar">${this.t('Avatar & 3D Mascot Studio')}</h3>
        </div>
        <p class="settings-help" data-i18n="Customize your 3D mascot companion, themes, geometric shell decals, voice, and desktop presence.">${this.t('Customize your 3D mascot companion, themes, geometric shell decals, voice, and desktop presence.')}</p>

        <!-- 1. Enable Toggle -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Enabled">${this.t('Show Desktop Mascot')}</span>
            <span class="row-desc" data-i18n="Display the interactive 3D VRM mascot on your desktop.">${this.t('Display the interactive 3D VRM mascot on your desktop.')}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="av-enabled" ${avatar.enabled ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <!-- 2. Model Selection -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Model">${this.t('3D Mascot Model')}</span>
            <span class="row-desc" data-i18n="Select between the Articulated V2 Mascot and Classic editions.">${this.t('Select between the Articulated V2 Mascot and Classic editions.')}</span>
          </div>
          <select id="av-model" class="settings-select form-select" style="max-width:320px;">
            ${AvatarSettingsPanel.AVATAR_MODELS.map(m => `<option value="${escapeHtml(m.id)}" ${currentModelId === m.id ? 'selected' : ''}>${/* label-ok: a name of our own catalogue */ this._escape(m.displayName)}</option>`).join('')}
          </select>
        </div>

        <!-- 3. Size Preset Selection -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Size">${this.t('Mascot Display Size')}</span>
            <span class="row-desc" data-i18n="Scale footprint on the desktop (Compact 50% Default, Mini 70%, Standard 100%, or Grand PiP).">${this.t('Scale footprint on the desktop (Compact 50% Default, Mini 70%, Standard 100%, or Grand PiP).')}</span>
          </div>
          <select id="av-size" class="settings-select form-select" style="max-width:320px;">
            ${AvatarSettingsPanel.AVATAR_SIZES.map(s => `<option value="${escapeHtml(s.id)}" ${currentSizeId === s.id ? 'selected' : ''}>${/* label-ok: a name of our own catalogue */ this._escape(s.name)}</option>`).join('')}
          </select>
        </div>

        <!-- 4. Color Theme Selection -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Theme">${this.t('Masterpiece Color Theme')}</span>
            <span class="row-desc" data-i18n="Choose from 12 curated themes including Cosmic Pearl and Final For Default.">${this.t('Choose from 12 curated themes including Cosmic Pearl and Final For Default.')}</span>
          </div>
          <select id="av-theme" class="settings-select form-select" style="max-width:320px;">
            ${AvatarSettingsPanel.AVATAR_THEMES.map(t => `<option value="${escapeHtml(t.id)}" ${currentThemeId === t.id ? 'selected' : ''}>${/* label-ok: a name of our own catalogue */ this._escape(t.name)}</option>`).join('')}
          </select>
        </div>

        <!-- 5. Geometric Pattern Selection -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Pattern">${this.t('Geometric Shell Pattern')}</span>
            <span class="row-desc" data-i18n="Apply racing stripes, equator, hex matrix, continents, or clean minimalist shell.">${this.t('Apply racing stripes, equator, hex matrix, continents, or clean minimalist shell.')}</span>
          </div>
          <select id="av-pattern" class="settings-select form-select" style="max-width:320px;">
            ${AvatarSettingsPanel.AVATAR_PATTERNS.map(p => `<option value="${escapeHtml(p.id)}" ${currentPatternId === p.id ? 'selected' : ''}>${/* label-ok: a name of our own catalogue */ this._escape(p.name)}</option>`).join('')}
          </select>
        </div>

        <!-- 6. Voice Selection -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Voice">${this.t('Speech Voice')}</span>
            <span class="row-desc" data-i18n="Voice the avatar speaks with when answering questions and conversing.">${this.t("Voice the avatar speaks with when answering questions and conversing.")}</span>
          </div>
          <select id="av-voice" class="settings-select form-select" style="max-width:320px;">
            ${AvatarSettingsPanel.VOICES.map(v => `<option value="${escapeHtml(v)}" ${(avatar.voice || AvatarSettingsPanel.VOICES[0]) === v ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('')}
          </select>
        </div>

        <!-- 7. Autonomous Wander Toggle -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Wander on its own">${this.t('Wander on its own')}</span>
            <span class="row-desc" data-i18n="Let the mascot hover and explore desktop spots when idle.">${this.t('Let the mascot hover and explore desktop spots when idle.')}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="av-wander" ${avatar.wanderEnabled === true ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <!-- 8. Sound Effects Toggle -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Sound effects">${this.t('Kinematic Sound Effects')}</span>
            <span class="row-desc" data-i18n="Audio cues for thruster surges, gestures, and spawn portals.">${this.t('Audio cues for thruster surges, gestures, and spawn portals.')}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="av-sound" ${avatar.soundEnabled ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <!-- 9. Speech Bubble Toggle -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Speech bubble">${this.t('Holographic Speech Bubble')}</span>
            <span class="row-desc" data-i18n="Show floating text bubble above the mascot head when speaking.">${this.t('Show floating text bubble above the mascot head when speaking.')}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="av-bubble" ${avatar.bubbleEnabled === true ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <!-- 9b. The Assistant acts out its turn through the avatar -->
        <div class="settings-row">
          <div class="row-info" style="display:flex;flex-direction:column;">
            <span class="row-label" data-i18n="Let the Assistant animate the avatar">${this.t('Let the Assistant animate the avatar')}</span>
            <span class="row-desc" data-i18n="The avatar shows what the Assistant is doing: thinking, working, asking, done.">${this.t('The avatar shows what the Assistant is doing: thinking, working, asking, done.')}</span>
          </div>
          <label class="settings-switch">
            <input type="checkbox" id="av-assistant-animates" ${avatar.assistantAnimates !== false ? 'checked' : ''}>
            <span></span>
          </label>
        </div>

        <!-- 10. Interactive Animation & Motion Playground -->
        <div style="margin-top:24px;border-top:1px solid var(--os-border-color, rgba(255,255,255,0.12));padding-top:18px;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
            <h4 style="margin:0;font-size:calc(var(--os-text-base) * 1.036);color:var(--os-accent, var(--bs-primary));display:flex;align-items:center;gap:6px;">
              <i class="bi bi-play-circle-fill"></i>
              <span>${this.t('Motion & Expression Playground')}</span>
            </h4>
            <span style="font-size:var(--os-text-2xs);opacity:0.6;">${this.t('Live Realtime Preview')}</span>
          </div>
          <p class="settings-help" style="margin-bottom:14px;">${this.t('Test 20+ dynamic skeletal motions, facial mood blendshapes, and lipsync speech on your active desktop mascot.')}</p>

          <!-- Facial Expressions Bar -->
          <div style="margin-bottom:16px;">
            <div style="font-size:calc(var(--os-text-base) * 0.821);font-weight:600;text-transform:uppercase;letter-spacing:0.04em;opacity:0.75;margin-bottom:6px;">${this.t('Facial Emotions')}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${EMOTION_PRESETS.map(e => `
                <button type="button" class="btn av-emotion-badge" data-emotion="${e.id}" style="font-size:var(--os-text-xs);display:flex;align-items:center;gap:6px;background:color-mix(in srgb, var(--os-text-primary) 6%, transparent);border:1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);border-radius:var(--os-radius-lg);padding:4px 12px;color:inherit;cursor:pointer;transition:all var(--os-motion-duration-fast);">
                  <i class="bi ${e.icon}" style="color:${e.color};font-size:var(--os-text-sm);"></i>
                  <span>${/* label-ok: our own names of the expressions */ e.name}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <!-- Dynamic Motions Segmented Bar -->
          <div style="margin-bottom:16px;">
            <div style="font-size:calc(var(--os-text-base) * 0.821);font-weight:600;text-transform:uppercase;letter-spacing:0.04em;opacity:0.75;margin-bottom:6px;">${this.t('Dynamic Motions')}</div>
            
            <!-- Segmented Pill Tabs -->
            <div style="display:flex;gap:4px;padding:3px;background:color-mix(in srgb, var(--os-scrim-color) 25%, transparent);border-radius:var(--os-radius-sm);margin-bottom:10px;overflow-x:auto;width:fit-content;max-width:100%;">
              ${Object.entries(ANIMATION_CATEGORIES).map(([catKey, cat]) => `
                <button type="button" class="btn av-cat-pill ${this.activeCategory === catKey ? 'active' : ''}" data-cat="${escapeHtml(catKey)}" style="font-size:var(--os-text-xs);padding:4px 12px;border-radius:var(--os-radius-sm);border:none;color:${this.activeCategory === catKey ? '#fff' : 'rgba(255,255,255,0.7)'};background:${this.activeCategory === catKey ? 'var(--os-accent, #38bdf8)' : 'transparent'};cursor:pointer;display:flex;align-items:center;gap:5px;white-space:nowrap;transition:background var(--os-motion-duration-fast);">
                  <i class="bi ${escapeHtml(cat.icon)}"></i>
                  <span>${/* label-ok: our own names of the groups */ escapeHtml(cat.name)}</span>
                </button>
              `).join('')}
            </div>

            <!-- Motion Action Grid -->
            <div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(170px, 1fr));gap:8px;">
              ${currentCategoryItems.map(item => `
                <button type="button" class="btn av-motion-card" data-gesture="${escapeHtml(item.id)}" style="font-size:var(--os-text-xs);text-align: start;display:flex;align-items:center;gap:8px;padding:8px 10px;background:color-mix(in srgb, var(--os-text-primary) 5%, transparent);border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);border-radius:var(--os-radius-sm);color:inherit;cursor:pointer;transition:all var(--os-motion-duration-fast);overflow:hidden;">
                  <i class="bi bi-play-circle-fill" style="color:var(--os-accent, #38bdf8);font-size:var(--os-text-sm);flex:none;"></i>
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${/* label-ok: our own names of the motions */ escapeHtml(item.name)}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <!-- Live Speech & LipSync Box -->
          <div style="margin-top:16px;">
            <div style="font-size:calc(var(--os-text-base) * 0.821);font-weight:600;text-transform:uppercase;letter-spacing:0.04em;opacity:0.75;margin-bottom:6px;">${this.t('Live Speech Test')}</div>
            <div style="display:flex;gap:8px;max-width:520px;">
              <input type="text" id="av-speech-input" class="form-control form-control-sm" placeholder="Type words for the mascot to speak..." data-i18n-placeholder="Type words for the mascot to speak..." value="Greetings! I am your AppMageOS companion." style="background:color-mix(in srgb, var(--os-text-primary) 6%, transparent);border:1px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);color:inherit;border-radius:var(--os-radius-sm);padding:6px 10px;">
              <button type="button" id="av-speak-btn" class="btn btn-sm btn-primary" style="white-space:nowrap;padding:6px 14px;border-radius:var(--os-radius-sm);display:flex;align-items:center;gap:6px;">
                <i class="bi bi-megaphone"></i>
                <span>${this.t('Speak')}</span>
              </button>
            </div>
          </div>
        </div>

        <p class="settings-help" style="margin-top:18px;" data-i18n="Use the Apply button at the top to save changes on this page.">${this.t('Use the Apply button at the top to save changes on this page.')}</p>
      </div>
    `;

    // Live preview event triggers on select change (saving tells every surface)
    root.querySelector('#av-theme')?.addEventListener('change', (e) => {
      this._savePatch({ themeId: e.target.value });
    });
    root.querySelector('#av-pattern')?.addEventListener('change', (e) => {
      this._savePatch({ patternId: e.target.value });
    });
    root.querySelector('#av-size')?.addEventListener('change', (e) => {
      this._savePatch({ sizeId: e.target.value });
    });
    root.querySelector('#av-model')?.addEventListener('change', (e) => {
      this._savePatch({ modelId: e.target.value });
    });

    // Category Tabs
    root.querySelectorAll('.av-cat-pill').forEach(tab => {
      tab.addEventListener('click', () => {
        this.activeCategory = tab.dataset.cat;
        this._render(shell, container);
      });
    });

    // Motion Action Cards (dispatches cross-window via AiAgentRpc.controlAvatar)
    root.querySelectorAll('.av-motion-card').forEach(btn => {
      btn.addEventListener('click', async () => {
        const gesture = btn.dataset.gesture;
        if (!gesture) return;
        await this._perform({ action: 'gesture', gesture }, btn);
      });
    });

    // Emotion Badges (dispatches cross-window via AiAgentRpc.controlAvatar)
    root.querySelectorAll('.av-emotion-badge').forEach(btn => {
      btn.addEventListener('click', async () => {
        const emotion = btn.dataset.emotion;
        if (!emotion) return;
        await this._perform({ action: 'emotion', emotion }, btn);
      });
    });

    // Speech Trigger (dispatches cross-window via AiAgentRpc.controlAvatar)
    const speechInput = root.querySelector('#av-speech-input');
    const speakButton = root.querySelector('#av-speak-btn');
    speakButton?.addEventListener('click', async () => {
      const text = speechInput?.value?.trim();
      if (text) await this._perform({ action: 'speak', text }, speakButton);
    });

    this._root = root;
    container.appendChild(root);
  }

  /** Shows a motion, an expression or a spoken line on the desktop's avatar. */
  _perform(params, button) {
    return attempt(this.shell, this.t("The avatar didn't get this. Try again in a moment."), () => this.shell.rpc('AiAgentRpc.controlAvatar', params), { button });
  }

  /** Only what was chosen: the store keeps the rest of the avatar and of the Assistant as they are. */
  async _store(shell, avatar) {
    await shell.rpc('AiAgentRpc.saveAgentSettings', { settings: { avatar } });
    this._aiSettings = { ...this._aiSettings, avatar: { ...(this._aiSettings?.avatar || {}), ...avatar } };
  }

  async _savePatch(patch) {
    try {
      await this._store(this.shell, patch);
    } catch (error) {
      this.shell.log?.warn?.('Avatar setting not saved', { error: error?.message });
      this.shell.showStatus?.(notSavedText(error, (key, params) => this.t(key, params)), 'error');
    }
  }

  async save(shell) {
    const root = this._root;
    if (!root) return { success: true };
    await this._store(shell, {
      enabled: root.querySelector('#av-enabled')?.checked,
      modelId: root.querySelector('#av-model')?.value,
      sizeId: root.querySelector('#av-size')?.value,
      themeId: root.querySelector('#av-theme')?.value,
      patternId: root.querySelector('#av-pattern')?.value,
      voice: root.querySelector('#av-voice')?.value,
      wanderEnabled: root.querySelector('#av-wander')?.checked,
      soundEnabled: root.querySelector('#av-sound')?.checked,
      bubbleEnabled: root.querySelector('#av-bubble')?.checked,
      assistantAnimates: root.querySelector('#av-assistant-animates')?.checked,
    });
    return { success: true };
  }

  _escape(value) { return escapeHtml(value); }
}
