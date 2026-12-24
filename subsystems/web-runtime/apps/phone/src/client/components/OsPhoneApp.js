import { OsAppShellBase, command, state, escapeHtml, fieldOwnsKey } from "@appmage/app-sdk";

const KEYS = [
  ["1", ""], ["2", "ABC"], ["3", "DEF"],
  ["4", "GHI"], ["5", "JKL"], ["6", "MNO"],
  ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"],
  ["*", ""], ["0", "+"], ["#", ""]
];

const DTMF_FREQUENCIES = {
  "1": [697, 1209], "2": [697, 1336], "3": [697, 1477],
  "4": [770, 1209], "5": [770, 1336], "6": [770, 1477],
  "7": [852, 1209], "8": [852, 1336], "9": [852, 1477],
  "*": [941, 1209], "0": [941, 1336], "#": [941, 1477],
  "A": [697, 1633], "B": [770, 1633], "C": [852, 1633], "D": [941, 1633]
};

const T9_MAP = {
  a: "2", b: "2", c: "2",
  d: "3", e: "3", f: "3",
  g: "4", h: "4", i: "4",
  j: "5", k: "5", l: "5",
  m: "6", n: "6", o: "6",
  p: "7", q: "7", r: "7", s: "7",
  t: "8", u: "8", v: "8",
  w: "9", x: "9", y: "9", z: "9"
};


// Web Audio DTMF Tone Generator
class DtmfPlayer {
  constructor() {
    this.ctx = null;
  }

  _init() {
    if (!this.ctx && typeof window !== "undefined") {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        try {
          this.ctx = new AudioContextClass();
        } catch {}
      }
    }
  }

  playTone(digit, durationMs = 120) {
    const freqs = DTMF_FREQUENCIES[String(digit).toUpperCase()];
    if (!freqs) return;
    try {
      this._init();
      if (!this.ctx || this.ctx.state === "suspended") {
        this.ctx?.resume?.().catch(() => {});
      }
      if (!this.ctx) return;

      const now = this.ctx.currentTime;
      const osc1 = this.ctx.createOscillator();
      const osc2 = this.ctx.createOscillator();
      const gain = this.ctx.createGain();

      osc1.frequency.setValueAtTime(freqs[0], now);
      osc2.frequency.setValueAtTime(freqs[1], now);

      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + (durationMs / 1000));

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(this.ctx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + (durationMs / 1000));
      osc2.stop(now + (durationMs / 1000));
    } catch {}
  }
}

export class OsPhoneApp extends OsAppShellBase {
  selectView = command({
    id: "phone.view.select", risk: "local-write",
    description: "Select an internal dialpad, recents, contacts, favorites or voicemail panel; does not place a call.",
    inputSchema: { type: "string", enum: ["dialpad", "recents", "contacts", "favorites", "voicemail"] },
    verify: input => ({ passed: this.view === input && [...(this.host?.querySelectorAll?.("[data-view]") || [])].some(node => node.dataset.view === input && node.classList.contains("active")), currentView: this.view })
  }, view => { this.view = view; this.searchQuery = ""; this.render(); return { view }; });

  // The title bar's calling-account menu. Choosing an account makes it the default for
  // calls (AccountRpc.setDefault), as the old in-page account picker did; it places no call.
  selectAccount = command({
    id: "phone.account.select", risk: "local-write",
    description: "Choose which calling (SIP) account places calls, as the title bar's account menu does. Places no call.",
    inputSchema: { type: "object", properties: { accountId: { type: "string", maxLength: 256 } }, required: ["accountId"], additionalProperties: false },
    enabled: () => this.accounts.length > 0,
    verify: input => ({ passed: this.selectedAccountId === input.accountId })
  }, async ({ accountId }) => {
    if (!this.accounts.some(account => account.accountId === accountId)) throw Object.assign(new Error("No calling account with that id"), { code: "TARGET_NOT_FOUND" });
    this.selectedAccountId = accountId;
    await this.rpc("AccountRpc.setDefault", { service: "voip", accountId }).catch(error => this.log.warn("Default calling account was not saved", { code: error?.code }));
    this.render();
    return { accountId, callPlaced: false };
  });

  static VIEW_TITLES = Object.freeze({ dialpad: "Dialpad", recents: "Recents", contacts: "Contacts", favorites: "Favorites", voicemail: "Voicemail" });

  /** The view is the title; the calling account and its SIP state are a menu at the end. */
  titlebarSpec() {
    const selected = () => this.accounts.find(account => account.accountId === this.selectedAccountId) || this.accounts[0] || null;
    return {
      title: { text: () => OsPhoneApp.VIEW_TITLES[this.view] || "Phone" },
      trailing: [
        { id: "phone.account", kind: "menu", label: () => (selected() ? `${selected().label} · ${selected().state}` : "No SIP account"),
          icon: () => (selected()?.state === "REGISTERED" ? "telephone" : "telephone-x"), showLabel: true, priority: 80,
          items: () => this.accounts.map(account => ({ id: account.accountId, command: "phone.account.select", input: { accountId: account.accountId },
            label: `${account.label} · ${account.state}`, checked: () => account.accountId === selected()?.accountId })) }
      ]
    };
  }

  readPhoneState = state({
    id: "phone.state",
    description: "Read bounded panel/line/call-count state without contact numbers, call history or credentials.",
    inputSchema: { type: "object", additionalProperties: false }
  }, () => ({ currentView: this.view, selectedAccountId: this.selectedAccountId,
    accountCount: this.accounts.length, registeredCount: this.accounts.filter(item => item.state === "REGISTERED").length,
    activeCallCount: this.calls.filter(item => !["ENDED", "FAILED"].includes(item.state)).length,
    historyFilter: this.historyFilter, searchQuery: this.searchQuery.slice(0, 128) }));

