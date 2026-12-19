/**
 * Settings → AI → Agent panel (admin-only).
 *
 * Provides comprehensive configuration for the system-wide AI assistant,
 * desktop mascot companion, realtime voice engine, standard STT/TTS,
 * semantic vector embeddings, image synthesis, and video generation.
 *
 * Features:
 * - Accordion-based subsystem sections with individual enable/disable toggles.
 * - Strict category filtering ensuring embedding models and voices never appear in LLM dropdowns.
 * - Provider-specific cost-effective default models.
 * - Live provider API key status validation and deep links.
 * - Permission profiles and the auto-mode reviewer model.
 * - Every model is chosen with the shared OsModelPicker: models grouped by the account
 *   they run on, each with the thinking levels it supports. Picks are written where the OS reads
 *   them: routing.<activity> (with the route's thinking level), backgroundModel, autoReviewer and
 *   the image/video fields. A choice of the person's own always beats Auto / the shipped default.
 */
import { PermissionProfilesEditor, PERMISSION_EDITOR_CSS } from "./helpers/PermissionProfilesEditor.js";
import { AssistantNotifySection } from "./helpers/AssistantNotifySection.js";
import { OsModelPicker } from "@appmage/app-sdk/model-picker";

/** The readiness action buttons (same words as the Assistant's own card). */
const READINESS_ACTION_LABELS = Object.freeze({
  "account-sign-in": "Sign in to your AppMage Account",
  "network-settings": "Open network settings",
  "network-sign-in": "Sign in to this network",
  retry: "Try again",
});

/** The activities Settings picks a model for, each read from AiAgentRpc.listModelChoices. */
export const MODEL_CHOICE_ACTIVITIES = ["chat", "avatar", "stt", "stt-realtime", "tts", "tts-streaming", "embeddings", "image_generation", "video_generation"];
const BACKGROUND_LEVELS = ["low", "medium", "high"];
const SHIPPED_BACKGROUND = { provider: "gemini", model: "gemini-4-hydrogen" };

