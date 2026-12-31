// Settings → Assistant → "Voice on this computer": the switch, whether the next conversation uses
// it (and if not, why), and which of the voices in the image speaks.
import { ACCORDION_PAGE_STYLE } from "./settingsAccordion.js";

export const LOCAL_VOICE_STATES = Object.freeze({
  checking: "Checking whether this computer is fast enough. This takes a few seconds.",
  ready: "Ready. Your next conversation uses the voice on this computer.",
  stopped: "It stopped during your last conversation. The next one uses the online voice.",
  slow: "This computer is too slow for it. Conversations use the online voice.",
  language: "This works in English only for now. Conversations use the online voice.",
  memory: "Not enough free memory right now. Conversations use the online voice.",
  "sign-in": "Sign in to your AppMage Account to use it.",
  waiting: "The check starts when the computer is less busy. Until then conversations use the online voice.",
});

/** The four groups of the list; a name is never translated. */
const GROUPS = Object.freeze([
  ["american", "female", "American, female"],
  ["american", "male", "American, male"],
  ["british", "female", "British, female"],
  ["british", "male", "British, male"],
]);

const MODEL = Object.freeze({ provider: "local-ai-engine", modelId: "phonon-31m-en" });

export class LocalVoiceSection {
  constructor({ t, escape }) {
    this.t = t;
    this.escape = escape;
    this.voices = [];
    this.state = { offered: false, state: "unavailable" };
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  html(agent = {}) {
    const t = this.t;
    const on = agent.localSpeechEnabled === true;
    this.voice = agent.localSpeechVoice || "zoey";
    return `
      <div class="settings-accordion-page">
      <style>${ACCORDION_PAGE_STYLE}</style>
      <div class="settings-accordion-group" data-section="local-voice" id="aia-local-voice" hidden>
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-pc-display"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Voice on this computer">${t('Voice on this computer')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Talk to the Assistant without sending your voice to the internet">${t('Talk to the Assistant without sending your voice to the internet')}</span>
            </div>
          </div>
          <div class="settings-accordion-actions">
            <label class="settings-switch" title="${t('Voice on this computer')}">
              <input type="checkbox" id="aia-local-voice-enabled" aria-label="${t('Voice on this computer')}" ${on ? 'checked' : ''}>
              <span></span>
            </label>
            <i class="bi bi-chevron-down settings-accordion-chevron"></i>
          </div>
        </div>
        <div class="settings-accordion-body">
          <p class="aa-intro" data-i18n="Your voice is understood and answered on this computer. What you say still goes to your AI model as text.">${t('Your voice is understood and answered on this computer. What you say still goes to your AI model as text.')}</p>
          <p class="aa-status" id="aia-local-voice-state" role="status" hidden></p>
          <div class="settings-row">
            <div class="aa-text">
              <span class="row-label" data-i18n="Voice">${t('Voice')}</span>
              <span class="row-desc" data-i18n="The voice the Assistant speaks with on this computer.">${t('The voice the Assistant speaks with on this computer.')}</span>
              <span class="row-desc err" id="aia-local-voice-problem" role="status" hidden></span>
            </div>
            <div class="aa-controls">
              <select id="aia-local-voice-name" class="settings-select form-select" style="max-width:280px;" aria-label="${t('Voice')}" ${on ? '' : 'disabled'}></select>
              <button type="button" id="aia-local-voice-sample" class="settings-btn settings-btn-secondary" ${on ? '' : 'disabled'}><i class="bi bi-play-fill" aria-hidden="true"></i><span>${t('Listen')}</span></button>
            </div>
          </div>
        </div>
      </div>
      </div>`;
  }

  async bind(root, rpc, socket = null) {
    this.root = root;
    this.rpc = rpc;
    const toggle = root.querySelector('#aia-local-voice-enabled');
    toggle?.addEventListener('change', () => {
      if (!toggle.checked) this.stopSample();
      this._showControls(toggle.checked);
      // The real answer arrives with the event after the choice is saved.
      this._showState(toggle.checked ? null : "off");
    });
    root.querySelector('#aia-local-voice-name')?.addEventListener('change', () => this.stopSample());
    root.querySelector('#aia-local-voice-sample')?.addEventListener('click', () => (this._turn ? this.stopSample() : this.playSample()));
    this.socket = socket;
    this._onState = () => this.refresh();
    socket?.on?.("local-voice-state-changed", this._onState);
    await this.refresh();
  }

  async refresh() {
    try {
      const state = await this.rpc('AiAgentRpc.getLocalVoiceState', {});
      if (!this.root) return;
      this.state = state || this.state;
      if (this.state.offered && !this.voices.length) {
        this.voices = await this.rpc('VoiceSelectorRpc.getVoices', { filters: MODEL }) || [];
        if (!this.root) return;
        this._fillVoices();
      }
    } catch (error) {
      this.log.warn("The state of the voice on this computer could not be read", { error: error?.message });
      return;
    }
    this.root.querySelector('#aia-local-voice').hidden = !this.state.offered;
    this._showState(this.state.state);
  }

  _fillVoices() {
    const select = this.root.querySelector('#aia-local-voice-name');
    select.innerHTML = GROUPS.map(([accent, gender, label]) => {
      const options = this.voices.filter((v) => v.accent === accent && v.gender === gender)
        .map((v) => `<option value="${this.escape(v.voiceId)}" ${v.voiceId === this.voice ? 'selected' : ''} data-i18n-skip>${this.escape(v.name)}</option>`).join('');
      return options ? `<optgroup label="${this.escape(this.t(label))}">${options}</optgroup>` : '';
    }).join('');
  }

  _showControls(on) {
    for (const id of ['#aia-local-voice-name', '#aia-local-voice-sample']) this.root.querySelector(id).disabled = !on;
  }

  _showState(state) {
    const line = this.root.querySelector('#aia-local-voice-state');
    const text = LOCAL_VOICE_STATES[state];
    line.hidden = !text;
    line.textContent = text ? this.t(text) : '';
  }

  _showProblem(text) {
    const line = this.root?.querySelector('#aia-local-voice-problem');
    if (!line) return;
    line.hidden = !text;
    line.textContent = text;
  }

  async playSample() {
    const turn = this._turn = {};
    this._showProblem('');
    this._showSampleButton("loading");
    try {
      const sample = await this.rpc('VoiceSelectorRpc.getVoiceSample', { ...MODEL, voiceId: this.root.querySelector('#aia-local-voice-name').value });
      if (this._turn !== turn) return;
      if (!sample?.audioBase64) throw new Error("The sample is empty");
      this.audio = new Audio(`data:${sample.mimeType || 'audio/wav'};base64,${sample.audioBase64}`);
      this.audio.onended = () => this.stopSample();
      this.audio.onerror = () => this._sampleFailed(turn);
      await this.audio.play();
      if (this._turn === turn) this._showSampleButton("playing");
    } catch (error) {
      this._sampleFailed(turn, error);
    }
  }

  _sampleFailed(turn, error = null) {
    if (this._turn !== turn) return;
    this.stopSample();
    this.log.warn("The voice sample could not be played", { error: error?.message });
    this._showProblem(this.t('The sample could not be played.'));
  }

  stopSample() {
    this._turn = null;
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
    }
    this._showProblem('');
    this._showSampleButton("idle");
  }

  /** idle, loading (the sample is being made) or playing; a press stops the last two. */
  _showSampleButton(state) {
    const button = this.root?.querySelector('#aia-local-voice-sample');
    if (!button) return;
    if (state === "loading") button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    button.querySelector('i').className = `bi ${{ idle: 'bi-play-fill', loading: 'bi-arrow-repeat spin', playing: 'bi-stop-fill' }[state]}`;
    button.querySelector('span').textContent = this.t(state === "idle" ? 'Listen' : 'Stop');
  }

  /** What is saved; nothing while the section is not offered, so the stored choice stays. */
  read(root) {
    if (!this.state.offered) return {};
    return {
      localSpeechEnabled: root.querySelector('#aia-local-voice-enabled').checked,
      localSpeechVoice: root.querySelector('#aia-local-voice-name').value || this.voice,
    };
  }

  destroy() {
    this.stopSample();
    this.socket?.off?.("local-voice-state-changed", this._onState);
    this.root = null;
  }
}