  static styles = `${OsAppShellBase.styles}
    .phone-root {
      position: relative;
      display: flex;
      flex-direction: row;
      height: 100%;
      width: 100%;
      background: var(--os-surface-0, #0f1117);
      color: var(--os-text-primary, #f8fafc);
      overflow: hidden;
      font-family: var(--os-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      box-sizing: border-box;
    }
    .phone-nav {
      width: 220px;
      min-width: 180px;
      max-width: 240px;
      padding: 16px 10px;
      background: var(--os-surface-1, #161922);
      border-inline-end: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      display: flex;
      flex-direction: column;
      gap: 4px;
      user-select: none;
      box-sizing: border-box;
    }
    .phone-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 12px 16px;
      font-size: var(--os-text-md);
      font-weight: 700;
      color: var(--os-text-primary, #ffffff);
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      margin-bottom: 8px;
    }
    .phone-brand i {
      font-size: var(--os-text-lg);
      color: var(--os-accent, #3b82f6);
    }
    .phone-nav button {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 14px;
      border: 0;
      border-radius: var(--os-radius-sm);
      background: transparent;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.7));
      font-size: calc(var(--os-text-base) * 0.964);
      font-weight: 500;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      text-align: start;
      width: 100%;
    }
    .phone-nav button i {
      font-size: var(--os-text-md);
      width: 20px;
      text-align: center;
    }
    .phone-nav button:hover {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      color: var(--os-text-primary, #ffffff);
    }
    .phone-nav button.active {
      background: var(--os-accent, #3b82f6);
      color: var(--os-on-color);
      font-weight: 600;
    }
    .phone-nav button.active i {
      color: var(--os-on-color);
    }
    .phone-account-footer {
      padding: 10px 12px;
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.5));
      display: flex;
      align-items: center;
      gap: 8px;
      border-top: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
    }
    .phone-account-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--os-success);
    }
    .phone-account-dot.error {
      background: var(--os-danger);
    }

    .phone-main {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      height: 100%;
      overflow: hidden;
      position: relative;
    }
    .phone-content {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      position: relative;
    }

    /* Dialpad View Layout */
    .phone-dialpad-container {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 16px;
      margin: auto;
      width: 100%;
      max-width: 360px;
      box-sizing: border-box;
    }
    .phone-suggestions {
      width: 100%;
      min-height: 44px;
      display: flex;
      gap: 8px;
      overflow-x: auto;
      padding: 4px 0 10px;
      scrollbar-width: thin;
    }
    .phone-suggestion-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      border-radius: var(--os-radius-lg);
      padding: 4px 12px;
      font-size: var(--os-text-xs);
      color: var(--os-text-primary, #ffffff);
      cursor: pointer;
      white-space: nowrap;
      transition: all var(--os-motion-duration-fast);
    }
    .phone-suggestion-chip:hover {
      background: var(--os-accent, #3b82f6);
      border-color: var(--os-accent);
    }
    .phone-suggestion-chip .avatar {
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: calc(var(--os-text-base) * 0.643);
      font-weight: 700;
    }

    .phone-input-row {
      display: flex;
      align-items: center;
      width: 100%;
      margin-bottom: 16px;
      position: relative;
    }
    .phone-number {
      width: 100%;
      background: transparent;
      border: none;
      outline: none;
      font-size: clamp(20px, 4vw, 28px);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
      text-align: center;
      letter-spacing: 0.04em;
      padding: 6px 36px;
      box-sizing: border-box;
    }
    .phone-number::placeholder {
      font-size: clamp(13px, 3vw, 15px);
      font-weight: 400;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.4));
      letter-spacing: normal;
    }
    .phone-backspace-btn {
      position: absolute;
      right: 4px;
      background: transparent;
      border: none;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.5));
      font-size: calc(var(--os-text-base) * 1.429);
      cursor: pointer;
      padding: 6px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: all var(--os-motion-duration-fast);
    }
    .phone-backspace-btn:hover {
      color: var(--os-danger);
      background: color-mix(in srgb, var(--os-danger) 12%, transparent);
    }

    .phone-keypad {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      width: 100%;
      max-width: 320px;
      margin-bottom: 20px;
    }
    .phone-key {
      aspect-ratio: 1;
      width: 64px;
      height: 64px;
      margin: 0 auto;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      border-radius: 50%;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.04));
      color: var(--os-text-primary, #ffffff);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      user-select: none;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      touch-action: manipulation;
    }
    .phone-key:hover {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.12));
      border-color: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
      transform: scale(1.04);
    }
    .phone-key:active {
      transform: scale(0.94);
      background: var(--os-accent, #3b82f6);
      border-color: var(--os-accent);
    }
    .phone-key-digit {
      font-size: calc(var(--os-text-base) * 1.571);
      font-weight: 600;
      line-height: 1;
    }
    .phone-key-letters {
      font-size: calc(var(--os-text-base) * 0.607);
      font-weight: 600;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.45));
      letter-spacing: 0.12em;
      margin-top: 2px;
    }

    .phone-dial-row {
      display: flex;
      justify-content: center;
      width: 100%;
    }
    .phone-dial-btn {
      width: 64px;
      height: 64px;
      border-radius: 50%;
      border: none;
      background: var(--os-success);
      color: var(--os-on-color);
      font-size: calc(var(--os-text-base) * 1.714);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      box-shadow: 0 4px 16px color-mix(in srgb, var(--os-success) 35%, transparent);
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .phone-dial-btn:hover {
      background: var(--os-success);
      transform: scale(1.06);
      box-shadow: 0 6px 20px color-mix(in srgb, var(--os-success) 50%, transparent);
    }
    .phone-dial-btn:active {
      transform: scale(0.95);
    }

    /* List Views (Recents / Contacts / Favorites) */
    .phone-filter-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 20px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      background: var(--os-surface-1, rgba(255, 255, 255, 0.02));
      flex-wrap: wrap;
    }
    .phone-search-box {
      flex: 1;
      min-width: 160px;
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      border-radius: var(--os-radius-sm);
      padding: 6px 12px;
      color: var(--os-text-primary, #ffffff);
    }
    .phone-search-box i {
      color: color-mix(in srgb, var(--os-on-color) 40%, transparent);
      font-size: var(--os-text-sm);
    }
    .phone-search-input {
      background: transparent;
      border: none;
      outline: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-field-size);
      width: 100%;
    }
    .phone-filter-pills {
      display: flex;
      gap: 4px;
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
      padding: 2px;
      border-radius: var(--os-radius-sm);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .phone-filter-pill {
      border: none;
      background: transparent;
      color: color-mix(in srgb, var(--os-on-color) 60%, transparent);
      padding: 4px 10px;
      font-size: var(--os-text-xs);
      font-weight: 500;
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
    }
    .phone-filter-pill.active {
      background: var(--os-accent, #3b82f6);
      color: var(--os-on-color);
      font-weight: 600;
    }

    .phone-list {
      display: flex;
      flex-direction: column;
      padding: 8px 12px;
      gap: 4px;
    }
    .phone-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 12px;
      border-radius: var(--os-radius-sm);
      background: transparent;
      transition: background var(--os-motion-duration-fast);
    }
    .phone-row:hover {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
    }
    .phone-avatar {
      width: 38px;
      height: 38px;
      border-radius: 50%;
      background: linear-gradient(135deg, #334155, #1e293b);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: var(--os-text-sm);
      font-weight: 700;
      color: #f8fafc;
      flex-shrink: 0;
    }
    .phone-row-meta {
      flex: 1;
      min-width: 0;
    }
    .phone-row-name {
      font-size: calc(var(--os-text-base) * 0.964);
      font-weight: 600;
      color: var(--os-text-primary, #f8fafc);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .phone-tag-missed {
      font-size: calc(var(--os-text-base) * 0.714);
      padding: 1px 6px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-danger) 15%, transparent);
      color: var(--os-danger);
      font-weight: 600;
    }
    .phone-row-sub {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.5));
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 2px;
    }
    .phone-action-btn {
      width: 34px;
      height: 34px;
      border-radius: 50%;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      color: var(--os-text-primary, #f8fafc);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
      flex-shrink: 0;
    }
    .phone-action-btn:hover {
      background: var(--os-success);
      color: var(--os-on-color);
      border-color: var(--os-success);
      transform: scale(1.05);
    }
    .phone-action-btn.btn-add-contact:hover {
      background: var(--os-accent, #3b82f6);
      border-color: var(--os-accent);
    }
    .phone-star-btn {
      background: transparent;
      border: none;
      color: color-mix(in srgb, var(--os-on-color) 30%, transparent);
      font-size: var(--os-button-size);
      cursor: pointer;
      padding: 4px;
      transition: color var(--os-motion-duration-fast);
    }
    .phone-star-btn.starred {
      color: var(--os-warning);
    }
    .phone-star-btn:hover {
      color: var(--os-warning);
    }

    /* Active Call Overlay Screen - Non-flashing */
    .phone-active {
      position: absolute;
      inset: 0;
      background: color-mix(in srgb, var(--os-surface-0, #0f1117) 97%, transparent);
      backdrop-filter: blur(28px);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      z-index: 20;
      padding: 24px 16px;
      box-sizing: border-box;
      overflow-y: auto;
    }

    /* Multi-Call Conference & Call Waiting Bar */
    .phone-active-legs {
      width: 100%;
      max-width: 440px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 20px;
    }
    .phone-call-leg-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      border-radius: var(--os-card-radius);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      font-size: calc(var(--os-text-base) * 0.893);
    }
    .phone-call-leg-card.foreground {
      background: color-mix(in srgb, var(--os-accent) 15%, transparent);
      border-color: color-mix(in srgb, var(--os-accent) 40%, transparent);
    }
    .phone-call-leg-card.incoming {
      background: color-mix(in srgb, var(--os-success) 15%, transparent);
      border-color: color-mix(in srgb, var(--os-success) 40%, transparent);
    }
    .phone-leg-btns {
      display: flex;
      gap: 6px;
    }
    .phone-leg-btn {
      padding: 4px 8px;
      border-radius: var(--os-button-radius);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
    }
    .phone-leg-btn.answer {
      background: var(--os-success);
      border-color: var(--os-success);
    }
    .phone-leg-btn.reject {
      background: var(--os-danger);
      border-color: var(--os-danger);
    }

    .phone-active-card {
      text-align: center;
      max-width: 440px;
      width: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .phone-active-avatar {
      width: 76px;
      height: 76px;
      border-radius: 50%;
      background: linear-gradient(135deg, #1e293b, #334155);
      border: 2px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
      color: #f8fafc;
      font-size: calc(var(--os-text-base) * 2.143);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 14px;
      box-shadow: 0 8px 24px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
    }
    .phone-active-status {
      font-size: var(--os-text-xs);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--os-success);
      margin-bottom: 4px;
    }
    .phone-active-status.held {
      color: var(--os-warning);
    }
    .phone-active-status.ending {
      color: var(--os-danger);
    }
    .phone-active-name {
      font-size: calc(var(--os-text-base) * 1.571);
      font-weight: 700;
      color: var(--os-on-color);
      margin: 0 0 4px;
    }
    .phone-active-uri {
      font-size: calc(var(--os-text-base) * 0.964);
      color: color-mix(in srgb, var(--os-on-color) 50%, transparent);
      margin: 0 0 8px;
    }
    .phone-active-timer {
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: color-mix(in srgb, var(--os-on-color) 85%, transparent);
      margin-bottom: 20px;
    }
    .phone-active-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      justify-content: center;
      width: 100%;
      max-width: 340px;
    }
    .phone-active-action-btn {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      border: 0;
      background: transparent;
      color: var(--os-text-primary, #f8fafc);
      cursor: pointer;
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      width: 68px;
    }
    .phone-round {
      width: 52px;
      height: 52px;
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-radius: 50%;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
      color: var(--os-on-color);
      font-size: var(--os-text-lg);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .phone-round:hover {
      background: color-mix(in srgb, var(--os-text-primary) 16%, transparent);
      transform: scale(1.05);
    }
    .phone-round.active {
      background: var(--os-accent, #3b82f6);
      border-color: var(--os-accent);
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-accent) 40%, transparent);
    }
    .phone-round.danger {
      background: var(--os-danger);
      border-color: var(--os-danger);
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-danger) 40%, transparent);
    }
    .phone-round.answer {
      background: var(--os-success);
      border-color: var(--os-success);
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-success) 40%, transparent);
    }

    /* In-Call DTMF Drawer Overlay */
    .phone-dtmf-drawer {
      margin-top: 16px;
      padding: 14px;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.05));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      border-radius: var(--os-radius-md);
      width: 100%;
      max-width: 300px;
    }
    .phone-dtmf-display {
      font-size: var(--os-text-md);
      font-weight: 600;
      letter-spacing: 0.1em;
      min-height: 22px;
      margin-bottom: 10px;
      color: var(--os-info);
    }
    .phone-dtmf-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
    }
    .phone-dtmf-key {
      padding: 8px 0;
      border-radius: var(--os-radius-sm);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      color: #f8fafc;
      font-size: var(--os-text-md);
      font-weight: 600;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
    }
    .phone-dtmf-key:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    }

    /* In-Call Transfer Drawer */
    .phone-transfer-drawer {
      margin-top: 16px;
      padding: 14px;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.06));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-md);
      width: 100%;
      max-width: 320px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .phone-transfer-input {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
      border-radius: var(--os-field-radius);
      padding: 8px 12px;
      color: var(--os-on-color);
      font-size: var(--os-field-size);
      outline: none;
    }
    .phone-transfer-btns {
      display: flex;
      gap: 8px;
      justify-content: flex-end;
    }
    .phone-transfer-cancel {
      padding: 6px 12px;
      border-radius: var(--os-radius-sm);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      background: transparent;
      color: color-mix(in srgb, var(--os-on-color) 70%, transparent);
      font-size: var(--os-text-xs);
      cursor: pointer;
    }
    .phone-transfer-confirm {
      padding: 6px 14px;
      border-radius: var(--os-radius-sm);
      border: none;
      background: var(--os-accent, #3b82f6);
      color: var(--os-on-color);
      font-size: var(--os-text-xs);
      font-weight: 600;
      cursor: pointer;
    }

    /* Add Contact Modal Dialog */
    .phone-modal-backdrop {
      position: absolute;
      inset: 0;
      background: color-mix(in srgb, var(--os-scrim-color) 60%, transparent);
      backdrop-filter: blur(8px);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 30;
      padding: 16px;
    }
    .phone-modal-card {
      background: var(--os-surface-1, #1e222d);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-card-radius);
      padding: 20px;
      width: 100%;
      max-width: 360px;
      box-shadow: 0 16px 36px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .phone-modal-title {
      font-size: var(--os-text-md);
      font-weight: 700;
      color: var(--os-on-color);
      margin: 0;
    }
    .phone-modal-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .phone-modal-label {
      font-size: calc(var(--os-text-base) * 0.821);
      font-weight: 600;
      color: color-mix(in srgb, var(--os-on-color) 60%, transparent);
    }
    .phone-modal-input {
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-radius: var(--os-field-radius);
      padding: 8px 12px;
      color: var(--os-on-color);
      font-size: var(--os-field-size);
      outline: none;
    }
    .phone-modal-input:focus {
      border-color: var(--os-accent, #3b82f6);
    }

    /* =========================================================================
       Mobile Responsive Styles (@media max-width: 640px)
       ========================================================================= */
    @media (max-width: 640px) {
      .phone-root {
        flex-direction: column-reverse;
      }
      .phone-nav {
        width: 100%;
        min-width: 100%;
        max-width: 100%;
        height: 60px;
        flex-direction: row;
        padding: 4px 8px;
        border-inline-end: none;
        border-block-start: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
        justify-content: space-around;
        gap: 2px;
        background: var(--os-surface-1, #13161f);
      }
      .phone-brand, .phone-account-footer {
        display: none !important;
      }
      .phone-nav button {
        flex-direction: column;
        justify-content: center;
        gap: 3px;
        padding: 4px 2px;
        font-size: calc(var(--os-text-base) * 0.714);
        border-radius: var(--os-radius-sm);
        height: 100%;
        text-align: center;
      }
      .phone-nav button i {
        font-size: calc(var(--os-text-base) * 1.214);
        width: auto;
      }
      .phone-keypad {
        gap: 8px;
        max-width: 280px;
      }
      .phone-key {
        width: 58px;
        height: 58px;
      }
      .phone-key-digit {
        font-size: calc(var(--os-text-base) * 1.429);
      }
      .phone-dial-btn {
        width: 58px;
        height: 58px;
        font-size: calc(var(--os-text-base) * 1.571);
      }
      .phone-active-avatar {
        width: 64px;
        height: 64px;
        font-size: calc(var(--os-text-base) * 1.714);
      }
      .phone-active-name {
        font-size: calc(var(--os-text-base) * 1.429);
      }
      .phone-round {
        width: 48px;
        height: 48px;
        font-size: var(--os-text-md);
      }
    }
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Phone",
      title: "Phone",
      tabsEnabled: false,
      titlebar: (app) => app.titlebarSpec(),
      documentMode: false,
      ...config
    });
    this.host = null;
    this.view = "dialpad";
    this.number = "";
    this.accounts = [];
    this.selectedAccountId = null;
    this.calls = [];
    this.history = [];
    this.contacts = [];
    this.favorites = [];
    this.voicemail = [];
    this.searchQuery = "";
    this.historyFilter = "all";
    this.inCallKeypadOpen = false;
    this.inCallTransferOpen = false;
    this.addContactModalNumber = null;
    this.dtmfSentString = "";
    this.transferTarget = "";
    this.voipEpoch = null;
    this.voipSequence = -1;
    this._dtmfPlayer = new DtmfPlayer();
    this._durationTimer = null;
    this._searchDebounceTimer = null;
  }

  async initialize() {
    this.applyStyles("OsPhoneApp-style", this.constructor.styles);
    await super.initialize();
    this.setWindowTitle?.(this.t("Phone"));
    this.host = this.workspaceHost || this.container || this.host;
    this._bindEvents();
    await this.refresh();
  }

  _bindEvents() {
    const socket = this.socket;
    this._onVoipEvent = state => {
      if (!state || (state.epoch === this.voipEpoch && Number(state.sequence) <= this.voipSequence)) return;
      this.voipEpoch = state.epoch || null;
      this.voipSequence = Number(state.sequence);
      this.calls = state.calls || [];
      this.accounts = state.accounts || this.accounts;
      this.foregroundCallId = state.foregroundCallId || null;
      this.render();
      if (["voip-call-ended", "missed-call"].includes(state.reason)) {
        this._loadHistory();
      }
    };
    socket?.on?.("voip-state-changed", this._onVoipEvent);
    this._onVoipConnect = () => this.refresh();
    socket?.on?.("connect", this._onVoipConnect);
    this._onOpenTarget = payload => {
      if (payload?.appId !== "org.appmage.Phone" || !payload.url) return;
      this.number = String(payload.url).replace(/^sips?:/i, "sip:").replace(/^tel:/i, "");
      this.view = "dialpad";
      this.render();
    };
    socket?.on?.("app:open-tab", this._onOpenTarget);
    // A new window opened on a number: shown on the dial pad, dialled only by the person.
    if (this.launchIntent.url) this._onOpenTarget({ appId: "org.appmage.Phone", url: this.launchIntent.url });

    // Global Keypad Event Listener
    this._onKeyDown = e => {
      if (fieldOwnsKey(e)) return; // typing in any field, not on the dial pad
      if (this.view === "dialpad" && !this._isModalOpen()) {
        const activeEl = document.activeElement;
        const isInputFocused = activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA");
        if (isInputFocused && activeEl.classList.contains("phone-number")) {
          if (e.key === "Enter") {
            e.preventDefault();
            this._dial();
          }
          return;
        }

        if (/^[0-9*#+]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          this.appendDigit(e.key);
        } else if (e.key === "Backspace" && !isInputFocused) {
          e.preventDefault();
          this.backspace();
        } else if (e.key === "Enter" && !isInputFocused) {
          e.preventDefault();
          this._dial();
        } else if (e.key === "Escape") {
          this.number = "";
          this.render();
        }
      }
    };
    window.addEventListener("keydown", this._onKeyDown);
  }

  _isModalOpen() {
    const activeCalls = this.calls.filter(call => !["ENDED", "FAILED"].includes(call.state));
    return activeCalls.length > 0 || this.addContactModalNumber !== null;
  }

  _syncDurationTick(activeCalls) {
    if (this._durationTimer) clearTimeout(this._durationTimer);
    this._durationTimer = null;
    if (!activeCalls.some(call => call.state === "ESTABLISHED")) return;
    const tick = () => {
      const current = this.calls.filter(call => !["ENDED", "FAILED"].includes(call.state));
      const foreground = current.find(call => call.callId === this.foregroundCallId) || current[0];
      if (!foreground || foreground.state !== "ESTABLISHED") {
        this._durationTimer = null;
        return;
      }
      const timerElement = this.host?.querySelector(".phone-active-timer");
      if (timerElement) timerElement.textContent = this._formatElapsed(foreground.establishedAt);
      this._durationTimer = setTimeout(tick, 1000);
    };
    this._durationTimer = setTimeout(tick, 1000);
  }

  _formatElapsed(establishedAt) {
    if (!establishedAt) return "00:00";
    const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(establishedAt)) / 1000));
    const mins = Math.floor(elapsed / 60);
    const secs = elapsed % 60;
    if (mins >= 60) {
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return `${String(hrs).padStart(2, "0")}:${String(remMins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  appendDigit(digit) {
    this.number += digit;
    this._dtmfPlayer.playTone(digit);
    this.render();
  }

  backspace() {
    this.number = this.number.slice(0, -1);
    this.render();
  }

  async refresh() {
    if (this._phoneDisposed) return;
    const [accounts, calls, history, contacts, favorites, voicemail, defaults] = await Promise.all([
      this.rpc("VoipRpc.listAccounts").catch(() => []),
      this.rpc("VoipRpc.listCalls").catch(() => []),
      this.rpc("VoipRpc.getHistory", { limit: 100 }).catch(() => ({ calls: [] })),
      this.rpc("ContactsRpc.listContacts", { hasPhone: true, limit: 100 }).catch(() => ({ contacts: [] })),
      this.rpc("ContactsRpc.listContacts", { hasPhone: true, starred: true, limit: 100 }).catch(() => ({ contacts: [] })),
      this.rpc("VoipRpc.getVoicemailStatus").catch(() => []),
      this.rpc("AccountRpc.getDefaults").catch(() => ({}))
    ]);

    if (this._phoneDisposed) return;
    this.accounts = accounts || [];
    this.calls = calls || [];
    this.history = history.calls || [];
    this.contacts = contacts.contacts || contacts || [];
    this.favorites = favorites.contacts || favorites || [];
    this.voicemail = voicemail || [];

    if (!this.accounts.some(account => account.accountId === this.selectedAccountId)) {
      this.selectedAccountId = this.accounts.find(account => account.accountId === defaults.voip && account.state === "REGISTERED")?.accountId
        || this.accounts.find(account => account.state === "REGISTERED")?.accountId || this.accounts[0]?.accountId || null;
    }
    this.render();
  }

  async _loadHistory() {
    try {
      const history = await this.rpc("VoipRpc.getHistory", { limit: 100 });
      if (this._phoneDisposed) return;
      this.history = history.calls || [];
      this.render();
    } catch {}
  }

  async _loadContacts() {
    try {
      const [contacts, favorites] = await Promise.all([
        this.rpc("ContactsRpc.listContacts", { hasPhone: true, limit: 100 }),
        this.rpc("ContactsRpc.listContacts", { hasPhone: true, starred: true, limit: 100 })
      ]);
      if (this._phoneDisposed) return;
      this.contacts = contacts.contacts || contacts || [];
      this.favorites = favorites.contacts || favorites || [];
      this.render();
    } catch {}
  }

  // T9 / Substring Contact Matcher
  _getMatchingContacts(digits) {
    if (!digits || digits.trim().length === 0) return [];
    const cleanDigits = digits.trim().toLowerCase();
    const matches = [];

    for (const c of this.contacts) {
      const displayName = String(c.displayName || "").toLowerCase();
      const phone = c.phones?.[0]?.value || c.phones?.[0]?.valueNormalized || c.phones?.[0] || "";
      const cleanPhone = String(phone).replace(/[^0-9]/g, "");

      // 1. Phone number match
      if (cleanPhone.includes(cleanDigits) || String(phone).toLowerCase().includes(cleanDigits)) {
        matches.push({ contact: c, phone, matchType: "phone" });
        continue;
      }

      // 2. T9 name match
      const t9Name = Array.from(displayName).map(char => T9_MAP[char] || char).join("");
      if (t9Name.includes(cleanDigits) || displayName.includes(cleanDigits)) {
        matches.push({ contact: c, phone, matchType: "name" });
      }
    }

    return matches.slice(0, 4);
  }

  render() {
    if (this._phoneDisposed) return;
    this.setAgentView(this.view);
    if (!this.container && typeof this.createShell === "function") {
      this.createShell();
    }
    this.host = this.host || this.workspaceHost || this.container;
    if (!this.host) {
      if (typeof document !== "undefined") {
        this.host = document.createElement("div");
        this.host.className = "phone-host-fallback";
      } else {
        return null;
      }
    }

    const activeCalls = this.calls.filter(call => !["ENDED", "FAILED"].includes(call.state));
    const active = activeCalls.find(call => call.callId === this.foregroundCallId) || activeCalls[0];
    const registeredCount = this.accounts.filter(a => a.state === "REGISTERED").length;

    this.host.innerHTML = `
      <div class="phone-root">
        <aside class="phone-nav">
          <div class="phone-brand">
            <i class="bi bi-telephone-fill"></i>
            <span>${this.t("Dialer")}</span>
          </div>
          ${[
            ["dialpad", "grid-3x3-gap-fill", "Dialpad"],
            ["recents", "clock-history", "Recents"],
            ["contacts", "people", "Contacts"],
            ["favorites", "star", "Favorites"],
            ["voicemail", "record-circle", "Voicemail"]
          ].map(([id, icon, label]) => `
            <button data-view="${id}" class="${this.view === id ? "active" : ""}">
              <i class="bi bi-${icon}"></i>
              <span>${this.t(label)}</span>
            </button>
          `).join("")}
          <div style="flex:1"></div>
          <div class="phone-account-footer">
            <div class="phone-account-dot ${registeredCount === 0 ? "error" : ""}"></div>
            <span>${registeredCount} ${this.t("registered")}</span>
          </div>
        </aside>

        <section class="phone-main">
          <div class="phone-content">${this._renderView()}</div>
        </section>

        ${active ? this._renderActive(active, activeCalls) : ""}
        ${this.addContactModalNumber ? this._renderAddContactModal() : ""}
      </div>
    `;
    this._syncDurationTick(activeCalls);
    this.titlebar?.sync(); // the view title and the calling account follow every render

    // Bind event handlers
    this.host.querySelectorAll("[data-view]").forEach(button => {
      button.onclick = () => this.selectView(button.dataset.view).catch(error => this.log.warn("Phone view selection failed", { code: error.code }));
    });

    this.host.querySelectorAll("[data-key]").forEach(button => {
      let holdTimer = null;
      button.onmousedown = () => {
        if (button.dataset.key === "0") {
          holdTimer = setTimeout(() => {
            this.appendDigit("+");
            holdTimer = null;
          }, 500);
        }
      };
      button.onmouseup = () => {
        if (holdTimer) {
          clearTimeout(holdTimer);
          holdTimer = null;
          this.appendDigit(button.dataset.key);
        }
      };
      button.onclick = () => {
        if (!holdTimer && button.dataset.key !== "0") {
          this.appendDigit(button.dataset.key);
        }
      };
    });

    const numberInput = this.host.querySelector(".phone-number");
    if (numberInput) {
      numberInput.oninput = event => {
        this.number = event.target.value;
        const matchesContainer = this.host.querySelector(".phone-suggestions");
        if (matchesContainer) {
          const matches = this._getMatchingContacts(this.number);
          matchesContainer.innerHTML = matches.map(m => `
            <div class="phone-suggestion-chip" data-call-target="${escapeHtml(m.phone)}">
              <div class="avatar">${escapeHtml(m.contact.displayName?.slice(0, 1) || "?")}</div>
              <span>${escapeHtml(m.contact.displayName)} (${escapeHtml(m.phone)})</span>
            </div>
          `).join("");
          matchesContainer.querySelectorAll("[data-call-target]").forEach(chip => {
            chip.onclick = () => {
              this.number = chip.dataset.callTarget;
              this._dial();
            };
          });
        }
      };
      numberInput.onkeydown = event => {
        if (event.key === "Enter") {
          this._dial();
        }
      };
    }

    const backspaceBtn = this.host.querySelector(".phone-backspace-btn");
    if (backspaceBtn) {
      let clearTimer = null;
      backspaceBtn.onmousedown = () => {
        clearTimer = setTimeout(() => {
          this.number = "";
          this.render();
          clearTimer = null;
        }, 400);
      };
      backspaceBtn.onmouseup = () => {
        if (clearTimer) {
          clearTimeout(clearTimer);
          clearTimer = null;
          this.backspace();
        }
      };
      backspaceBtn.onclick = () => {
        if (!clearTimer) {
          this.backspace();
        }
      };
    }


    this.host.querySelector("[data-dial]")?.addEventListener("click", () => this._dial());

    this.host.querySelectorAll("[data-call-target]").forEach(button => {
      button.onclick = () => {
        this.number = button.dataset.callTarget;
        this._dial();
      };
    });

    this.host.querySelectorAll("[data-call-action]").forEach(button => {
      button.onclick = () => this._callAction(button.dataset.callAction, button.dataset.callId);
    });

    // In-Call DTMF and Transfer triggers
    this.host.querySelectorAll("[data-dtmf-digit]").forEach(btn => {
      btn.onclick = () => {
        const digit = btn.dataset.dtmfDigit;
        this.dtmfSentString += digit;
        this._dtmfPlayer.playTone(digit);
        if (active?.callId) {
          this.rpc("VoipRpc.sendDtmf", { callId: active.callId, digits: digit }).catch(() => {});
        }
        this.render();
      };
    });

    const transferInput = this.host.querySelector(".phone-transfer-input");
    if (transferInput) {
      transferInput.addEventListener("input", e => {
        this.transferTarget = e.target.value;
      });
    }

    const transferConfirmBtn = this.host.querySelector("[data-transfer-confirm]");
    if (transferConfirmBtn) {
      transferConfirmBtn.onclick = () => {
        const target = this.host.querySelector(".phone-transfer-input")?.value?.trim() || this.transferTarget?.trim();
        if (target && active?.callId) {
          this.rpc("VoipRpc.transfer", { callId: active.callId, target })
            .then(() => {
              this.inCallTransferOpen = false;
              this.transferTarget = "";
              this.notify("Transfer initiated", "success");
              this.refresh();
            })
            .catch(err => this.notify(err.message, "error"));
        }
      };
    }

    const transferCancelBtn = this.host.querySelector("[data-transfer-cancel]");
    if (transferCancelBtn) {
      transferCancelBtn.onclick = () => {
        this.inCallTransferOpen = false;
        this.transferTarget = "";
        this.render();
      };
    }

    // Search filters with debounce
    const searchInput = this.host.querySelector(".phone-search-input");
    if (searchInput) {
      searchInput.addEventListener("input", e => {
        clearTimeout(this._searchDebounceTimer);
        const query = e.target.value.toLowerCase().trim();
        this._searchDebounceTimer = setTimeout(() => {
          this.searchQuery = query;
          this.render();
        }, 150);
      });
    }

    // History filter buttons
    this.host.querySelectorAll("[data-history-filter]").forEach(button => {
      button.onclick = () => {
        this.historyFilter = button.dataset.historyFilter;
        this.render();
      };
    });

    // Clear history
    this.host.querySelector("[data-clear-history]")?.addEventListener("click", () => {
      this.rpc("VoipRpc.clearHistory")
        .then(() => {
          this.history = [];
          this.render();
        })
        .catch(err => this.notify(err.message, "error"));
    });

    // Star / Favorite toggle buttons
    this.host.querySelectorAll("[data-toggle-star]").forEach(button => {
      button.onclick = async e => {
        e.stopPropagation();
        const contactId = button.dataset.toggleStar;
        const currentStarred = button.dataset.isStarred === "true";
        try {
          // Update centralized contacts database
          await this.rpc("ContactsRpc.setFavorite", { contactId, starred: !currentStarred }).catch(() => {
            return this.rpc("ContactsRpc.updateContact", { id: contactId, contactId, contact: { starred: !currentStarred } });
          });
          await this._loadContacts();
        } catch (err) {
          this.notify(err.message, "error");
        }
      };
    });

    // Add to Contacts triggers
    this.host.querySelectorAll("[data-add-contact-num]").forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        this.addContactModalNumber = btn.dataset.addContactNum;
        this.render();
      };
    });