export default class AiAgentSettingsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("AiAgentSettingsPanel") : (window.Logger ? new window.Logger("AiAgentSettingsPanel") : console));
  }

  static id = 'ai-agent';
  static label = 'AI Agent';
  static icon = 'bi bi-robot';
  static position = 210;
  static adminOnly = false;
  static immediate = false;

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  /** Accounts refused for billing (out of credit, spending cap), or AppMage Cloud busy because its
   * own provider refused ("Busy right now", model-account-health SERVICE_BUSY: never "credit"):
   * shown with the reason, and that the Assistant uses another working account meanwhile. */
  _renderAccountHealth() {
    const out = (this._backends || []).filter(b => b.health === 'unavailable' && b.unavailableReason);
    if (!out.length) return '';
    const rows = out.map(b => `<div class="aia-account-health-row"><strong>${this._escape(this._providerName(b.provider || b.providerId) || b.name)}</strong>: ${this._escape(this.t(b.unavailableReason))}</div>`).join('');
    return `
      <div class="aia-account-health" role="status" style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:flex-start; gap:8px; margin-bottom:14px;">
        <i class="bi bi-credit-card-2-front text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
        <div style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">
          ${rows}
          <div>${out.every(b => b.unavailableReason === 'AI allowance used up')
            ? this.t('The Assistant uses another working account until the allowance is back.')
            : out.some(b => b.unavailableReason !== 'Busy right now')
            ? this.t('The Assistant uses another working account until this one has credit again. It is tried again every 15 minutes.')
            // A 5xx hiccup is skipped for a minute only (model-account-health OUTAGE_COOLDOWN_MS).
            : out.every(b => Number(b.unavailableUntil) - Date.now() <= 2 * 60 * 1000)
              ? this.t('The Assistant uses another working account meanwhile. It is tried again in a minute.')
              : this.t('The Assistant uses another working account meanwhile. It is tried again every 15 minutes.')}</div>
        </div>
      </div>`;
  }

  /**
   * first-run spec §3: the Assistant's readiness sentence and its one action, the same
   * words the Assistant shows and speaks (AssistantReadiness.message). Hidden when ready.
   */
  _renderReadiness() {
    const r = this._readiness;
    if (!r || typeof r.reason !== 'string' || r.reason === 'ready') return '';
    const sentence = r.message || (r.reason === 'local-only' ? 'The Assistant is using the on-device model only.' : null);
    if (!sentence) return '';
    const label = READINESS_ACTION_LABELS[r.action];
    return `
      <div class="aia-readiness" role="status" data-reason="${this._escape(r.reason)}" style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
        <i class="bi bi-${r.reason === 'offline' || r.reason === 'captive-portal' ? 'wifi-off' : 'info-circle'} text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
        <span class="aia-readiness-text" style="font-size:var(--os-text-xs); color:var(--os-text-secondary); flex:1;">${this._escape(this.t(sentence))}</span>
        ${label ? `<button type="button" class="settings-btn settings-btn-secondary aia-readiness-action" data-action="${this._escape(r.action)}" style="font-size:var(--os-text-2xs); padding:4px 10px; flex-shrink:0;">${this._escape(this.t(label))}</button>` : ''}
      </div>`;
  }

  /** Runs a readiness action: inside Settings for accounts/network, the browser for a captive portal. */
  async _runReadinessAction(shell, action) {
    if (action === 'retry') {
      this._readiness = await shell.rpc('AiAgentRpc.getReadiness', { fresh: true }).catch(() => this._readiness);
      this._refreshReadiness();
      return;
    }
    if (action === 'network-sign-in' && this._readiness?.captivePortalUrl) {
      await shell.rpc('DesktopAppRegistryRpc.openUrl', { url: this._readiness.captivePortalUrl }).catch((error) => this.log.warn('captive portal not opened', { error: error?.message }));
      return;
    }
    const tab = action === 'account-sign-in' ? 'appmage-account' : 'network';
    if (typeof shell?.openPanel === 'function') shell.openPanel(tab);
    else (shell?.el?.querySelector?.(`[data-tab="${tab}"]`) || document.querySelector(`[data-tab="${tab}"]`))?.click();
  }

  /** Re-draws only the readiness card (pushed assistant-readiness-changed, or Try again). */
  _refreshReadiness() {
    const slot = this._root?.querySelector?.('.aia-readiness-slot');
    if (slot) slot.innerHTML = this._renderReadiness();
  }

  /** AppMage Cloud: AI through the AppMage Account -- its plan, the models it allows
   * here with their pool weight, and how much of this month's AI allowance is used. */
  _renderAppMageCloud() {
    const cloud = (this._backends || []).find(b => b.providerId === 'appmage-cloud' && b.cloud)?.cloud;
    if (!cloud) return '';
    const pool = cloud.pool || {};
    const used = Number(pool.used) || 0;
    const free = Number(pool.free) || 0;
    const percent = free > 0 ? Math.min(100, Math.round((used / free) * 100)) : 0;
    const models = (cloud.models || []).map(m => `${this._escape(m.id)} (${this._escape(String(m.weight))}×)`).join(', ');
    // Voice through the router (Deepgram): minutes of listening and 1k characters of speech.
    const counts = (part) => (part?.models?.length && part.pool ? { used: Number(part.pool.used) || 0, free: Number(part.pool.free) || 0 } : null);
    const stt = counts(cloud.voice?.stt);
    const tts = counts(cloud.voice?.tts);
    const voice = [
      stt ? this.t('{used} of {free} listening minutes used', stt) : '',
      tts ? this.t('{used} of {free} speech units (1,000 characters) used', tts) : '',
    ].filter(Boolean).map(text => this._escape(text)).join(' · ');
    return `
      <div class="aia-appmage-cloud" role="group" aria-label="${this._escape(this.t('AppMage Cloud'))}" style="padding:10px 14px; background:var(--os-surface-1); border:1px solid var(--os-border-color); border-radius:var(--os-radius-sm); margin-bottom:14px;">
        <div style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm);">
          <i class="bi bi-cloud-check" aria-hidden="true"></i>
          <strong>${this._escape(this.t('AppMage Cloud'))}</strong>
          ${cloud.plan ? `<span class="text-muted">${this._escape(this.t('{plan} plan', { plan: cloud.plan }))}</span>` : ''}
        </div>
        ${free > 0 ? `
          <div style="font-size:var(--os-text-xs); color:var(--os-text-secondary); margin-top:6px;">${this._escape(this.t('{used} of {free} AI units used this month', { used, free }))}</div>
          <div role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="${this._escape(this.t('AI allowance used'))}" style="height:6px; background:var(--os-surface-2); border-radius:3px; margin-top:6px; overflow:hidden;">
            <div style="width:${percent}%; height:100%; background:var(--os-accent);"></div>
          </div>` : ''}
        ${this._renderCloudWindows(cloud.windows)}
        ${this._renderCloudUsage(cloud.usage)}
        ${models ? `<div style="font-size:var(--os-text-xs); color:var(--os-text-secondary); margin-top:6px;">${this._escape(this.t('Models in your plan:'))} ${models}<div>${this._escape(this.t('A unit is about 1,000 tokens; larger models use more units.'))}</div></div>` : ''}
        ${voice ? `<div style="font-size:var(--os-text-xs); color:var(--os-text-secondary); margin-top:6px;">${voice}</div>` : ''}
      </div>`;
  }

  /**
   * The plan's AI windows (5 hours, week, month; AppMageCloudBackend `cloud.windows`): how much
   * of each is used and when it resets. The portal gives no reset time for the monthly pool yet.
   */
  _renderCloudWindows(windows) {
    if (!Array.isArray(windows) || !windows.length) return '';
    const label = { '5h': this.t('This 5-hour window'), '7d': this.t('This week'), month: this.t('This month') };
    const rows = windows.filter((w) => label[w.id]).map((w) => {
      const when = this._formatReset(w.id, w.resetsAt);
      const resets = when ? (w.id === '5h' ? this.t('Resets at {time}', { time: when }) : this.t('Resets on {day}', { day: when })) : '';
      return `<li class="aia-cloud-window" data-window="${this._escape(w.id)}" style="display:flex; flex-direction:column; gap:3px;">
          <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;"><span>${this._escape(label[w.id])}</span><span>${this._escape(this.t('{percent}% used', { percent: w.percent }))}${resets ? ` · ${this._escape(resets)}` : ''}</span></div>
          <div role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Number(w.percent) || 0}" aria-label="${this._escape(label[w.id])}" style="height:4px; background:var(--os-surface-2); border-radius:2px; overflow:hidden;">
            <div style="width:${Math.min(100, Number(w.percent) || 0)}%; height:100%; background:${w.percent >= 80 ? 'var(--os-warning)' : 'var(--os-accent)'};"></div>
          </div>
        </li>`;
    }).join('');
    return `<ul class="aia-cloud-windows" role="group" aria-label="${this._escape(this.t('AI usage'))}" style="list-style:none; margin:8px 0 0; padding:0; display:flex; flex-direction:column; gap:8px; font-size:var(--os-text-xs); color:var(--os-text-secondary);">${rows}</ul>`;
  }

  /** A reset time in the person's language: "14:00" (today) or "Tue 01:30" for 5 hours, "Monday 21 December" otherwise. */
  _formatReset(windowId, resetsAt) {
    const at = Date.parse(resetsAt || '');
    if (!Number.isFinite(at)) return '';
    const locale = (typeof document !== 'undefined' && document.documentElement?.lang) || undefined;
    try {
      if (windowId === '5h') {
        const today = new Date().toDateString() === new Date(at).toDateString();
        return new Intl.DateTimeFormat(locale, today ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
      }
      return new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(at);
    } catch {
      return new Date(at).toLocaleString();
    }
  }

  /**
   * The three ways the Assistant can get its AI, side by side: AppMage Cloud
   * (easiest), an AI account of one's own, and the on-device model, honestly; all real choices. Signing in is offered when signed out; the on-device column only
   * opens Settings › AI Models (a download is the person's own step there).
   */
  _renderAiChoice() {
    const signedIn = (this._backends || []).some((b) => b.providerId === 'appmage-cloud');
    const column = (icon, title, lines, action) => `
      <div class="aia-ai-choice-option" style="flex:1 1 220px; min-width:0; padding:10px 12px; background:var(--os-surface-1); border:1px solid var(--os-border-color); border-radius:var(--os-radius-sm); display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm);"><i class="bi ${icon}" aria-hidden="true"></i><strong>${this._escape(title)}</strong></div>
        <ul style="margin:0; padding-inline-start:18px; font-size:var(--os-text-xs); color:var(--os-text-secondary); line-height:1.5;">${lines.map((line) => `<li>${this._escape(line)}</li>`).join('')}</ul>
        ${action}
      </div>`;
    const button = (action, label) => `<button type="button" class="settings-btn settings-btn-secondary aia-ai-choice-action" data-action="${action}" style="font-size:var(--os-text-2xs); padding:4px 10px; align-self:flex-start; margin-block-start:auto;">${this._escape(label)}</button>`;
    return `
      <div class="aia-ai-choice" role="group" aria-label="${this._escape(this.t('How the Assistant gets its AI'))}" style="display:flex; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
        ${column('bi-cloud-check', this.t('AppMage Cloud'), [this.t('Easiest: voice and chat, free to start'), this.t('Fast and fully capable'), this.t('Free includes voice and chat, with an hourly and weekly limit.')], signedIn ? '' : button('account-sign-in', this.t('Sign in to your AppMage Account')))}
        ${column('bi-key', this.t('Your own AI account'), [this.t('Bring your own key: Anthropic, Google Gemini, OpenAI, Deepgram and more.'), this.t('Voice with your own Deepgram account')], button('own-account', this.t('Add an AI account')))}
        ${column('bi-cpu', this.t('On-device'), [this.t('Voice not recommended yet: still being improved'), this.t('Slower, lower quality'), this.t('Large download first'), this.t('Private, and works offline')], button('ai-models', this.t('Open AI Models')))}
      </div>`;
  }

  /** AI usage per person this period (the pool is shared by the account): the person's own, and
   * for the account admin everyone's, most first. Units are pool units; percent is of the pool. */
  _renderCloudUsage(usage) {
    if (!usage?.me) return '';
    const percent = (p) => Math.round((Number(p.ofPool ?? p.share) || 0) * 100);
    const voice = (p) => [
      p.listeningMinutes > 0 ? this.t('{minutes} min listening', { minutes: p.listeningMinutes }) : '',
      p.speechCharacters > 0 ? this.t('{characters} characters spoken', { characters: p.speechCharacters }) : '',
    ].filter(Boolean).join(' · ');
    const small = 'font-size:var(--os-text-xs); color:var(--os-text-secondary);';
    const mine = voice(usage.me);
    const me = `<div class="aia-cloud-usage-me" style="${small} margin-top:6px;">${this._escape(this.t('Your usage this month: {units} units ({percent}% of the pool)', { units: usage.me.units, percent: percent(usage.me) }))}${mine ? ` · ${this._escape(mine)}` : ''}</div>`;
    const people = Array.isArray(usage.people) && usage.people.length > 1 ? usage.people : null;
    if (!people) return me;
    const rows = people.map((p) => {
      const extra = voice(p);
      return `<li style="display:flex; justify-content:space-between; gap:8px;"><span>${this._escape(p.name)}${p.me ? ` (${this._escape(this.t('You'))})` : ''}</span>`
        + `<span>${this._escape(this.t('{units} units · {percent}%', { units: p.units, percent: percent(p) }))}${extra ? ` · ${this._escape(extra)}` : ''}</span></li>`;
    }).join('');
    return `${me}
      <div class="aia-cloud-usage-people" role="group" aria-label="${this._escape(this.t('Usage per person'))}" style="${small} margin-top:6px;">
        <div style="font-weight:600;">${this._escape(this.t('Usage per person'))}</div>
        <ul style="list-style:none; margin:2px 0 0; padding:0;">${rows}</ul>
      </div>`;
  }

  async render(shell, container) {
    this.shell = shell;
    const [agent, backends, capabilities, toolStatus, modelsConfig, voiceCaps, localModels] = await Promise.all([
      shell.rpc('AiAgentRpc.getAgentSettings').catch(() => ({})),
      shell.rpc('AiAgentRpc.listBackends').catch(() => []),
      shell.rpc('AiAgentRpc.getSystemCapabilities').catch(() => ({})),
      shell.rpc('AiAgentRpc.getToolStatus').catch(() => null),
      shell.rpc('AiAgentRpc.listModels').catch(() => ({ providers: {}, models: [] })),
      shell.rpc('AiAgentRpc.getVoiceCapabilities').catch(() => ({})),
      // Real per-model `kind` (llm/stt/tts/embed) for on-device models -- the static
      // _modelsConfig catalog below only ever listed cloud-provider models, so a local
      // model id never had a catalog entry to match against and got silently excluded
      // from every dropdown (real bug, caught live 2026-09-14: "Primary Assistant Model"
      // showed "No compatible models available" despite a healthy, downloaded local LLM).
      shell.rpc('LocalModelsRpc.list').catch(() => ({ models: [], defaultSet: {} })),
    ]);
    // Whether the Assistant can answer now, and what to do if not (AssistantReadiness).
    this._readiness = await shell.rpc('AiAgentRpc.getReadiness').catch(() => null);
    // The pickers' choices, grouped by account (server ModelChoices), one list per activity.
    const choices = await Promise.all(MODEL_CHOICE_ACTIVITIES.map((activity) => shell.rpc('AiAgentRpc.listModelChoices', { activity })
      .catch((error) => { this.log.warn('model choices failed to load', { activity, error: error?.message }); return null; })));
    this._choices = Object.fromEntries(MODEL_CHOICE_ACTIVITIES.map((activity, i) => [activity, choices[i] || { activity, groups: [], auto: null }]));
    this._backends = backends || [];
    this._capabilities = capabilities || {};
    this._modelsConfig = modelsConfig || { providers: {}, models: [] };
    this._voiceCaps = voiceCaps || {};
    this._toolStatus = toolStatus;
    this._localModels = localModels?.models || [];
    this._localDefaultSet = localModels?.defaultSet || {};

    // Determine configured providers strictly from usable AIBackendManager backends
    const activeProviders = new Set(
      this._backends
        .filter(b => b.health !== 'paused' && b.health !== 'offline' && b.health !== 'failed')
        .map(b => b.provider)
    );
    this._providers = Object.keys(this._modelsConfig.providers || {});
    this._keyStatuses = Object.fromEntries(
      this._providers.map(p => [p, { configured: activeProviders.has(p) }])
    );

    await this._render(shell, container, agent || {});
  }

  _computeVoiceProviders(agent) {
    const configured = this._providers.filter(p => this._keyStatuses[p]?.configured);
    
    // Realtime streaming engine: strictly requires realtime streaming capability (Deepgram)
    this._realtimeProvider = (configured.includes('deepgram') && (this._voiceCaps['deepgram']?.realtime ?? true))
      ? 'deepgram'
      : (configured.find(p => this._voiceCaps[p]?.realtime) || null);

    // Standard STT for audio recording transcription
    this._sttProvider = (configured.includes('openai') && (this._voiceCaps['openai']?.stt ?? true))
      ? 'openai'
      : (configured.includes('gemini') && (this._voiceCaps['gemini']?.stt ?? true)
        ? 'gemini'
        : (configured.includes('deepgram') && (this._voiceCaps['deepgram']?.stt ?? true)
          ? 'deepgram'
          : (configured.find(p => this._voiceCaps[p]?.stt) || null)));

    // Standard TTS for message playback
    this._ttsProvider = (configured.includes('openai') && (this._voiceCaps['openai']?.tts ?? true))
      ? 'openai'
      : (configured.includes('gemini') && (this._voiceCaps['gemini']?.tts ?? true)
        ? 'gemini'
        : (configured.includes('deepgram') && (this._voiceCaps['deepgram']?.tts ?? true)
          ? 'deepgram'
          : (configured.find(p => this._voiceCaps[p]?.tts) || null)));
  }

  _providerName(providerId) {
    if (providerId === 'local-ai-engine') return 'Local AI (on-device)';
    return this._modelsConfig.providers?.[providerId]?.name || providerId;
  }

  /** A provider counts as "active" for badge/status display if it's a configured cloud key
   * (this._keyStatuses) OR a healthy backend of any other kind -- local-ai-engine, a CLI
   * runtime, etc. Real bug fixed here (caught live 2026-09-14 via screenshot): the badge next
   * to "Primary Assistant & Reasoning (LLM)" showed "None" even with a healthy, downloaded
   * local model, because it only ever checked `_keyStatuses` (cloud-key presence) -- local-ai-
   * engine was never a "provider" in that static config to begin with. */
  /** The explicit "steer users toward cloud" label (2026-09-14, product direction): the reason
   * text already carries the specific recommended upgrade (Gemini 3.8 Flash / Deepgram, see
   * AIBackendManager._computeQualityWarnings' own comment) -- this just renders it as a small,
   * non-actionable hint under the relevant select whenever the CURRENTLY RESOLVED backend for
   * that activity is minimal-tier (i.e. the on-device fallback is what's actually in use, not a
   * cloud account). Never lists the unconfigured cloud model as a selectable option itself (kept
   * consistent with "only show what's actually usable" in the dropdown) -- this is purely an
   * informational label sharing the exact same text the Agent app's own in-thread quality note
   * already shows, so the two surfaces never say different things. */
  _qualityHintHtml(activity) {
    const warning = (this._capabilities?.qualityWarnings || []).find((w) => w.activity === activity);
    if (!warning) return '';
    return `<div class="text-muted" style="font-size:var(--os-text-2xs);margin-top:4px;"><i class="bi bi-info-circle"></i> ${this._escape(warning.reason)}</div>`;
  }

  _isProviderActive(providerId) {
    if (!providerId || providerId === 'none') return false;
    if (this._keyStatuses[providerId]?.configured) return true;
    return this._backends.some(b => (b.providerId === providerId || b.provider === providerId) && b.health === 'healthy');
  }

  _voiceOptionsForModel(modelId, selectedVoice) {
    const model = (this._modelsConfig.models || []).find(m => m.id === modelId);
    const providerId = model?.provider;
    const voices = model?.voices || [];

    if (voices.length > 0) {
      const fallback = voices[0].id;
      const selected = voices.some(v => v.id === selectedVoice) ? selectedVoice : fallback;
      return voices.map(v => `<option value="${v.id}" ${selected === v.id ? 'selected' : ''}>${this._escape(v.name || v.id)}</option>`).join('');
    }

    if (providerId === 'gemini') {
      const defaultVoices = [
        { id: 'Puck', name: 'Puck (Energetic, Natural)' },
        { id: 'Charon', name: 'Charon (Deep, Resonant)' },
        { id: 'Kore', name: 'Kore (Calm, Soft)' },
        { id: 'Fenrir', name: 'Fenrir (Authoritative)' },
        { id: 'Aoede', name: 'Aoede (Warm, Expressive)' }
      ];
      const fallback = defaultVoices[0].id;
      const selected = defaultVoices.some(v => v.id === selectedVoice) ? selectedVoice : fallback;
      return defaultVoices.map(v => `<option value="${v.id}" ${selected === v.id ? 'selected' : ''}>${this._escape(v.name)}</option>`).join('');
    }

    if (providerId === 'deepgram') {
      const defaultVoices = ['aura-asteria-en', 'aura-luna-en', 'aura-stella-en', 'aura-athena-en', 'aura-hera-en', 'aura-orion-en', 'aura-arcas-en', 'aura-perseus-en', 'aura-angus-en', 'aura-orpheus-en', 'aura-helios-en', 'aura-zeus-en'];
      const fallback = defaultVoices[0];
      const selected = defaultVoices.includes(selectedVoice) ? selectedVoice : fallback;
      return defaultVoices.map(v => `<option value="${v}" ${selected === v ? 'selected' : ''}>${v}</option>`).join('');
    }

    if (providerId === 'openai') {
      const defaultVoices = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer', 'coral', 'sage'];
      const fallback = defaultVoices[0];
      const selected = defaultVoices.includes(selectedVoice) ? selectedVoice : fallback;
      return defaultVoices.map(v => `<option value="${v}" ${selected === v ? 'selected' : ''}>${v}</option>`).join('');
    }

    if (providerId === 'elevenlabs') {
      const defaultVoices = ['Rachel', 'Domi', 'Bella', 'Antoni', 'Arnold', 'Adam'];
      const fallback = defaultVoices[0];
      const selected = defaultVoices.includes(selectedVoice) ? selectedVoice : fallback;
      return defaultVoices.map(v => `<option value="${v}" ${selected === v ? 'selected' : ''}>${v}</option>`).join('');
    }

    return `<option value="" disabled selected>${this.t("Default Voice")}</option>`;
  }

  /** The full, deduplicated candidate model list for one activity type -- static cloud catalog
   * entries (gated on a configured provider key) plus real on-device models (gated on a
   * healthy local backend actually offering that model). Used both to render a dropdown
   * (which sections can be enabled) and to validate/resolve the "currently active" model for that
   * activity, so the two can never drift out of sync the way they used to (the read-side
   * validation lists used to be cloud-only, hand-duplicated, and never saw local models at
   * all -- exactly the bug that made "Primary Assistant Model" show nothing on a local-only
   * machine even after the dropdown itself was fixed to list them). */
  _matchingModelsFor(typeFilter, { realtimeOnly = false, streamingOnly = false } = {}) {
    const allCatalogModels = this._modelsConfig.models || [];
    let matchingModels = allCatalogModels.filter(m => {
      if (typeFilter === 'chat') {
        if (m.type !== 'chat' && m.type !== undefined) return false;
        // Never allow embeddings or voice names in chat dropdown
        if (m.id.includes('embedding') || m.id === 'Puck' || m.type === 'embeddings' || m.type === 'tts' || m.type === 'stt') return false;
        return true;
      }
      if (typeFilter === 'stt') {
        if (m.type !== 'stt') return false;
        if (realtimeOnly) return Boolean(m.realtime || m.capabilities?.streaming);
        return true;
      }
      if (typeFilter === 'tts') {
        if (m.type !== 'tts') return false;
        if (streamingOnly || realtimeOnly) return Boolean(m.realtime || m.capabilities?.streaming || m.streaming || m.latency);
        return true;
      }
      if (typeFilter === 'embeddings') {
        return m.type === 'embeddings' || m.id.includes('embedding');
      }
      if (typeFilter === 'image_generation') {
        return m.type === 'image_generation';
      }
      if (typeFilter === 'video_generation') {
        return m.type === 'video_generation';
      }
      return m.type === typeFilter;
    }).filter(m => this._keyStatuses[m.provider]?.configured);

    // Dynamic local (on-device) models -- real bug fixed here (caught live, 2026-09-14): this
    // used to only run for typeFilter === 'chat', AND used to require a match in `allCatalogModels`
    // (the STATIC CLOUD model catalog) to accept an entry, so on-device models -- which never
    // have a cloud-catalog entry at all -- were silently excluded from every dropdown ("No
    // compatible models available" even with a healthy, downloaded local LLM). Now driven by
    // `this._localModels` (real per-model `kind` from LocalModelsRpc.list(), llm/stt/tts/embed),
    // so every activity's dropdown -- not just chat -- picks up on-device models correctly.
    const LOCAL_KIND_FOR_TYPE = { chat: 'llm', stt: 'stt', tts: 'tts', embeddings: 'embed' };
    const wantedLocalKind = LOCAL_KIND_FOR_TYPE[typeFilter];
    if (wantedLocalKind) {
      for (const backend of this._backends) {
        if ((backend.health !== 'healthy' && backend.health !== 'unavailable') || !Array.isArray(backend.models)) continue; // out of credit: still the person's choice
        if (typeFilter === 'stt' && realtimeOnly && !backend.capabilities?.includes('stt-realtime')) continue;
        if (typeFilter === 'tts' && (streamingOnly || realtimeOnly) && !backend.capabilities?.includes('tts-streaming')) continue;
        for (const lm of (this._localModels || [])) {
          if (lm.kind !== wantedLocalKind) continue;
          if (!backend.models.includes(lm.id)) continue;
          if (matchingModels.some(m => m.id === lm.id)) continue;
          matchingModels.push({ id: lm.id, name: lm.id, provider: backend.providerId || backend.provider || 'local', type: typeFilter });
        }
      }
    }

    return matchingModels;
  }

  /**
   * What each model picker starts with. `key` -> { activity (its listModelChoices list),
   * value (the person's own choice, else null = Auto/default), picker options }. A route keeps its
   * account (backendId) and thinking level; older saves that named only a provider still show the
   * model (the picker finds its account by model id).
   */
  _modelPickerInputs(agent = {}) {
    const route = (activity) => {
      const routed = agent.routing?.[activity];
      return routed?.mode === 'fixed' && routed.model ? { backendId: routed.backendId || null, model: routed.model, thinkingLevel: routed.thinkingLevel || 'default' } : null;
    };
    const background = agent.backgroundModel === undefined ? SHIPPED_BACKGROUND : agent.backgroundModel;
    // The shipped background default nobody chose shows as "Recommended" (AppMage Cloud's strong
    // model once signed in, else Gemini 4 Hydrogen); null is "Same as the conversation's model".
    const shipped = Boolean(background) && !background.chosen && !background.backendId
      && background.provider === SHIPPED_BACKGROUND.provider && background.model === SHIPPED_BACKGROUND.model;
    const same = { id: 'same', label: "Same as the conversation's model" };
    const auto = { label: 'Auto' };
    const flat = (model) => (model ? { backendId: null, model } : null);
    return {
      chat: { activity: 'chat', value: route('chat'), defaultOption: auto, label: 'Primary Assistant Model' },
      avatar: { activity: 'avatar', value: route('avatar'), defaultOption: auto, label: 'Companion LLM Model' },
      background: {
        activity: 'chat', label: 'Background work model', allowedLevels: BACKGROUND_LEVELS, preferredLevel: 'medium', noAuto: true,
        defaultOption: { label: 'Recommended', note: 'A strong model: AppMage Cloud when signed in, else Gemini 4 Hydrogen' },
        extras: [same],
        value: !background ? { extra: 'same' } : shipped ? null : { backendId: background.backendId || null, model: background.model, thinkingLevel: background.thinkingLevel || 'medium' },
      },
      reviewer: { activity: 'chat', label: 'Auto mode reviewer', allowedLevels: [], noAuto: true, defaultOption: { label: "Same as the conversation's model" }, value: agent.autoReviewer?.model ? { backendId: agent.autoReviewer.backendId || null, model: agent.autoReviewer.model } : null },
      'stt-realtime': { activity: 'stt-realtime', value: route('stt-realtime'), defaultOption: auto, label: 'Realtime speech recognition' },
      'tts-streaming': { activity: 'tts-streaming', value: route('tts-streaming'), defaultOption: auto, label: 'Realtime speech voice model' },
      stt: { activity: 'stt', value: route('stt'), defaultOption: auto, label: 'Speech recognition model' },
      tts: { activity: 'tts', value: route('tts'), defaultOption: auto, label: 'Speech model' },
      embeddings: { activity: 'embeddings', value: route('embeddings'), defaultOption: auto, label: 'Embeddings model' },
      image: { activity: 'image_generation', value: flat(agent.imageGenModel), defaultOption: auto, label: 'Image generation model', noAuto: true },
      video: { activity: 'video_generation', value: flat(agent.videoGenModel), defaultOption: auto, label: 'Video generation model', noAuto: true },
    };
  }

  /** The picker content for one key: its account groups and, for routes, what Auto resolves to. */
  _pickerData(key) {
    const spec = this._pickerInputs?.[key];
    const choices = this._choices?.[spec?.activity] || { groups: [], auto: null };
    const autoGroup = choices.auto ? (choices.groups || []).find((g) => g.id === choices.auto.backendId) : null;
    // A machine with only an on-device model: Auto is the fallback, not a recommendation.
    // Auto picks the on-device model only while no cloud account can answer. It says
    // what it uses now and what changes that: signing in, or AppMage Cloud being reachable again
    // (it never moves to AppMage Cloud by itself while signed out).
    const signedIn = (this._backends || []).some((b) => b.providerId === 'appmage-cloud');
    const localAuto = signedIn ? "Auto: on-device while AppMage Cloud can't be reached" : 'Auto: on-device until you sign in or add an AI account';
    const defaultOption = spec?.defaultOption && autoGroup?.local && !spec.noAuto ? { label: localAuto } : spec?.defaultOption;
    return { groups: choices.groups || [], auto: spec?.noAuto ? null : (choices.auto || null), value: spec?.value ?? null, defaultOption };
  }

  /** The model a picker shows now: the choice, else what Auto resolves to (TTS voices follow it). */
  _shownModelOf(key) {
    const live = this._pickers?.[key]?.getValue?.();
    if (live?.model) return live.model;
    const data = this._pickerData(key);
    return data.value?.model || data.auto?.model || null;
  }

  /** The provider of the model a picker shows now (the section badge). */
  _shownProviderOf(key) {
    const data = this._pickerData(key);
    const value = this._pickers?.[key]?.getValue?.() ?? data.value;
    const ref = value?.model ? value : data.auto;
    if (!ref?.model) return null;
    const group = data.groups.find((g) => g.id === ref.backendId) || data.groups.find((g) => g.models.some((m) => m.id === ref.model));
    return value?.providerId || group?.providerId || (this._modelsConfig.models || []).find((m) => m.id === ref.model)?.provider || null;
  }

  /** True when a voice picker's choice is an on-device account. */
  _onDeviceVoicePicked(key, value) {
    if (!value?.model) return false;
    const groups = this._pickerData(key).groups || [];
    const group = groups.find((g) => g.id === value.backendId) || groups.find((g) => g.models?.some((m) => m.id === value.model));
    return Boolean(group?.local);
  }

  /** The on-device voice note, the first time it is picked on this computer. */
  _showOnDeviceVoiceNote(root) {
    const KEY = 'appmage.settings.onDeviceVoiceNoteShown';
    let shown = false;
    try { shown = window.localStorage?.getItem(KEY) === '1'; } catch { /* no storage: show it */ }
    if (shown) return false;
    const note = root.querySelector('#aia-ondevice-voice-note');
    if (note) note.hidden = false;
    try { window.localStorage?.setItem(KEY, '1'); } catch { /* shown this time only */ }
    return true;
  }

  /** Builds every picker into its host (`#aia-...`), disabled where the section can't run. */
  _mountModelPickers(root, disabled = {}, onChange = () => {}) {
    for (const picker of Object.values(this._pickers || {})) picker.destroy();
    this._pickers = {};
    const hosts = { chat: '#aia-model', avatar: '#aia-avatar-model', background: '#aia-background-model', reviewer: '#aia-auto-reviewer', 'stt-realtime': '#aia-realtime-stt-model', 'tts-streaming': '#aia-realtime-tts-model', stt: '#aia-stt-model', tts: '#aia-tts-model', embeddings: '#aia-embeddings-model', image: '#aia-image-gen-model', video: '#aia-video-gen-model' };
    for (const [key, selector] of Object.entries(hosts)) {
      const host = root.querySelector(selector);
      const spec = this._pickerInputs?.[key];
      if (!host || !spec) continue;
      const data = this._pickerData(key);
      const picker = new OsModelPicker({
        display: 'field',
        label: spec.label,
        defaultOption: data.defaultOption,
        extras: spec.extras || [],
        allowedLevels: spec.allowedLevels || null,
        preferredLevel: spec.preferredLevel || 'default',
        t: (k, vars) => this.t(k, vars),
        onChange: (value) => onChange(key, value),
      });
      picker.mount(host);
      picker.setData({ groups: data.groups, auto: data.auto, value: data.value });
      picker.setDisabled(Boolean(disabled[key]) || (!data.groups.length && !data.value));
      this._pickers[key] = picker;
    }
  }

  /** A routing entry from a picker's choice: fixed to that account and model (with its thinking
   * level where the model has levels), or auto. */
  static routingEntryFor(value) {
    if (!value?.model) return { mode: 'auto', backendId: null, model: null };
    return { mode: 'fixed', backendId: value.backendId || value.providerId || null, model: value.model, ...(value.thinkingLevel && value.thinkingLevel !== 'default' ? { thinkingLevel: value.thinkingLevel } : {}) };
  }

  /** backgroundModel from its picker: Recommended keeps the shipped default, "Same as the
   * conversation" is null, a model is the person's own choice (chosen: it beats AppMage Cloud). */
  static backgroundModelFor(value, previous) {
    if (value?.extra === 'same') return null;
    if (!value?.model) {
      const kept = previous && !previous.chosen && !previous.backendId ? previous : null;
      return { ...SHIPPED_BACKGROUND, thinkingLevel: kept?.thinkingLevel || 'medium' };
    }
    const provider = value.providerId;
    if (!provider) return previous ?? null;
    return { provider, model: value.model, thinkingLevel: value.thinkingLevel && value.thinkingLevel !== 'default' ? value.thinkingLevel : 'default', ...(value.backendId ? { backendId: value.backendId } : {}), chosen: true };
  }

  async _render(shell, container, agent) {
    this.notifySection = new AssistantNotifySection({ t: (key, params) => this.t(key, params), escape: (value) => this._escape(value) });
    container.innerHTML = '';
    this._wakeWordConfig = structuredClone(agent.wakeWord || {});
    this._agentBackground = agent.backgroundModel === undefined ? undefined : structuredClone(agent.backgroundModel);
    this._avatarSettings = structuredClone(agent.avatar || {});
    this._computeVoiceProviders(agent);

    const canEnable = Boolean(
      this._capabilities?.assistantAvailable ||
      this._backends.some(b => b.health === 'healthy' && b.capabilities?.includes('chat'))
    );

    // Which model an activity actually uses comes from `agent.routing[activity]` (mode "fixed" ->
    // that exact account and model; "auto"/unset -> the OS picks: AppMage Cloud once signed in,
    // else the default account, else on-device), never from the old flat agent.model/... fields
    // (resolveBackend() never read them; real bug, caught live 2026-09-14). Each picker shows the
    // route's own choice, or "Auto — <what it resolves to now>" from the server (listModelChoices).
    this._pickerInputs = this._modelPickerInputs(agent);
    const activeProvider = this._shownProviderOf('chat') || 'none';
    const activeAvatarProvider = this._shownProviderOf('avatar') || 'none';
    const activeRealtimeTtsModel = this._shownModelOf('tts-streaming');
    const activeTtsModel = this._shownModelOf('tts');

    // What each section can enable (also counts on-device models, see _matchingModelsFor).
    const configuredChatModels = this._matchingModelsFor('chat');
    const configuredRealtimeSttModels = this._matchingModelsFor('stt', { realtimeOnly: true });
    const configuredRealtimeTtsModels = this._matchingModelsFor('tts', { streamingOnly: true });
    const configuredSttModels = this._matchingModelsFor('stt');
    const configuredTtsModels = this._matchingModelsFor('tts');
    const configuredEmbeddingModels = this._matchingModelsFor('embeddings');
    const configuredImageModels = (this._modelsConfig.models || [])
      .filter(m => m.type === 'image_generation' && this._keyStatuses[m.provider]?.configured);
    const configuredVideoModels = (this._modelsConfig.models || [])
      .filter(m => m.type === 'video_generation' && this._keyStatuses[m.provider]?.configured);

    const canEnableChat = Boolean(
      this._capabilities?.assistantAvailable ||
      configuredChatModels.length > 0 ||
      this._backends.some(b => b.health === 'healthy' && b.capabilities?.includes('chat'))
    );
    const canEnableAvatar = canEnableChat;
    const canEnableRealtimeVoice = configuredRealtimeSttModels.length > 0 || configuredRealtimeTtsModels.length > 0;
    const canEnableStandardVoice = configuredSttModels.length > 0 || configuredTtsModels.length > 0;
    const canEnableEmbeddings = configuredEmbeddingModels.length > 0;
    const canEnableImageGen = configuredImageModels.length > 0;
    const canEnableVideoGen = configuredVideoModels.length > 0;

    const isPrimaryEnabled = agent.enabled !== false && canEnableChat;
    const isAvatarEnabled = agent.avatar?.enabled !== false && canEnableAvatar;
    const isVoiceModeEnabled = Boolean(agent.voiceModeEnabled) && canEnableRealtimeVoice;
    const isStandardVoiceEnabled = agent.standardVoiceEnabled !== false && canEnableStandardVoice;
    const isEmbeddingsEnabled = agent.embeddingsEnabled !== false && canEnableEmbeddings;
    const isImageGenEnabled = agent.imageGenEnabled !== false && canEnableImageGen;
    const isVideoGenEnabled = Boolean(agent.videoGenEnabled) && canEnableVideoGen;

    const wakeConfig = agent.wakeWord || {
      enabled: false,
      modelId: "sherpa-kws-en-v1",
      routes: { assistant: { enabled: true }, avatar: { enabled: false } },
    };
    const isWakeWordEnabled = Boolean(wakeConfig.enabled);
    const isWakeAssistantRoute = wakeConfig.routes?.assistant?.enabled !== false;
    const isWakeAvatarRoute = Boolean(wakeConfig.routes?.avatar?.enabled);
    const wakePhrases = wakeConfig.keywordPhrases || {
      hey_appmage: 'Hey AppMage',
      hey_assistant: 'Hey Assistant',
      hey_avatar: 'Hey Avatar',
    };

    const root = document.createElement('div');
    root.className = 'ai-agent-settings-panel';
    root.innerHTML = `
      <!-- Section 1: Primary Assistant & LLM Reasoning -->
      <div class="settings-accordion-group" data-section="primary-assistant">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-robot"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Primary Assistant & Reasoning (LLM)">${this.t('Primary Assistant & Reasoning (LLM)')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Flagship chat intelligence, reasoning, and tool automation">${this.t('Flagship chat intelligence, reasoning, and tool automation')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <span id="aia-provider-badge" class="pa-badge ${this._isProviderActive(activeProvider) ? 'pa-badge-connected' : 'pa-badge-disabled'}" style="font-size:calc(var(--os-text-base) * 0.714);">
              <span></span>${activeProvider !== 'none' ? this._providerName(activeProvider) : this.t('None')}
            </span>
            <label class="settings-switch" title="${this.t('Enable/Disable Primary Assistant')}">
              <input type="checkbox" id="aia-enabled" ${isPrimaryEnabled ? 'checked' : ''} ${!canEnableChat ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          <div class="aia-readiness-slot">${this._renderReadiness()}</div>
          ${this._renderAiChoice()}
          ${this._renderAccountHealth()}
          ${this._renderAppMageCloud()}
          ${!canEnableChat ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable the AI Assistant, please connect an AI account in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Primary Assistant Model">${this.t('Primary Assistant Model')}</span>
              <span class="row-desc" data-i18n="Which flagship LLM handles Assistant app chat conversations and tool reasoning.">${this.t('Which flagship LLM handles Assistant app chat conversations and tool reasoning.')}</span>
            </div>
            <div id="aia-model" class="aia-model-picker"></div>
            ${this._qualityHintHtml('chat')}
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Background work model">${this.t('Background work model')}</span>
              <span class="row-desc" data-i18n="Background agents do the long jobs: themes, apps, applets, widgets, experiences and videos. A strong model finishes them.">${this.t('Background agents do the long jobs: themes, apps, applets, widgets, experiences and videos. A strong model finishes them.')}</span>
            </div>
            <div id="aia-background-model" class="aia-model-picker"></div>
          </div>

          <div class="settings-row settings-row-stack">
            <div class="row-info">
              <span class="row-label">${this.t('Assistant wake phrases')}</span>
              <span class="row-desc">${this.t('Two distinct phrases may activate Assistant voice mode.')}</span>
            </div>
            <div style="display:grid;gap:8px;min-width:min(100%,320px);">
              <input id="aia-wake-phrase-appmage" class="settings-input form-control" maxlength="64" ${!isWakeWordEnabled ? 'disabled' : ''}>
              <input id="aia-wake-phrase-assistant" class="settings-input form-control" maxlength="64" ${!isWakeWordEnabled ? 'disabled' : ''}>
            </div>
          </div>

          <div class="settings-row">
            <div class="row-info">
              <span class="row-label">${this.t('Avatar wake phrase')}</span>
              <span class="row-desc">${this.t('Activates whichever Avatar is currently selected; it is independent of the Avatar display name.')}</span>
            </div>
            <input id="aia-wake-phrase-avatar" class="settings-input form-control" maxlength="64" style="max-width:320px;" ${!isWakeWordEnabled ? 'disabled' : ''}>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Display Name">${this.t('Display Name')}</span>
              <span class="row-desc" data-i18n="Name shown to users in the Agent app.">${this.t('Name shown to users in the Agent app.')}</span>
            </div>
            <input id="aia-name" class="settings-input theme-input" type="text" value="${this._escape(agent.name || 'Assistant')}" style="max-width:260px;width:100%;">
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="What the Assistant calls you">${this.t('What the Assistant calls you')}</span>
              <span class="row-desc" data-i18n="Your account name, a nickname, or no name at all (for recordings and demos).">${this.t('Your account name, a nickname, or no name at all (for recordings and demos).')}</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
              <select id="aia-address-mode" class="settings-input theme-input" style="max-width:180px;" aria-label="${this.t('What the Assistant calls you')}">
                ${[['name', 'My account name'], ['nickname', 'A nickname'], ['none', 'No name']].map(([value, label]) => `<option value="${value}" ${(agent.addressAs?.mode || 'name') === value ? 'selected' : ''}>${this.t(label)}</option>`).join('')}
              </select>
              <input id="aia-address-nickname" class="settings-input theme-input" type="text" maxlength="40" placeholder="${this.t('Nickname')}" aria-label="${this.t('Nickname')}" value="${this._escape(agent.addressAs?.nickname || '')}" style="max-width:160px;" ${(agent.addressAs?.mode || 'name') === 'nickname' ? '' : 'hidden'}>
            </div>
          </div>

          <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:8px;">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="System Prompt">${this.t('System Prompt')}</span>
              <span class="row-desc" data-i18n="Instructions the agent follows in every conversation.">${this.t('Instructions the agent follows in every conversation.')}</span>
            </div>
            <textarea id="aia-prompt" class="settings-input theme-input" rows="5" style="width:100%;min-height:120px;resize:vertical;font-family:inherit;line-height:1.5;">${this._escape(agent.systemPrompt || "You are the AppMageOS assistant: a helpful, concise AI agent running locally on the user's machine.")}</textarea>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Look up OS operations for each message">${this.t('Look up OS operations for each message')}</span>
              <span class="row-desc" data-i18n="Finds the commands, settings and guides that fit each message on this device and gives them to the Assistant, so it acts with fewer steps. Uses an on-device embedding model when one is installed.">${this.t('Finds the commands, settings and guides that fit each message on this device and gives them to the Assistant, so it acts with fewer steps. Uses an on-device embedding model when one is installed.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-context-retrieval" ${agent.contextRetrieval !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Remember across conversations">${this.t('Remember across conversations')}</span>
              <span class="row-desc" data-i18n="The Assistant recalls what you discussed in earlier conversations when it is relevant. Indexed on this device; a deleted conversation is forgotten. A permission profile or a single conversation (Don't remember) can turn it off.">${this.t("The Assistant recalls what you discussed in earlier conversations when it is relevant. Indexed on this device; a deleted conversation is forgotten. A permission profile or a single conversation (Don't remember) can turn it off.")}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-cross-memory" ${agent.crossConversationMemory !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Let the Assistant arrange windows">${this.t('Let the Assistant arrange windows')}</span>
              <span class="row-desc" data-i18n="While it works in an app, the Assistant places that app and itself side by side so you can watch the changes. It only moves windows it opened or you named, leaves alone a window you move, and puts them back when done.">${this.t('While it works in an app, the Assistant places that app and itself side by side so you can watch the changes. It only moves windows it opened or you named, leaves alone a window you move, and puts them back when done.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-arrange-windows" ${agent.arrangeWindows !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Web search and page reading">${this.t('Web search and page reading')}</span>
              <span class="row-desc" data-i18n="Lets the Assistant search the web and read pages and PDFs, citing its sources. A permission profile can turn it off for its conversations.">${this.t('Lets the Assistant search the web and read pages and PDFs, citing its sources. A permission profile can turn it off for its conversations.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-web-tools" ${agent.webTools?.enabled !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>
          <div class="settings-row settings-row-stack">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Search instance (SearXNG)">${this.t('Search instance (SearXNG)')}</span>
              <span class="row-desc" data-i18n="Leave empty to use the AppMage search service, or enter your own SearXNG address (JSON output enabled).">${this.t('Leave empty to use the AppMage search service, or enter your own SearXNG address (JSON output enabled).')}</span>
            </div>
            <input type="url" id="aia-searxng-url" class="settings-input theme-input" style="max-width:420px;width:100%;" spellcheck="false" placeholder="https://searx.example.org" value="${this._escape(agent.webTools?.searxngUrl || '')}" aria-label="${this.t('Search instance (SearXNG)')}">
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Ask for the password for every administrator command">${this.t('Ask for the password for every administrator command')}</span>
              <span class="row-desc" data-i18n="When off, your password lets the Assistant run further administrator commands your permission profile allows for 5 minutes, like sudo.">${this.t('When off, your password lets the Assistant run further administrator commands your permission profile allows for 5 minutes, like sudo.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-privileged-every-time" ${agent.privileged?.askEveryTime ? 'checked' : ''}>
              <span></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Summarize a conversation at">${this.t('Summarize a conversation at')}</span>
              <span class="row-desc" data-i18n="Earlier messages are summarized for the model at this many tokens, or earlier when the model's context is smaller (keeping the reserve below free). Your conversation history is never removed.">${this.t("Earlier messages are summarized for the model at this many tokens, or earlier when the model's context is smaller (keeping the reserve below free). Your conversation history is never removed.")}</span>
            </div>
            <input type="number" id="aia-compact-max" class="settings-input theme-input" style="max-width:140px;" min="8000" max="2000000" step="1000" value="${Number(agent.compaction?.maxTokens) || 200000}" aria-label="${this.t('Summarize a conversation at')}">
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Reserve of the model's context (%)">${this.t("Reserve of the model's context (%)")}</span>
              <span class="row-desc" data-i18n="Kept free for the reply and the next message.">${this.t('Kept free for the reply and the next message.')}</span>
            </div>
            <input type="number" id="aia-compact-reserve" class="settings-input theme-input" style="max-width:100px;" min="5" max="60" step="1" value="${Number(agent.compaction?.reservePercent) || 25}" aria-label="${this.t("Reserve of the model's context (%)")}">
          </div>
        </div>
      </div>

      <!-- Notifications and background work -->
      ${this.notifySection.html(agent)}

      <!-- Permissions -->
      <div class="settings-accordion-group" data-section="assistant-permissions">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-shield-lock"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Permissions">${this.t('Permissions')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="What the Assistant may do without asking">${this.t('What the Assistant may do without asking')}</span>
            </div>
          </div>
        </div>
        <div class="settings-accordion-body">
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Auto mode reviewer">${this.t('Auto mode reviewer')}</span>
              <span class="row-desc" data-i18n="In Auto mode this model checks each action your profile leaves open, seeing only your messages and the Assistant's actions. A fast model keeps runs quick.">${this.t("In Auto mode this model checks each action your profile leaves open, seeing only your messages and the Assistant's actions. A fast model keeps runs quick.")}</span>
            </div>
<div id="aia-auto-reviewer" class="aia-model-picker"></div>
          </div>
          <div class="settings-row settings-row-stack">
            <div class="row-info">
              <span class="row-label" data-i18n="Permission profiles">${this.t('Permission profiles')}</span>
              <span class="row-desc" data-i18n="New conversations start with the default profile; each conversation can pick another in its header.">${this.t('New conversations start with the default profile; each conversation can pick another in its header.')}</span>
            </div>
            <div id="aia-permission-profiles"></div>
          </div>
        </div>
      </div>

      <!-- Section 2: Desktop Mascot Companion (Avatar) -->
      <div class="settings-accordion-group" data-section="avatar-companion">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-person-badge"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Desktop Mascot Companion (Avatar)">${this.t('Desktop Mascot Companion (Avatar)')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Dedicated companion model for mascot live speech and gestures">${this.t('Dedicated companion model for mascot live speech and gestures')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <span id="aia-avatar-provider-badge" class="pa-badge ${this._isProviderActive(activeAvatarProvider) ? 'pa-badge-connected' : 'pa-badge-disabled'}" style="font-size:calc(var(--os-text-base) * 0.714);">
              <span></span>${activeAvatarProvider !== 'none' ? this._providerName(activeAvatarProvider) : this.t('None')}
            </span>
            <label class="settings-switch" title="${this.t('Enable/Disable Desktop Mascot')}">
              <input type="checkbox" id="aia-avatar-enabled" ${isAvatarEnabled ? 'checked' : ''} ${!canEnableAvatar ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableAvatar ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable the Desktop Mascot, please connect an AI account in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Companion LLM Model">${this.t('Companion LLM Model')}</span>
              <span class="row-desc" data-i18n="Lightweight, ultra-fast model dedicated to desktop mascot live speech and banter.">${this.t('Lightweight, ultra-fast model dedicated to desktop mascot live speech and banter.')}</span>
            </div>
            <div id="aia-avatar-model" class="aia-model-picker"></div>
          </div>
        </div>
      </div>

      <!-- Section 3: Realtime Voice & Calls -->
      <div class="settings-accordion-group" data-section="realtime-voice">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-soundwave"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Realtime Voice & Calls">${this.t('Realtime Voice & Calls')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Ultra-low latency duplex audio streaming (<200ms) for voice mode and VoIP">${this.t('Ultra-low latency duplex audio streaming (<200ms) for voice mode and VoIP')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Realtime Voice Mode')}">
              <input type="checkbox" id="aia-voice-mode-enabled" ${isVoiceModeEnabled ? 'checked' : ''} ${!canEnableRealtimeVoice ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableRealtimeVoice ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 8%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; justify-content:space-between; margin-bottom:14px; gap:12px;">
              <div style="display:flex; align-items:center; gap:8px;">
                <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
                <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("Realtime voice mode requires a low-latency speech provider (e.g. Deepgram).")}</span>
              </div>
              <button type="button" class="settings-btn settings-btn-secondary aia-link-online-accounts" style="font-size:var(--os-text-2xs); padding:4px 10px; flex-shrink:0;">${this.t("Connect Deepgram")}</button>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Realtime Speech-to-Text (STT)">${this.t('Realtime Speech-to-Text (STT)')}</span>
              <span class="row-desc" data-i18n="Low-latency streaming transcription for live duplex voice and VoIP calls.">${this.t('Low-latency streaming transcription for live duplex voice and VoIP calls.')}</span>
            </div>
            <div id="aia-realtime-stt-model" class="aia-model-picker"></div>
            ${this._qualityHintHtml('stt')}
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Realtime Streaming TTS">${this.t('Realtime Streaming TTS')}</span>
              <span class="row-desc" data-i18n="Instant streaming audio synthesis for live mascot voice and calls.">${this.t('Instant streaming audio synthesis for live mascot voice and calls.')}</span>
            </div>
            <div id="aia-realtime-tts-model" class="aia-model-picker"></div>
            ${this._qualityHintHtml('tts')}
          </div>
          <p id="aia-ondevice-voice-note" class="row-desc" role="status" data-testid="aia-ondevice-voice-note" hidden>${this.t('On-device voice is not recommended yet: it\'s still being improved.')}</p>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Realtime Voice">${this.t('Realtime Voice')}</span>
              <span class="row-desc" data-i18n="Speaker voice used during realtime voice sessions and calls.">${this.t('Speaker voice used during realtime voice sessions and calls.')}</span>
            </div>
            <select id="aia-realtime-tts-voice" class="settings-select form-select" style="max-width:280px;" ${!canEnableRealtimeVoice || configuredRealtimeTtsModels.length === 0 ? 'disabled' : ''}>
              ${this._voiceOptionsForModel(activeRealtimeTtsModel, agent.ttsStreamingVoice || agent.ttsVoice)}
            </select>
          </div>
        </div>
      </div>

      <!-- Section 4: Standard Speech Input & Read-Aloud (STT / TTS) -->
      <div class="settings-accordion-group" data-section="standard-voice">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-mic"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Standard Speech Input & Read-Aloud (STT / TTS)">${this.t('Standard Speech Input & Read-Aloud (STT / TTS)')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Microphone dictation (Whisper/Gemini) and message read-aloud playback">${this.t('Microphone dictation (Whisper/Gemini) and message read-aloud playback')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Standard Voice')}">
              <input type="checkbox" id="aia-standard-voice-enabled" ${isStandardVoiceEnabled ? 'checked' : ''} ${!canEnableStandardVoice ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableStandardVoice ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable Standard Speech Input & Read-Aloud, please connect a speech provider in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Microphone Dictation (STT)">${this.t('Microphone Dictation (STT)')}</span>
              <span class="row-desc" data-i18n="Transcribes recorded audio clips from the composer mic button into text.">${this.t('Transcribes recorded audio clips from the composer mic button into text.')}</span>
            </div>
            <div id="aia-stt-model" class="aia-model-picker"></div>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Text-to-Speech Playback (TTS)">${this.t('Text-to-Speech Playback (TTS)')}</span>
              <span class="row-desc" data-i18n="Synthesizes voice audio for 'Read aloud' action on assistant messages.">${this.t('Synthesizes voice audio for \'Read aloud\' action on assistant messages.')}</span>
            </div>
            <div id="aia-tts-model" class="aia-model-picker"></div>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Playback Voice">${this.t('Playback Voice')}</span>
              <span class="row-desc" data-i18n="Which voice the Text-to-Speech provider speaks with.">${this.t('Which voice the Text-to-Speech provider speaks with.')}</span>
            </div>
            <select id="aia-tts-voice" class="settings-select form-select" style="max-width:280px;" ${!canEnableStandardVoice || configuredTtsModels.length === 0 ? 'disabled' : ''}>
              ${this._voiceOptionsForModel(activeTtsModel, agent.ttsVoice)}
            </select>
          </div>
        </div>
      </div>

      <!-- Section 4b: OS Wake-Word & Hands-Free Activation -->
      <div class="settings-accordion-group" data-section="wakeword">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-mic-fill"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Wake-Word Detection">${this.t('Wake-Word Detection')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Local, hands-free keyword activation ('Hey Assistant') for Assistant and Mascot">${this.t('Local, hands-free keyword activation (\'Hey Assistant\') for Assistant and Mascot')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Wake-Word Detection')}">
              <input type="checkbox" id="aia-wakeword-enabled" ${isWakeWordEnabled ? 'checked' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label">${this.t('Voice activation phrases')}</span>
              <span class="row-desc">${this.t('Hey AppMage or Hey Assistant opens Assistant. Hey Avatar opens the selected Avatar.')}</span>
            </div>
            <select id="aia-wakeword-model" class="settings-select form-select" style="max-width:280px;" ${!isWakeWordEnabled ? 'disabled' : ''}>
              <option value="sherpa-kws-en-v1" selected>${this.t('AppMageOS voice triggers')}</option>
            </select>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Activate AI Assistant">${this.t('Activate AI Assistant')}</span>
              <span class="row-desc" data-i18n="Launches or focuses the Assistant in voice mode when wake word is detected.">${this.t('Launches or focuses the Assistant in voice mode when wake word is detected.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-wakeword-route-assistant" ${isWakeAssistantRoute ? 'checked' : ''} ${!isWakeWordEnabled ? 'disabled' : ''}>
              <span></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Activate Mascot Companion">${this.t('Activate Mascot Companion')}</span>
              <span class="row-desc" data-i18n="Activates 3D Avatar companion voice mode. (Requires Avatar enabled globally).">${this.t('Activates 3D Avatar companion voice mode. (Requires Avatar enabled globally).')}</span>
            </div>
            <label class="settings-switch" title="${!isAvatarEnabled ? this.t('Avatar is currently disabled in the Desktop Mascot section above.') : ''}">
              <input type="checkbox" id="aia-wakeword-route-avatar" ${isWakeAvatarRoute && isAvatarEnabled ? 'checked' : ''} ${!isWakeWordEnabled || !isAvatarEnabled ? 'disabled' : ''}>
              <span></span>
            </label>
          </div>
        </div>
      </div>

      <!-- Section 5: Vector & Semantic Embeddings (RAG) -->
      <div class="settings-accordion-group" data-section="embeddings">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-diagram-3"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Knowledge & Vector Embeddings (Semantic Search)">${this.t('Knowledge & Vector Embeddings (Semantic Search)')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Embedding models for desktop search, RAG retrieval, and file indexers">${this.t('Embedding models for desktop search, RAG retrieval, and file indexers')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Vector Embeddings')}">
              <input type="checkbox" id="aia-embeddings-enabled" ${isEmbeddingsEnabled ? 'checked' : ''} ${!canEnableEmbeddings ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableEmbeddings ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable Vector Embeddings, please connect a compatible AI provider (e.g. OpenAI, Google, Anthropic) in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Embedding Model">${this.t('Embedding Model')}</span>
              <span class="row-desc" data-i18n="Vector embeddings engine used for knowledge retrieval and semantic search.">${this.t('Vector embeddings engine used for knowledge retrieval and semantic search.')}</span>
            </div>
            <div id="aia-embeddings-model" class="aia-model-picker"></div>
          </div>
        </div>
      </div>

      <!-- Section 6: Image & Vision Generation -->
      <div class="settings-accordion-group" data-section="image-generation">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-image"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Image & Vision Generation">${this.t('Image & Vision Generation')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Photorealistic image creation and graphic synthesis (Imagen 3, DALL-E 3, Flux)">${this.t('Photorealistic image creation and graphic synthesis (Imagen 3, DALL-E 3, Flux)')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Image Generation')}">
              <input type="checkbox" id="aia-image-gen-enabled" ${isImageGenEnabled ? 'checked' : ''} ${!canEnableImageGen ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableImageGen ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable Image Generation, please connect an image synthesis provider (e.g. Google Imagen, OpenAI DALL-E, DeepSeek Flux) in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Image Synthesis Model">${this.t('Image Synthesis Model')}</span>
              <span class="row-desc" data-i18n="Model used by the Assistant when generating images, diagrams, and artwork.">${this.t('Model used by the Assistant when generating images, diagrams, and artwork.')}</span>
            </div>
            <div id="aia-image-gen-model" class="aia-model-picker"></div>
          </div>
        </div>
      </div>

      <!-- Section 7: Video & Motion Generation -->
      <div class="settings-accordion-group" data-section="video-generation">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-camera-video"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Video & Motion Generation">${this.t('Video & Motion Generation')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Cinematic video synthesis (Veo 2, Sora, Runway Gen-3)">${this.t('Cinematic video synthesis (Veo 2, Sora, Runway Gen-3)')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${this.t('Enable/Disable Video Generation')}">
              <input type="checkbox" id="aia-video-gen-enabled" ${isVideoGenEnabled ? 'checked' : ''} ${!canEnableVideoGen ? 'disabled' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          ${!canEnableVideoGen ? `
            <div style="padding:10px 14px; background:color-mix(in srgb, var(--os-warning) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 25%, transparent); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:8px; margin-bottom:14px;">
              <i class="bi bi-exclamation-triangle-fill text-warning" style="font-size:var(--os-text-base); flex-shrink:0;"></i>
              <span style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("To enable Video Generation, please connect a video synthesis provider (e.g. Google Veo, OpenAI Sora, Anthropic Runway) in")} <a href="#" class="aia-link-online-accounts" style="color:var(--os-accent, var(--bs-primary)); font-weight:600; text-decoration:underline;">${this.t("Online Accounts")}</a>.</span>
            </div>
          ` : ''}

          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Video Generation Model">${this.t('Video Generation Model')}</span>
              <span class="row-desc" data-i18n="Model used for cinematic video synthesis and animation clips.">${this.t('Model used for cinematic video synthesis and animation clips.')}</span>
            </div>
            <div id="aia-video-gen-model" class="aia-model-picker"></div>
          </div>
        </div>
      </div>

      <!-- Section 8: Tools & Permissions -->
      <div class="settings-accordion-group" data-section="tools-permissions">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-shield-check"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Tools & Permissions">${this.t('Tools & Permissions')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Read-only status. Safety boundaries for shell/file operations.">${this.t('Read-only status. Safety boundaries for shell/file operations.')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <span class="pa-badge ${this._toolStatus?.active ? 'pa-badge-connected' : 'pa-badge-disabled'}">
              <span></span>${this._toolStatus?.active ? this.t('Active in chat') : this.t('Not wired')}
            </span>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Tool-calling Execution">${this.t('Tool-calling Execution')}</span>
              <span class="row-desc" data-i18n="Whether the agent can propose shell/file actions during chat, subject to in-chat human approval.">${this.t('Whether the agent can propose shell/file actions during chat, subject to in-chat human approval.')}</span>
            </div>
            <span class="pa-badge ${this._toolStatus?.active ? 'pa-badge-connected' : 'pa-badge-disabled'}">
              <span></span>${this._toolStatus?.active ? this.t('Active in chat') : this.t('Not wired')}
            </span>
          </div>
        </div>
      </div>
    `;

    this._root = root;

    // Permission profiles save on their own, through AiAgentRpc.
    if (!document.getElementById('aia-permission-editor-css')) {
      const style = document.createElement('style');
      style.id = 'aia-permission-editor-css';
      style.textContent = PERMISSION_EDITOR_CSS;
      document.head.appendChild(style);
    }
    const profilesHost = root.querySelector('#aia-permission-profiles');
    if (profilesHost) {
      this._profilesEditor = new PermissionProfilesEditor(shell, (key, vars) => this.t(key, vars));
      this._profilesEditor.mount(profilesHost).catch(err => this.log.warn('permission profiles failed to load', { error: err?.message }));
    }

    // Accordion expand/collapse click handler
    root.querySelector('#aia-wake-phrase-appmage').value = wakePhrases.hey_appmage || 'Hey AppMage';
    root.querySelector('#aia-wake-phrase-assistant').value = wakePhrases.hey_assistant || 'Hey Assistant';
    root.querySelector('#aia-wake-phrase-avatar').value = wakePhrases.hey_avatar || 'Hey Avatar';

    root.querySelectorAll('.settings-accordion-header').forEach(header => {
      header.addEventListener('click', (e) => {
        if (e.target.closest('.settings-switch') || e.target.closest('a') || e.target.closest('button')) {
          return;
        }
        const group = header.closest('.settings-accordion-group');
        group.classList.toggle('expanded');
      });
    });

    const setBadge = (selector, providerId) => {
      const badge = root.querySelector(selector);
      if (!badge) return;
      badge.className = `pa-badge ${this._isProviderActive(providerId) ? 'pa-badge-connected' : 'pa-badge-disabled'}`;
      badge.innerHTML = `<span></span>${providerId ? this._escape(this._providerName(providerId)) : this.t('None')}`;
    };
    // One picker per model choice; badges and TTS voices follow what it shows.
    this._mountModelPickers(root, {
      chat: !canEnableChat,
      avatar: !canEnableAvatar,
      'stt-realtime': !canEnableRealtimeVoice || configuredRealtimeSttModels.length === 0,
      'tts-streaming': !canEnableRealtimeVoice || configuredRealtimeTtsModels.length === 0,
      stt: !canEnableStandardVoice || configuredSttModels.length === 0,
      tts: !canEnableStandardVoice || configuredTtsModels.length === 0,
      embeddings: !canEnableEmbeddings,
      image: !canEnableImageGen,
      video: !canEnableVideoGen,
    }, (key, value) => {
      // On-device voice is "not recommended: still being improved"; picking it
      // shows that note once (never auto-chosen: ai/voicePolicy.js on the server).
      if ((key === 'stt-realtime' || key === 'tts-streaming') && this._onDeviceVoicePicked(key, value)) this._showOnDeviceVoiceNote(root);
      if (key === 'chat') setBadge('#aia-provider-badge', this._shownProviderOf('chat'));
      if (key === 'avatar') setBadge('#aia-avatar-provider-badge', this._shownProviderOf('avatar'));
      const voiceSelect = key === 'tts' ? root.querySelector('#aia-tts-voice') : key === 'tts-streaming' ? root.querySelector('#aia-realtime-tts-voice') : null;
      if (voiceSelect) voiceSelect.innerHTML = this._voiceOptionsForModel(this._shownModelOf(key), null);
      this.shell?.changed?.(); // A model choice is saved at once
    });

    const wakeWordToggle = root.querySelector('#aia-wakeword-enabled');
    const wakeWordModelSelect = root.querySelector('#aia-wakeword-model');
    const wakeAssistantToggle = root.querySelector('#aia-wakeword-route-assistant');
    const wakeAvatarToggle = root.querySelector('#aia-wakeword-route-avatar');

    const avatarEnabledCheckbox = root.querySelector('#aia-avatar-enabled');
    const updateWakeAvatarRouteAvailability = () => {
      const enabled = Boolean(wakeWordToggle?.checked);
      if (wakeWordModelSelect) wakeWordModelSelect.disabled = !enabled;
      if (wakeAssistantToggle) wakeAssistantToggle.disabled = !enabled;
      // Live checkbox state, not the render-time `isAvatarEnabled` snapshot --
      // that const never updates after the user toggles the avatar checkbox
      // within this same panel session, so this sub-option stayed stuck
      // enabled/disabled based on whatever avatar's setting was when the
      // panel first loaded, not its current on-screen state.
      if (wakeAvatarToggle) wakeAvatarToggle.disabled = !enabled || !avatarEnabledCheckbox?.checked;
    };
    wakeWordToggle?.addEventListener('change', updateWakeAvatarRouteAvailability);
    avatarEnabledCheckbox?.addEventListener('change', updateWakeAvatarRouteAvailability);
    // The nickname box shows only when a nickname is chosen.
    const addressMode = root.querySelector('#aia-address-mode');
    addressMode?.addEventListener('change', () => {
      const nickname = root.querySelector('#aia-address-nickname');
      if (nickname) nickname.hidden = addressMode.value !== 'nickname';
      if (addressMode.value === 'nickname') nickname?.focus();
    });

    const socket = shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (socket) {
      if (this._onWakeChanged) socket.off("wake-word:state-changed", this._onWakeChanged);
      this._onWakeChanged = (data) => {
        if (data && typeof data.enabled === "boolean" && wakeWordToggle) {
          wakeWordToggle.checked = data.enabled;
          updateWakeAvatarRouteAvailability();
        }
      };
      socket.on("wake-word:state-changed", this._onWakeChanged);
      if (this._onReadinessChanged) socket.off("assistant-readiness-changed", this._onReadinessChanged);
      this._onReadinessChanged = (readiness) => {
        if (!readiness || typeof readiness.reason !== 'string') return;
        this._readiness = readiness;
        this._refreshReadiness();
      };
      socket.on("assistant-readiness-changed", this._onReadinessChanged);
    }
    root.querySelector('.aia-readiness-slot')?.addEventListener('click', (event) => {
      const button = event.target.closest?.('.aia-readiness-action');
      if (button) this._runReadinessAction(shell, button.dataset.action);
    });
    root.querySelector('.aia-ai-choice')?.addEventListener('click', (event) => {
      const button = event.target.closest?.('.aia-ai-choice-action');
      if (!button) return;
      if (button.dataset.action === 'own-account') {
        if (typeof shell?.openPanel === 'function') shell.openPanel('online-accounts', { category: 'ai_providers' });
        else (shell?.el?.querySelector?.('[data-tab="online-accounts"]') || document.querySelector('[data-tab="online-accounts"]'))?.click();
        return;
      }
      if (button.dataset.action === 'ai-models') {
        if (typeof shell?.openPanel === 'function') shell.openPanel('ai-models');
        else (shell?.el?.querySelector?.('[data-tab="ai-models"]') || document.querySelector('[data-tab="ai-models"]'))?.click();
        return;
      }
      this._runReadinessAction(shell, button.dataset.action);
    });

    const openOnlineAccounts = () => {
      if (typeof shell?.openPanel === 'function') {
        shell.openPanel('online-accounts', { category: 'ai_providers' });
      } else {
        const targetBtn = shell.el?.querySelector?.(`[data-tab="online-accounts"]`)
          || document.querySelector(`[data-tab="online-accounts"]`);
        targetBtn?.click();
      }
    };

    root.querySelectorAll('.aia-link-online-accounts').forEach(el => el.addEventListener('click', (e) => {
      e.preventDefault();
      openOnlineAccounts();
    }));
    this.notifySection.bind(root, (method, params) => shell.rpc(method, params));

    container.appendChild(root);
  }

  async save(shell) {
    const root = this._root;
    if (!root) return { success: true };

    const isEnabled = Boolean(root.querySelector('#aia-enabled')?.checked);
    const isAvatarEnabled = Boolean(root.querySelector('#aia-avatar-enabled')?.checked);
    const isVoiceModeEnabled = Boolean(root.querySelector('#aia-voice-mode-enabled')?.checked);
    const isStandardVoiceEnabled = Boolean(root.querySelector('#aia-standard-voice-enabled')?.checked);
    const isEmbeddingsEnabled = Boolean(root.querySelector('#aia-embeddings-enabled')?.checked);
    const isImageGenEnabled = Boolean(root.querySelector('#aia-image-gen-enabled')?.checked);
    const isVideoGenEnabled = Boolean(root.querySelector('#aia-video-gen-enabled')?.checked);

    // Every model comes from its picker ({ backendId, providerId, model, thinkingLevel },
    // null = Auto / the default row). Flat provider/model fields are kept for display/back-compat.
    const pick = (key) => {
      const value = this._pickers?.[key]?.getValue?.();
      if (value?.model && !value.providerId) {
        value.providerId = (this._modelsConfig.models || []).find(m => m.id === value.model)?.provider || null;
      }
      return value || null;
    };
    const chat = pick('chat');
    const avatarPick = pick('avatar');
    const stt = pick('stt');
    const tts = pick('tts');
    const sttRealtime = pick('stt-realtime');
    const ttsStreaming = pick('tts-streaming');
    const embeddings = pick('embeddings');
    const image = pick('image');
    const video = pick('video');
    const flat = (value) => ({ provider: value?.model ? (value.providerId || null) : null, model: value?.model || null });

    const isWakeWordEnabled = Boolean(root.querySelector('#aia-wakeword-enabled')?.checked);
    const wakeModelSelect = root.querySelector('#aia-wakeword-model');
    const selectedWakeModel = wakeModelSelect?.value?.trim() || 'sherpa-kws-en-v1';
    const isWakeAssistantRoute = Boolean(root.querySelector('#aia-wakeword-route-assistant')?.checked);
    const isWakeAvatarRoute = Boolean(root.querySelector('#aia-wakeword-route-avatar')?.checked);

    const existingKeywordPhrases = this._wakeWordConfig?.keywordPhrases || {
      hey_appmage: 'Hey AppMage', hey_assistant: 'Hey Assistant', hey_avatar: 'Hey Avatar',
    };
    const keywordPhrases = { ...existingKeywordPhrases };
    for (const [id, selector] of Object.entries({
      hey_appmage: '#aia-wake-phrase-appmage',
      hey_assistant: '#aia-wake-phrase-assistant',
      hey_avatar: '#aia-wake-phrase-avatar',
    })) {
      if (Object.hasOwn(existingKeywordPhrases, id)) {
        keywordPhrases[id] = root.querySelector(selector)?.value?.trim() || existingKeywordPhrases[id];
      }
    }
    const wakeWord = {
      ...(this._wakeWordConfig || {}),
      enabled: isWakeWordEnabled,
      modelId: selectedWakeModel,
      routes: {
        assistant: { enabled: isWakeAssistantRoute },
        avatar: { enabled: isWakeAvatarRoute },
      },
      keywordRoutes: { ...(this._wakeWordConfig?.keywordRoutes || {}) },
      keywordPhrases,
    };

    const avatar = {
      ...(this._avatarSettings || {}),
      enabled: isAvatarEnabled,
    };

    // What AIAgentService.converse()/AIBackendManager.resolveBackend() actually read for model
    // selection: routing.<activity>. Auto (the picker's default row) writes `mode: 'auto'` so the
    // OS keeps picking (AppMage Cloud once signed in); a model the person picked is fixed to its
    // account, with its thinking level -- the person's own choice always wins over the default.
    const routingEntry = AiAgentSettingsPanel.routingEntryFor;
    const routing = {
      chat: routingEntry(chat),
      avatar: routingEntry(avatarPick),
      stt: routingEntry(stt),
      tts: routingEntry(tts),
      'stt-realtime': routingEntry(sttRealtime),
      'tts-streaming': routingEntry(ttsStreaming),
      embeddings: routingEntry(embeddings),
    };

    const settings = {
      routing,
      enabled: isEnabled,
      provider: flat(chat).provider,
      model: flat(chat).model,
      avatarProvider: flat(avatarPick).provider,
      avatarModel: flat(avatarPick).model,
      avatar,
      name: root.querySelector('#aia-name')?.value?.trim() || 'Assistant',
      addressAs: {
        mode: root.querySelector('#aia-address-mode')?.value || 'name',
        nickname: root.querySelector('#aia-address-nickname')?.value?.trim() || '',
      },
      systemPrompt: root.querySelector('#aia-prompt')?.value,
      contextRetrieval: root.querySelector('#aia-context-retrieval')?.checked !== false,
      crossConversationMemory: root.querySelector('#aia-cross-memory')?.checked !== false,
      arrangeWindows: root.querySelector('#aia-arrange-windows')?.checked !== false,
      privileged: { askEveryTime: root.querySelector('#aia-privileged-every-time')?.checked === true },
      notify: this.notifySection ? this.notifySection.read(root) : undefined,
      compaction: {
        maxTokens: Number(root.querySelector('#aia-compact-max')?.value) || 200000,
        reservePercent: Number(root.querySelector('#aia-compact-reserve')?.value) || 25,
      },
      webTools: {
        enabled: root.querySelector('#aia-web-tools')?.checked !== false,
        searxngUrl: root.querySelector('#aia-searxng-url')?.value?.trim() || '',
      },
      backgroundModel: this._pickers?.background
        ? AiAgentSettingsPanel.backgroundModelFor(pick('background'), this._agentBackground ?? null)
        : undefined,
      autoReviewer: (() => {
        const value = pick('reviewer');
        return value?.model && value.providerId ? { provider: value.providerId, model: value.model, ...(value.backendId ? { backendId: value.backendId } : {}) } : null;
      })(),
      voiceModeEnabled: isVoiceModeEnabled,
      sttRealtimeProvider: flat(sttRealtime).provider,
      sttRealtimeModel: flat(sttRealtime).model,
      ttsStreamingProvider: flat(ttsStreaming).provider,
      ttsStreamingModel: flat(ttsStreaming).model,
      ttsStreamingVoice: root.querySelector('#aia-realtime-tts-voice')?.value || null,
      standardVoiceEnabled: isStandardVoiceEnabled,
      sttProvider: flat(stt).provider,
      sttModel: flat(stt).model,
      ttsProvider: flat(tts).provider,
      ttsModel: flat(tts).model,
      ttsVoice: root.querySelector('#aia-tts-voice')?.value || null,
      embeddingsEnabled: isEmbeddingsEnabled,
      embeddingsProvider: flat(embeddings).provider,
      embeddingsModel: flat(embeddings).model,
      imageGenEnabled: isImageGenEnabled,
      imageGenProvider: flat(image).provider,
      imageGenModel: flat(image).model,
      videoGenEnabled: isVideoGenEnabled,
      videoGenProvider: flat(video).provider,
      videoGenModel: flat(video).model,
      wakeWord,
    };

    await shell.rpc('AiAgentRpc.saveAgentSettings', { settings });
    return { success: true };
  }

  destroy() {
    for (const picker of Object.values(this._pickers || {})) picker.destroy();
    this._pickers = {};
    const socket = this.shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (socket && this._onWakeChanged) {
      socket.off("wake-word:state-changed", this._onWakeChanged);
      this._onWakeChanged = null;
    }
    if (socket && this._onReadinessChanged) {
      socket.off("assistant-readiness-changed", this._onReadinessChanged);
      this._onReadinessChanged = null;
    }
  }

  _escape(value) {
    return String(value ?? '').replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
  }
}
