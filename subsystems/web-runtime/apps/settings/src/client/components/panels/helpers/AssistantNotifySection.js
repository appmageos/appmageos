// Settings → Assistant → "Notifications and background work".
//
// Where the Assistant's approvals, questions, results and messages reach you (the notification
// router's settings), and the work it is doing or has paused, with why. Work keeps running when
// its window closes and resumes after a restart or the next login.

const KINDS = [
  { id: "approval", label: "Approvals", desc: "Actions waiting for your OK." },
  { id: "question", label: "Questions", desc: "When the Assistant needs an answer to go on." },
  { id: "result", label: "Results", desc: "Your own longer requests, when they finish." },
  { id: "message", label: "Messages", desc: "Background work, schedules and watches reporting back." },
];
const CHANNEL_LABELS = { desktop: "Desktop notification", phone: "Phone app", whatsapp: "WhatsApp", call: "Phone call" };

export class AssistantNotifySection {
  constructor({ t, escape }) {
    this.t = t;
    this.escape = escape;
    this.channels = ["desktop"];
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  html(agent = {}) {
    const notify = agent.notify || {};
    const minutes = (sec, fallback) => Math.round((Number(sec) || fallback) / 60);
    const t = this.t;
    return `
      <div class="settings-accordion-group" data-section="assistant-notify">
        <div class="settings-accordion-header">
          <div class="settings-accordion-title-wrap">
            <div class="settings-accordion-icon"><i class="bi bi-bell"></i></div>
            <div class="settings-accordion-info">
              <h4 class="settings-accordion-title" data-i18n="Notifications and background work">${t('Notifications and background work')}</h4>
              <span class="settings-accordion-subtitle" data-i18n="Where the Assistant reaches you, and what it is working on">${t('Where the Assistant reaches you, and what it is working on')}</span>
            </div>
          </div>
        </div>
        <div class="settings-accordion-body">
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Quiet while I'm in the conversation">${t("Quiet while I'm in the conversation")}</span>
              <span class="row-desc" data-i18n="Nothing is sent elsewhere while the Assistant shows that conversation and you are using it. If you leave before answering, it follows you.">${t('Nothing is sent elsewhere while the Assistant shows that conversation and you are using it. If you leave before answering, it follows you.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-notify-skip-viewing" ${notify.skipWhileViewing !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Urgent requests break through focus modes">${t('Urgent requests break through focus modes')}</span>
              <span class="row-desc" data-i18n="An urgent approval or question still reaches you during a focus mode or quiet hours. Others wait in the notification center.">${t('An urgent approval or question still reaches you during a focus mode or quiet hours. Others wait in the notification center.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-notify-urgent-breaks" ${notify.urgentBreaksThrough !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Keep them for when you unlock">${t('Keep them for when you unlock')}</span>
              <span class="row-desc" data-i18n="While the screen is locked, desktop notifications from the Assistant wait and appear when you unlock, with a summary of what waited.">${t('While the screen is locked, desktop notifications from the Assistant wait and appear when you unlock, with a summary of what waited.')}</span>
            </div>
            <label class="settings-switch">
              <input type="checkbox" id="aia-notify-hold-locked" ${notify.holdWhileLocked !== false ? 'checked' : ''}>
              <span></span>
            </label>
          </div>
          <div class="settings-row">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Try the next channel after (minutes)">${t('Try the next channel after (minutes)')}</span>
              <span class="row-desc" data-i18n="If nobody answers, the Assistant tries your next channel: normal, then urgent.">${t('If nobody answers, the Assistant tries your next channel: normal, then urgent.')}</span>
            </div>
            <div style="display:flex;gap:8px;">
              <input type="number" id="aia-notify-escalate-normal" class="settings-input theme-input" style="max-width:90px;" min="1" max="1440" step="1" value="${minutes(notify.escalateAfterSec?.normal, 900)}" aria-label="${t('Normal')}">
              <input type="number" id="aia-notify-escalate-urgent" class="settings-input theme-input" style="max-width:90px;" min="1" max="1440" step="1" value="${minutes(notify.escalateAfterSec?.urgent, 120)}" aria-label="${t('Urgent')}">
            </div>
          </div>
          ${KINDS.map((kind) => `
          <div class="settings-row" data-notify-kind="${kind.id}">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="${kind.label}">${t(kind.label)}</span>
              <span class="row-desc" data-i18n="${kind.desc}">${t(kind.desc)}</span>
            </div>
            <div class="aia-notify-channels" style="display:flex;flex-direction:column;gap:4px;">
              ${this._channelBoxes(kind.id, notify.channels?.[kind.id])}
            </div>
          </div>`).join('')}
          <div class="settings-row settings-row-stack">
            <div class="row-info" style="display:flex;flex-direction:column;">
              <span class="row-label" data-i18n="Work in progress">${t('Work in progress')}</span>
              <span class="row-desc" data-i18n="Running and paused Assistant work. Closing its window never stops it; it resumes after a restart or your next login. Only Stop ends it.">${t('Running and paused Assistant work. Closing its window never stops it; it resumes after a restart or your next login. Only Stop ends it.')}</span>
            </div>
            <div id="aia-jobs" class="aia-jobs" aria-live="polite"></div>
            <button type="button" class="btn btn-sm btn-outline-secondary" id="aia-jobs-refresh"><i class="bi bi-arrow-clockwise"></i> ${t('Refresh')}</button>
          </div>
        </div>
      </div>`;
  }

  _channelBoxes(kind, selected) {
    const on = new Set(Array.isArray(selected) ? selected : ["desktop"]);
    // A channel chosen elsewhere (by the Assistant) has its box too: one without a box would be lost at the next save.
    return [...new Set([...this.channels, ...on])].map((id) => `
      <label class="form-check" style="margin:0;">
        <input type="checkbox" class="form-check-input" data-notify-channel="${this.escape(id)}" ${on.has(id) ? 'checked' : ''}>
        <span>${this.escape(CHANNEL_LABELS[id] ? this.t(CHANNEL_LABELS[id]) : id)}</span>
      </label>`).join('');
  }

  bind(root, rpc) {
    this.root = root;
    this.rpc = rpc;
    root.querySelector('#aia-jobs-refresh')?.addEventListener('click', () => this.loadJobs());
    this.loadJobs();
  }

  async loadJobs() {
    const box = this.root?.querySelector('#aia-jobs');
    if (!box) return;
    let jobs;
    try { jobs = await this.rpc('AiAgentRpc.listJobs', {}); } catch (error) {
      this.log.warn('Could not list Assistant work', { error: error?.message });
      box.textContent = this.t('Could not load the Assistant’s work.');
      return;
    }
    const rows = [
      ...(jobs?.agents || []).map((a) => ({ name: a.name, status: a.status, why: a.reason || a.progress?.text || '' })),
      ...(jobs?.workflowRuns || []).map((r) => ({ name: r.workflowName || r.workflowId || r.runId, status: r.status, why: r.waiting?.reason || r.error || '' })),
      ...(jobs?.waitingForYou || []).map((w) => ({ name: this.t(w.kind === 'approval' ? 'Waiting for your approval' : 'Waiting for you'), status: w.state, why: '' })),
    ];
    box.innerHTML = rows.length
      ? `<ul class="list-unstyled" style="margin:0;">${rows.map((r) => `<li><strong data-i18n-skip>${this.escape(r.name)}</strong> · ${this.escape(this.t(r.status || ''))}${r.why ? ` — ${this.escape(r.why)}` : ''}</li>`).join('')}</ul>`
      : this.escape(this.t('Nothing running or paused.'));
  }

  /** The notify settings shown, for saving. */
  read(root) {
    const seconds = (id, fallback) => Math.max(1, Math.min(1440, Number(root.querySelector(id)?.value) || fallback)) * 60;
    const channels = {};
    for (const kind of KINDS) {
      const row = root.querySelector(`[data-notify-kind="${kind.id}"]`);
      if (!row) continue;
      channels[kind.id] = [...row.querySelectorAll('[data-notify-channel]')].filter((box) => box.checked).map((box) => box.getAttribute('data-notify-channel'));
    }
    return {
      skipWhileViewing: root.querySelector('#aia-notify-skip-viewing')?.checked !== false,
      urgentBreaksThrough: root.querySelector('#aia-notify-urgent-breaks')?.checked !== false,
      holdWhileLocked: root.querySelector('#aia-notify-hold-locked')?.checked !== false,
      escalateAfterSec: { normal: seconds('#aia-notify-escalate-normal', 15), urgent: seconds('#aia-notify-escalate-urgent', 2) },
      channels,
    };
  }
}