    // Add Contact Modal actions
    this.host.querySelector("[data-modal-cancel]")?.addEventListener("click", () => {
      this.addContactModalNumber = null;
      this.render();
    });

    this.host.querySelector("[data-modal-save]")?.addEventListener("click", async () => {
      const nameInput = this.host.querySelector(".phone-modal-name-input");
      const name = nameInput?.value?.trim();
      const num = this.addContactModalNumber;
      if (!name) {
        this.notify("Please enter a contact name", "warning");
        return;
      }
      try {
        await this.rpc("ContactsRpc.createContact", {
          displayName: name,
          phones: [{ value: num, label: "mobile" }]
        });
        this.notify("Contact created", "success");
        this.addContactModalNumber = null;
        await this._loadContacts();
        await this._loadHistory();
      } catch (err) {
        this.notify(err.message, "error");
      }
    });

    return this.container || this.host;
  }

  _renderView() {
    if (this.view === "dialpad") {
      const matchingContacts = this._getMatchingContacts(this.number);
      return `
        <div class="phone-dialpad-container">
          <div class="phone-suggestions">
            ${matchingContacts.map(m => `
              <div class="phone-suggestion-chip" data-call-target="${escapeHtml(m.phone)}">
                <div class="avatar">${escapeHtml(m.contact.displayName?.slice(0, 1) || "?")}</div>
                <span>${escapeHtml(m.contact.displayName)} (${escapeHtml(m.phone)})</span>
              </div>
            `).join("")}
          </div>

          <div class="phone-input-row">
            <input
              type="text"
              class="phone-number"
              value="${escapeHtml(this.number)}"
              placeholder="${this.t("Enter number or search...")}"
              autofocus
            />
            ${this.number ? `
              <button class="phone-backspace-btn" title="${this.t("Backspace (Hold to clear)")}">
                <i class="bi bi-backspace-fill"></i>
              </button>
            ` : ""}
          </div>

          <div class="phone-keypad">
            ${KEYS.map(([digit, letters]) => `
              <div class="phone-key" data-key="${digit}">
                <span class="phone-key-digit">${digit}</span>
                <span class="phone-key-letters">${letters}</span>
              </div>
            `).join("")}
          </div>

          <div class="phone-dial-row">
            <button class="phone-dial-btn" data-dial title="${this.t("Call")}">
              <i class="bi bi-telephone-fill"></i>
            </button>
          </div>
        </div>
      `;
    }

    if (this.view === "recents") {
      let filtered = this.history;
      if (this.historyFilter === "missed") {
        filtered = filtered.filter(c => c.direction === "INCOMING" && ["NO_ANSWER", "BUSY", "MISSED", "FAILED"].includes(c.reason || c.state));
      }
      if (this.searchQuery) {
        filtered = filtered.filter(c => {
          const name = String(c.displayName || c.peerUri || "").toLowerCase();
          return name.includes(this.searchQuery);
        });
      }
      return `
        <div class="phone-filter-bar">
          <div class="phone-search-box">
            <i class="bi bi-search"></i>
            <input type="text" class="phone-search-input" value="${escapeHtml(this.searchQuery)}" placeholder="${this.t("Search call history...")}" />
          </div>
          <div class="phone-filter-pills">
            <button class="phone-filter-pill ${this.historyFilter === "all" ? "active" : ""}" data-history-filter="all">${this.t("All")}</button>
            <button class="phone-filter-pill ${this.historyFilter === "missed" ? "active" : ""}" data-history-filter="missed">${this.t("Missed")}</button>
          </div>
          ${this.history.length > 0 ? `
            <button class="phone-action-btn" data-clear-history title="${this.t("Clear History")}" style="border-radius:var(--os-radius-sm);">
              <i class="bi bi-trash3"></i>
            </button>
          ` : ""}
        </div>
        ${this._rows(filtered)}
      `;
    }

    if (this.view === "favorites") {
      let list = this.favorites;
      if (this.searchQuery) {
        list = list.filter(c => String(c.displayName || "").toLowerCase().includes(this.searchQuery));
      }
      return `
        <div class="phone-filter-bar">
          <div class="phone-search-box">
            <i class="bi bi-search"></i>
            <input type="text" class="phone-search-input" value="${escapeHtml(this.searchQuery)}" placeholder="${this.t("Search favorites...")}" />
          </div>
        </div>
        ${this._contactRows(list, this.t("No favorite contacts with phone numbers"))}
      `;
    }

    if (this.view === "contacts") {
      let list = this.contacts;
      if (this.searchQuery) {
        list = list.filter(c => {
          const name = String(c.displayName || "").toLowerCase();
          const phone = String(c.phones?.[0]?.value || "").toLowerCase();
          return name.includes(this.searchQuery) || phone.includes(this.searchQuery);
        });
      }
      return `
        <div class="phone-filter-bar">
          <div class="phone-search-box">
            <i class="bi bi-search"></i>
            <input type="text" class="phone-search-input" value="${escapeHtml(this.searchQuery)}" placeholder="${this.t("Search contacts...")}" />
          </div>
        </div>
        ${this._contactRows(list, this.t("No contacts with phone numbers found"))}
      `;
    }

    // Voicemail view
    return `
      <div class="phone-list">
        ${this.accounts.length ? this.accounts.map(account => {
          const state = this.voicemail.find(item => item.accountId === account.accountId);
          return `
            <div class="phone-row">
              <div class="phone-avatar" style="background:var(--os-info);">
                <i class="bi bi-record-circle"></i>
              </div>
              <div class="phone-row-meta">
                <div class="phone-row-name">${escapeHtml(account.label)}</div>
                <div class="phone-row-sub">
                  ${escapeHtml(state ? `${state.newMessages} ${this.t("new messages")}, ${state.oldMessages} ${this.t("saved")}` : this.t("No message-waiting update received"))}
                </div>
              </div>
              ${account.voicemail?.enabled && account.voicemail?.target ? `
                <button class="phone-action-btn" data-call-target="${escapeHtml(account.voicemail.target)}" title="${this.t("Call voicemail")}">
                  <i class="bi bi-telephone-fill"></i>
                </button>
              ` : ""}
            </div>
          `;
        }).join("") : `<p style="color:color-mix(in srgb, var(--os-on-color) 40%, transparent);text-align:center;padding:24px;">${this.t("No SIP account configured")}</p>`}
      </div>
    `;
  }

  _rows(calls) {
    if (!calls.length) {
      return `<p style="color:color-mix(in srgb, var(--os-on-color) 40%, transparent);text-align:center;padding:32px;">${this.t("No calls found")}</p>`;
    }

    return `
      <div class="phone-list">
        ${calls.map(call => {
          const isIncoming = call.direction === "INCOMING";
          const isMissed = isIncoming && ["NO_ANSWER", "BUSY", "MISSED", "FAILED"].includes(call.reason || call.state);
          const icon = isMissed
            ? '<i class="bi bi-telephone-x-fill" style="color:var(--os-danger);" title="Missed" data-i18n-title="Missed"></i>'
            : isIncoming
              ? '<i class="bi bi-telephone-inbound-fill" style="color:var(--os-success);" title="Incoming" data-i18n-title="Incoming"></i>'
              : '<i class="bi bi-telephone-outbound-fill" style="color:#3b82f6;" title="Outgoing" data-i18n-title="Outgoing"></i>';
          const name = call.displayName || call.peerUri;
          const initials = name.slice(0, 2).toUpperCase();
          const isKnownContact = this.contacts.some(c => {
            const num = c.phones?.[0]?.value || c.phones?.[0];
            return num && (num === call.peerUri || String(c.displayName).toLowerCase() === String(call.displayName).toLowerCase());
          });

          return `
            <div class="phone-row">
              <div class="phone-avatar">${escapeHtml(initials)}</div>
              <div class="phone-row-meta">
                <div class="phone-row-name" style="${isMissed ? "color:var(--os-danger);" : ""}">
                  <span>${escapeHtml(name)}</span>
                  ${isMissed ? `<span class="phone-tag-missed">${this.t("Missed")}</span>` : ""}
                </div>
                <div class="phone-row-sub">
                  ${icon}
                  <span>${escapeHtml(call.peerUri || "")}</span>
                  ${call.durationSec ? `<span>· ${Math.floor(call.durationSec / 60)}m ${call.durationSec % 60}s</span>` : ""}
                </div>
              </div>
              ${!isKnownContact && call.peerUri ? `
                <button class="phone-action-btn btn-add-contact" data-add-contact-num="${escapeHtml(call.peerUri)}" title="${this.t("Add to contacts")}">
                  <i class="bi bi-person-plus"></i>
                </button>
              ` : ""}
              <button class="phone-action-btn" data-call-target="${escapeHtml(call.peerUri || name)}" title="${this.t("Call back")}">
                <i class="bi bi-telephone-fill"></i>
              </button>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  _contactRows(contacts, emptyMsg) {
    if (!contacts.length) {
      return `<p style="color:color-mix(in srgb, var(--os-on-color) 40%, transparent);text-align:center;padding:32px;">${emptyMsg}</p>`;
    }

    return `
      <div class="phone-list">
        ${contacts.map(c => {
          const name = c.displayName || "Unknown";
          const phone = c.phones?.[0]?.value || c.phones?.[0]?.valueNormalized || c.phones?.[0] || "";
          const initials = name.slice(0, 2).toUpperCase();
          const isStarred = Boolean(c.starred);

          return `
            <div class="phone-row">
              <div class="phone-avatar">${escapeHtml(initials)}</div>
              <div class="phone-row-meta">
                <div class="phone-row-name">${escapeHtml(name)}</div>
                <div class="phone-row-sub">${escapeHtml(phone || this.t("No number"))}</div>
              </div>
              <button class="phone-star-btn ${isStarred ? "starred" : ""}" data-toggle-star="${escapeHtml(c.id)}" data-is-starred="${isStarred}" title="${isStarred ? this.t("Unstar") : this.t("Star")}">
                <i class="bi bi-star${isStarred ? "-fill" : ""}"></i>
              </button>
              ${phone ? `
                <button class="phone-action-btn" data-call-target="${escapeHtml(phone)}" title="${this.t("Call")}">
                  <i class="bi bi-telephone-fill"></i>
                </button>
              ` : ""}
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  _renderAddContactModal() {
    const num = this.addContactModalNumber;
    return `
      <div class="phone-modal-backdrop">
        <div class="phone-modal-card">
          <h3 class="phone-modal-title"><i class="bi bi-person-plus" style="margin-inline-end:8px;color:var(--os-info);"></i>${this.t("Add to Contacts")}</h3>
          <div class="phone-modal-field">
            <label class="phone-modal-label">${this.t("Phone Number")}</label>
            <input type="text" class="phone-modal-input" value="${escapeHtml(num)}" disabled />
          </div>
          <div class="phone-modal-field">
            <label class="phone-modal-label">${this.t("Contact Name")}</label>
            <input type="text" class="phone-modal-input phone-modal-name-input" placeholder="${this.t("e.g. Jane Smith")}" autofocus />
          </div>
          <div class="phone-transfer-btns" style="margin-top:6px;">
            <button type="button" class="phone-transfer-cancel" data-modal-cancel>${this.t("Cancel")}</button>
            <button type="button" class="phone-transfer-confirm" data-modal-save>${this.t("Save Contact")}</button>
          </div>
        </div>
      </div>
    `;
  }

  _renderActive(active, allActiveCalls = []) {
    const name = active.displayName || active.peerUri || this.t("Active Call");
    const initials = name.slice(0, 2).toUpperCase();
    const isHeld = active.held || active.state === "HELD";
    const isMuted = active.muted;
    const isDialing = ["OUTGOING", "DIALING", "RINGING", "EARLY_MEDIA"].includes(active.state);
    const isIncomingRinging = active.state === "INCOMING";
    const agentOwned = active.mediaOwner === "agent" || active.mediaOwner === "assist";
    const statusText = agentOwned ? this.t("Agent handling call") : isHeld ? this.t("On Hold") : isDialing ? this.t("Calling...") : isIncomingRinging ? this.t("Incoming Call...") : this.t("Connected");

    // Check if there are other active calls (Multi-call / Conference / Call Waiting)
    const otherCalls = allActiveCalls.filter(c => c.callId !== active.callId);

    return `
      <div class="phone-active">
        ${otherCalls.length > 0 ? `
          <div class="phone-active-legs">
            ${otherCalls.map(c => `
              <div class="phone-call-leg-card ${c.state === "INCOMING" ? "incoming" : ""}">
                <div>
                  <strong>${escapeHtml(c.displayName || c.peerUri)}</strong>
                  <span style="opacity:0.6;margin-inline-start:6px;">(${escapeHtml(c.state)})</span>
                </div>
                <div class="phone-leg-btns">
                  ${c.state === "INCOMING" ? `
                    <button class="phone-leg-btn answer" data-call-action="hold-answer" data-call-id="${escapeHtml(c.callId)}">${this.t("Answer & Hold")}</button>
                    <button class="phone-leg-btn reject" data-call-action="reject" data-call-id="${escapeHtml(c.callId)}">${this.t("Decline")}</button>
                  ` : `
                    <button class="phone-leg-btn" data-call-action="swap" data-call-id="${escapeHtml(c.callId)}">${this.t("Switch")}</button>
                    <button class="phone-leg-btn reject" data-call-action="hangup" data-call-id="${escapeHtml(c.callId)}"><i class="bi bi-telephone-x"></i></button>
                  `}
                </div>
              </div>
            `).join("")}
          </div>
        ` : ""}

        <div class="phone-active-card">
          <div class="phone-active-avatar">${active.avatarUrl ? `<img src="${escapeHtml(active.avatarUrl)}" alt="" style="width:100%;height:100%;border-radius:inherit;object-fit:cover">` : escapeHtml(initials)}</div>
          <div class="phone-active-status ${isHeld ? "held" : ""}">${statusText}</div>
          <h2 class="phone-active-name">${escapeHtml(name)}</h2>
          <div class="phone-active-uri">${escapeHtml(active.peerUri || "")}</div>
          ${agentOwned && active.intent ? `<div class="phone-active-uri">${escapeHtml(active.intent)}</div>` : ""}
          <div class="phone-active-timer">${this._formatElapsed(active.establishedAt)}</div>

          <div class="phone-active-actions">
            ${agentOwned ? `
              <button class="phone-active-action-btn" data-call-action="detach-agent" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round"><i class="bi bi-person-fill"></i></div>
                <span>${this.t("Take over")}</span>
              </button>
              <button class="phone-active-action-btn" data-call-action="hangup" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round danger"><i class="bi bi-telephone-x-fill"></i></div>
                <span>${this.t("End")}</span>
              </button>
            ` : isIncomingRinging ? `
              <button class="phone-active-action-btn" data-call-action="answer" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round answer"><i class="bi bi-telephone-fill"></i></div>
                <span>${this.t("Answer")}</span>
              </button>
              <button class="phone-active-action-btn" data-call-action="reject" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round danger"><i class="bi bi-telephone-x-fill"></i></div>
                <span>${this.t("Decline")}</span>
              </button>
            ` : `
              <button class="phone-active-action-btn" data-call-action="mute" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round ${isMuted ? "active" : ""}"><i class="bi bi-mic-${isMuted ? "mute-" : ""}fill"></i></div>
                <span>${isMuted ? this.t("Unmute") : this.t("Mute")}</span>
              </button>

              <button class="phone-active-action-btn" data-call-action="toggle-dtmf" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round ${this.inCallKeypadOpen ? "active" : ""}"><i class="bi bi-grid-3x3-gap-fill"></i></div>
                <span>${this.t("Keypad")}</span>
              </button>

              <button class="phone-active-action-btn" data-call-action="hold" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round ${isHeld ? "active" : ""}"><i class="bi bi-pause-fill"></i></div>
                <span>${isHeld ? this.t("Resume") : this.t("Hold")}</span>
              </button>

              <button class="phone-active-action-btn" data-call-action="toggle-transfer" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round ${this.inCallTransferOpen ? "active" : ""}"><i class="bi bi-arrow-left-right"></i></div>
                <span>${this.t("Transfer")}</span>
              </button>

              ${otherCalls.length > 0 ? `
                <button class="phone-active-action-btn" data-call-action="swap" data-call-id="${escapeHtml(otherCalls[0].callId)}">
                  <div class="phone-round"><i class="bi bi-arrow-repeat"></i></div>
                  <span>${this.t("Swap")}</span>
                </button>
              ` : ""}

              <button class="phone-active-action-btn" data-call-action="hangup" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round danger"><i class="bi bi-telephone-x-fill"></i></div>
                <span>${this.t("End")}</span>
              </button>
            `}
          </div>

          ${this.inCallKeypadOpen ? `
            <div class="phone-dtmf-drawer">
              <div class="phone-dtmf-display">${escapeHtml(this.dtmfSentString || " ")}</div>
              <div class="phone-dtmf-grid">
                ${KEYS.map(([k]) => `
                  <button class="phone-dtmf-key" data-dtmf-digit="${k}">${k}</button>
                `).join("")}
              </div>
            </div>
          ` : ""}

          ${this.inCallTransferOpen ? `
            <div class="phone-transfer-drawer">
              <div style="font-size:var(--os-text-sm);font-weight:600;color:#f8fafc;text-align:start;">${this.t("Transfer Call To:")}</div>
              <input type="text" class="phone-transfer-input" placeholder="${this.t("Enter extension, number or SIP URI")}" value="${escapeHtml(this.transferTarget)}" autofocus />
              <div class="phone-transfer-btns">
                <button type="button" class="phone-transfer-cancel" data-transfer-cancel>${this.t("Cancel")}</button>
                <button type="button" class="phone-transfer-confirm" data-transfer-confirm>${this.t("Transfer")}</button>
              </div>
            </div>
          ` : ""}
        </div>
      </div>
    `;
  }

  async _dial() {
    const target = this.number.trim();
    if (!target) return;
    try {
      await this.rpc("VoipRpc.dial", { target, accountId: this.selectedAccountId || undefined });
      await this.refresh();
    } catch (error) {
      this.notify(error.message, "error");
    }
  }

  async _callAction(action, callId) {
    if (action === "toggle-dtmf") {
      this.inCallKeypadOpen = !this.inCallKeypadOpen;
      this.inCallTransferOpen = false;
      this.render();
      return;
    }

    if (action === "toggle-transfer") {
      this.inCallTransferOpen = !this.inCallTransferOpen;
      this.inCallKeypadOpen = false;
      this.render();
      return;
    }

    try {
      const call = this.calls.find(item => item.callId === callId);
      if (action === "answer") await this.rpc("VoipRpc.answer", { callId });
      else if (action === "reject") await this.rpc("VoipRpc.reject", { callId });
      else if (action === "hangup") await this.rpc("VoipRpc.hangup", { callId });
      else if (action === "detach-agent") await this.rpc("VoipRpc.detachAgent", { callId });
      else if (action === "hold") {
        if (call?.held || call?.state === "HELD") await this.rpc("VoipRpc.resume", { callId });
        else await this.rpc("VoipRpc.hold", { callId });
      } else if (action === "mute") {
        await this.rpc("VoipRpc.setMuted", { callId, muted: !call?.muted });
      } else if (action === "swap") {
        const fg = this.calls.find(c => c.callId === this.foregroundCallId) || this.calls[0];
        if (fg && callId && fg.callId !== callId) {
          await this.rpc("VoipRpc.swapCalls", { foregroundCallId: fg.callId, heldCallId: callId }).catch(() => {
            return this.rpc("VoipRpc.setForegroundCall", { callId });
          });
        } else {
          await this.rpc("VoipRpc.setForegroundCall", { callId });
        }
      } else if (action === "hold-answer") {
        const active = this.calls.find(c => c.state === "ESTABLISHED");
        if (active) {
          await this.rpc("VoipRpc.holdAndAnswer", { activeCallId: active.callId, incomingCallId: callId });
        } else {
          await this.rpc("VoipRpc.answer", { callId });
        }
      }
      await this.refresh();
    } catch (error) {
      this.notify(error.message, "error");
    }
  }

  destroy() {
    if (this._phoneDisposed) return;
    this._phoneDisposed = true;
    if (this._durationTimer) clearTimeout(this._durationTimer);
    if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
    this._durationTimer = null;
    this._searchDebounceTimer = null;
    if (this._onVoipEvent) this.socket?.off?.("voip-state-changed", this._onVoipEvent);
    if (this._onVoipConnect) this.socket?.off?.("connect", this._onVoipConnect);
    if (this._onOpenTarget) this.socket?.off?.("app:open-tab", this._onOpenTarget);
    if (typeof window !== "undefined" && this._onKeyDown) {
      window.removeEventListener("keydown", this._onKeyDown);
    }
    try { this._dtmfPlayer.ctx?.close?.()?.catch?.(() => {}); } catch {}
    this._dtmfPlayer.ctx = null;
    super.destroy?.();
  }
}
