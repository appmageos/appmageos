import { OsAppShellBase, command, state, escapeHtml, dialTargetFromLink, peerLabel, controlOwnsKey, fieldOwnsKey } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";
import { contactPlaces, whereSaved } from "@appmage/app-sdk/contact-places";
import { redrawInPlace } from "../keepPlace.js";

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

const NUMBER_LABELS = { mobile: "Mobile", home: "Home", work: "Work" };
const PAGE = 100; // rows asked for at once; "Show more" brings the next ones
const SUGGESTIONS = 4;

const numbersOf = contact => (contact.phones || []).map(phone => (typeof phone === "string" ? { value: phone } : { value: phone?.value || phone?.valueNormalized || "", label: phone?.label })).filter(phone => phone.value);
const digitsOf = text => String(text || "").replace(/\D/gu, "");

/** A received call nobody answered; one the person declined is not missed. */
const isMissedCall = call => call.direction === "incoming" && !call.establishedAt && call.disposition !== "rejected";

/** What the state of a calling account means to a person. */
const ACCOUNT_STATES = { REGISTERED: "Ready", STARTING: "Connecting", REGISTERING: "Connecting", RETRYING: "Connecting", OFFLINE: "Offline", DISABLED: "Turned off", PAUSED: "Paused",
  AUTH_REQUIRED: "Sign-in needed", SERVER_UNREACHABLE: "Server not reachable", DNS_ERROR: "Server not reachable", TLS_ERROR: "No secure connection", DEGRADED: "Limited", ERROR: "Not working" };
const CALL_STATES = { INCOMING: "Incoming", HELD: "On hold", ESTABLISHED: "Connected" };

/** What a button of the call did not do. The service's own words are in the log. */
const CALL_FAILURES = { answer: "The call could not be answered. Try again.", "hold-answer": "The call could not be answered. Try again.", reject: "The call could not be declined. Try again.",
  hangup: "The call could not be ended. Try again.", "detach-agent": "You could not take over the call. Try again.", hold: "The call could not be held or resumed. Try again.",
  mute: "The microphone could not be changed. Try again.", swap: "The calls could not be switched. Try again." };

const LISTS = ["history", "contacts", "favorites"]; // the views that are a list with a search
/** Why a number that the person did not type stands on the dial pad. */
const FILLED_NOTES = { link: "This number comes from a link. Press Call to call it.", assistant: "This number was filled in for you. Press Call to call it." };

const HOLD_MS = 500;

/** A press runs `press`; holding runs `hold` instead. The press leaves the focus where it is, so that Enter still calls
 *  the number after the keys were clicked. */
function pressAndHold(button, press, hold = null) {
  if (!button) return;
  let timer = null, held = false;
  const release = () => { clearTimeout(timer); timer = null; };
  button.onmousedown = event => { event?.preventDefault?.(); };
  button.onpointerdown = () => {
    held = false;
    if (hold) timer = setTimeout(() => { if (button.isConnected === false) return; held = true; hold(); }, HOLD_MS);
  };
  button.onpointerup = button.onpointerleave = button.onpointercancel = release;
  button.onclick = () => { release(); if (held) held = false; else press(); };
}

/** When a call was: the time for today, else the day and the time, in the region's own format. */
function callTime(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const today = at.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(sessionFormatsTag(), today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" }).format(at);
}

/** 145 -> "2:25", 3725 -> "1:02:05" */
function callLength(seconds) {
  const whole = Math.round(seconds), pad = value => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60);
  return minutes < 60 ? `${minutes}:${pad(whole % 60)}` : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(whole % 60)}`;
}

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
    id: "phone.view.select", risk: "local-write", everyday: true,
    description: "Select an internal dialpad, recents, contacts, favorites or voicemail panel; does not place a call.",
    inputSchema: { type: "string", enum: ["dialpad", "recents", "contacts", "favorites", "voicemail"] },
    verify: input => ({ passed: this.view === input && [...(this.host?.querySelectorAll?.("[data-view]") || [])].some(node => node.dataset.view === input && node.classList.contains("active")), currentView: this.view })
  }, view => { const searched = this.searchQuery;
    this.view = view; this._setSearch(""); this.render();
    if (searched) Promise.all([this._loadContacts(), this._loadHistory()]); // the whole lists again, not what was searched for
    return { view };
  });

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
    await this.rpc("AccountRpc.setDefault", { service: "voip", accountId });
    this.selectedAccountId = accountId;
    this.render();
    return { accountId, callPlaced: false };
  });

  openAccounts = command({
    id: "phone.accounts.open", risk: "local-write", intents: ["add a calling account", "add a phone account"], evidence: "result",
    description: "Open Settings > Online Accounts, where a calling (SIP) account is added or changed. Signing in stays the person's to do.",
    inputSchema: { type: "object", additionalProperties: false },
    timeoutMs: 15_000
  }, async () => {
    await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" });
    return { opened: "online-accounts" };
  });

  // The buttons in Recents ask first (_deleteCall, _clearHistory) and then run these.
  deleteCall = command({
    id: "phone.call.delete", risk: "destructive", intents: ["delete one call from the call list"],
    description: "DESTRUCTIVE. Delete one ended call from the call history by its exact id, with its transcript if the Assistant spoke on it. No undo.",
    inputSchema: { type: "object", properties: { callId: { type: "string", maxLength: 64 } }, required: ["callId"], additionalProperties: false },
    verify: async input => { await this._loadHistory(); return { passed: !this.failed.has("history") && !this.history.some(call => call.callId === input.callId) }; }
  }, async ({ callId }) => {
    await this.rpc("VoipRpc.deleteCall", { callId });
    return { callId };
  });

  clearHistory = command({
    id: "phone.history.clear", risk: "destructive", intents: ["delete my whole call list", "clear the call history"],
    description: "DESTRUCTIVE. Delete the whole call history, and the transcripts and outcomes of the Assistant's calls. No undo.",
    inputSchema: { type: "object", additionalProperties: false },
    verify: async () => { await this._loadHistory(); return { passed: (await this.rpc("VoipRpc.getHistory", { limit: 1, offset: 0 }))?.total === 0 }; }
  }, async () => {
    await this.rpc("VoipRpc.clearHistory");
    return { cleared: true };
  });

  searchList = command({
    id: "phone.search.set", risk: "local-write", everyday: true, intents: ["search my calls", "find a contact in Phone"],
    description: "Search the open list (recents, contacts or favorites) by name or number, as its search field does; empty text shows the whole list. Open the view first.",
    inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 128 } }, required: ["text"], additionalProperties: false },
    enabled: () => LISTS.includes(this._shownList()),
    verify: ({ text }) => ({ passed: this.searchQuery === text.toLowerCase().trim() && !this.failed.has(this._shownList()), found: this.totals[this._shownList()] })
  }, async ({ text }) => {
    await this._search(text);
    this.render();
    return { found: this.totals[this._shownList()] };
  });

  filterHistory = command({
    id: "phone.history.filter.set", risk: "local-write", everyday: true, intents: ["show missed calls"],
    description: "Show all calls or only the missed ones in Recents, as the two buttons above the list do.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["all", "missed"] } }, required: ["filter"], additionalProperties: false },
    enabled: () => this.view === "recents",
    verify: ({ filter }) => ({ passed: this.historyFilter === filter && !this.failed.has("history") })
  }, async ({ filter }) => {
    await this._filterHistory(filter);
    return { filter, found: this.totals.history };
  });

  showMore = command({
    id: "phone.list.more", risk: "local-write",
    description: "Load the next rows of the open list, as Show more does.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled: () => this._hasMore(this._shownList()),
    verify: (_input, { before, shown }) => ({ passed: shown > before })
  }, async () => {
    const name = this._shownList(), before = this[name].length;
    await this._showMore();
    return { before, shown: this[name].length, total: this.totals[name] };
  });

  fillNumber = command({
    id: "phone.number.set", risk: "local-write", intents: ["type a number on the dial pad"],
    description: "Put a number or address on the dial pad, or empty it. Places no call: the person presses Call.",
    inputSchema: { type: "object", properties: { number: { type: "string", maxLength: 256 } }, required: ["number"], additionalProperties: false },
    verify: ({ number }) => ({ passed: this.view === "dialpad" && this.host?.querySelector(".phone-number")?.value === number, callPlaced: false })
  }, async ({ number }) => {
    this._fillNumber(number, "assistant");
    return { callPlaced: false };
  });

  static VIEW_TITLES = Object.freeze({ dialpad: "Dialpad", recents: "Recents", contacts: "Contacts", favorites: "Favorites", voicemail: "Voicemail" });

  /** The view is the title; the calling account and its SIP state are a menu at the end. */
  titlebarSpec() {
    const selected = () => this.accounts.find(account => account.accountId === this.selectedAccountId) || this.accounts[0] || null;
    const accountName = account => `${account.label} · ${this.t(ACCOUNT_STATES[account.state] || "Offline")}`;
    return {
      title: { text: () => OsPhoneApp.VIEW_TITLES[this.view] || "Phone" },
      trailing: [
        { id: "phone.account", kind: "menu", label: () => (selected() ? accountName(selected()) : "No SIP account"),
          icon: () => (selected()?.state === "REGISTERED" ? "telephone" : "telephone-x"), showLabel: true, priority: 80,
          items: () => this.accounts.map(account => ({ id: account.accountId, command: "phone.account.select", input: { accountId: account.accountId },
            label: accountName(account), checked: () => account.accountId === selected()?.accountId })).concat({ id: "phone.accounts", command: "phone.accounts.open", icon: "gear",
            label: this.accounts.length ? "Phone accounts" : "Add a phone account" }) }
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
    historyFilter: this.historyFilter, searchQuery: this.searchText.trim().slice(0, 128), numberTyped: Boolean(this.number),
    list: LISTS.includes(this._shownList()) ? { shown: this[this._shownList()].length, total: this.totals[this._shownList()], failed: this.failed.has(this._shownList()) } : null }));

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
      color: var(--os-text-primary);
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
    .phone-link-note {
      font-size: var(--os-text-sm, 12.5px);
      color: var(--os-text-secondary);
      text-align: center;
      margin-block-end: 8px;
    }

    .phone-number::placeholder {
      font-size: clamp(13px, 3vw, 15px);
      font-weight: 400;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.4));
      letter-spacing: normal;
    }
    .phone-backspace-btn {
      position: absolute;
      inset-inline-end: 4px;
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
      color: var(--os-text-secondary);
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
      color: var(--os-text-secondary);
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
      background: var(--os-surface-3, var(--os-surface-2));
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: var(--os-text-sm);
      font-weight: 700;
      color: var(--os-text-primary);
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
    .phone-row-when, .phone-row-length { white-space: nowrap; }
    .phone-row-sub {
      flex-wrap: wrap;
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.5));
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 2px;
    }
    .phone-notice { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 16px; text-align: center; color: var(--os-text-primary); font-size: var(--os-text-sm); }
    .phone-notice .phone-more { margin: 0; }
    .phone-list[hidden] { display: none; }
    .phone-row-number { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-block-start: 4px; }
    .phone-more {
      display: block;
      margin: 4px auto 16px;
      padding: 6px 16px;
      border: 1px solid var(--os-border-color);
      border-radius: var(--os-button-radius);
      background: var(--os-surface-2);
      color: var(--os-text-primary);
      font-size: var(--os-text-sm);
      cursor: pointer;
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
    .phone-action-btn.phone-delete-btn:hover {
      background: var(--os-danger);
      border-color: var(--os-danger);
    }
    .phone-action-btn.btn-add-contact:hover {
      background: var(--os-accent, #3b82f6);
      border-color: var(--os-accent);
    }
    .phone-star-btn {
      background: transparent;
      border: none;
      color: var(--os-text-secondary);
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
      color: var(--os-text-primary);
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
      background: var(--os-surface-3, var(--os-surface-2));
      border: 2px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
      color: var(--os-text-primary);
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
      color: var(--os-text-primary);
      margin: 0 0 4px;
    }
    .phone-active-uri {
      font-size: calc(var(--os-text-base) * 0.964);
      color: var(--os-text-secondary);
      margin: 0 0 8px;
    }
    .phone-active-switch { margin-block-end: 12px; font-size: var(--os-text-sm); color: var(--os-text-secondary); }
    .phone-active-timer {
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--os-text-secondary);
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
      color: var(--os-text-primary);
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
    .phone-round:is(.active, .danger, .answer), .phone-leg-btn:is(.answer, .reject) { color: var(--os-on-color); }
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

    .phone-root :is(button, input):focus-visible { outline: 2px solid var(--os-focus-border); outline-offset: 2px; }
    .phone-root button[hidden] { display: none; }
    .phone-key:active, .phone-key:active .phone-key-letters, .phone-suggestion-chip:hover { color: var(--os-on-color); }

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
      color: var(--os-text-primary);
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
      color: var(--os-text-primary);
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
      color: var(--os-text-secondary);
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
      color: var(--os-text-primary);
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
      color: var(--os-text-secondary);
    }
    .phone-modal-input {
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-radius: var(--os-field-radius);
      padding: 8px 12px;
      color: var(--os-text-primary);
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
    this.totals = { history: 0, contacts: 0, favorites: 0 }; // how many there are, also those not loaded
    this.failed = new Set(); // what could not be loaded; its last known rows stay on the page
    this.suggestions = [];
    this.searchText = ""; // as typed; searchQuery is what the lists are filtered by
    this.searchQuery = "";
    this.historyFilter = "all";
    this.inCallKeypadOpen = false;
    this.inCallTransferOpen = false;
    this.addContactModalNumber = null;
    this.contactName = "";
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
    this._watchComposing();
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
      this.voicemail = state.voicemail || this.voicemail;
      this.foregroundCallId = state.foregroundCallId || null;
      this.render();
      if (["voip-call-ended", "missed-call", "history-changed"].includes(state.reason)) {
        this._loadHistory();
      }
    };
    socket?.on?.("voip-state-changed", this._onVoipEvent);
    this._onVoipConnect = () => this.refresh();
    socket?.on?.("connect", this._onVoipConnect);
    this._onOpenTarget = payload => {
      if (payload?.appId !== "org.appmage.Phone" || !payload.url) return;
      const target = dialTargetFromLink(payload.url);
      if (target) this._fillNumber(target, "link");
    };
    socket?.on?.("app:open-tab", this._onOpenTarget);
    // A new window opened on a number: shown on the dial pad, dialled only by the person.
    if (this.launchIntent.url) this._onOpenTarget({ appId: "org.appmage.Phone", url: this.launchIntent.url });

    // Global Keypad Event Listener
    this._onKeyDown = e => {
      if (fieldOwnsKey(e)) return; // typing in any field, not on the dial pad
      if (controlOwnsKey(e)) return; // Enter presses the button that has the focus, it does not call
      if (this.inCallKeypadOpen && /^[0-9*#]$/u.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) this._sendTone(this._drawnCallId, e.key); // a key held down is one tone
        return;
      }
      if (this.view === "dialpad" && !this._isModalOpen()) {
        const activeEl = document.activeElement;
        const isInputFocused = activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA");
        if (isInputFocused && activeEl.classList.contains("phone-number")) {
          if (e.key === "Enter") {
            e.preventDefault();
            this._dialByKey();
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
          this._dialByKey();
        } else if (e.key === "Escape") {
          this._setNumber("");
        }
      }
    };
    window.addEventListener("keydown", this._onKeyDown);
  }

  _setSearch(text) {
    clearTimeout(this._searchDebounceTimer);
    this.searchText = text;
    this.searchQuery = text.toLowerCase().trim();
  }

  /** While a word is being composed (Tamil, Hindi and others) its field must not be replaced, or the word is lost. */
  _watchComposing() {
    this.host?.addEventListener?.("compositionstart", () => { this._composing = true; });
    this.host?.addEventListener?.("compositionend", () => {
      this._composing = false;
      if (!this._drawAfterComposing) return;
      this._drawAfterComposing = false;
      setTimeout(() => this.render(), 0); // after the field's own input event
    });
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

  /** A new number in the field; the keys below it stay as they are, so a quick second press is never lost. */
  _setNumber(number) {
    this.number = number;
    const field = this.host?.querySelector(".phone-number");
    if (field) field.value = number;
    this._followNumber();
  }

  /** What depends on the number in the field: the suggestions, the button that erases, the note about a link. */
  _followNumber() {
    this._suggestSoon();
    const erase = this.host?.querySelector(".phone-backspace-btn");
    if (erase) erase.hidden = !this.number;
    if (this.numberFromLink !== this.number) this.host?.querySelector(".phone-link-note")?.remove();
  }

  /** The person did not type this number, so Enter alone does not call it (_dialByKey). */
  _fillNumber(number, source) {
    this.number = number;
    this.numberFromLink = number || null;
    this.numberSource = source;
    this.view = "dialpad";
    this._setSearch("");
    this.render();
    this._suggestSoon();
  }

  appendDigit(digit) {
    this._dtmfPlayer.playTone(digit);
    this._setNumber(this.number + digit);
  }

  backspace() { this._setNumber(this.number.slice(0, -1)); }

  async refresh() {
    if (this._phoneDisposed) return;
    const [defaults] = await Promise.all([
      this.rpc("AccountRpc.getDefaults").catch(error => { this.log.warn("The default calling account is unknown", { code: error?.code }); return {}; }),
      ...[["accounts", "VoipRpc.listAccounts"], ["calls", "VoipRpc.listCalls"], ["voicemail", "VoipRpc.getVoicemailStatus"]]
        .map(([name, method]) => this._load(name, async () => { const rows = await this.rpc(method); if (!this._phoneDisposed) this[name] = rows || []; })),
      ...["history", "contacts", "favorites"].map(name => this._load(name))
    ]);
    if (this._phoneDisposed) return;

    if (!this.accounts.some(account => account.accountId === this.selectedAccountId)) {
      this.selectedAccountId = this.accounts.find(account => account.accountId === defaults?.voip && account.state === "REGISTERED")?.accountId
        || this.accounts.find(account => account.state === "REGISTERED")?.accountId || this.accounts[0]?.accountId || null;
    }
    this.render();
  }

  /** Runs one load and remembers whether it failed, for the page to say so. */
  async _load(name, load = () => this._loadList(name)) {
    try {
      await load();
      this.failed.delete(name);
    } catch (error) {
      if (this._phoneDisposed) return;
      this.failed.add(name);
      this.log.warn("Phone could not load its data", { what: name, code: error?.code });
    }
  }

  /** "Could not be loaded" with a way to try again, when one of these loads failed; else "". */
  _failedHtml(names, text) {
    return names.some(name => this.failed.has(name)) ? `
      <div class="phone-notice" role="alert"><span>${this.t(text)}</span>
        <button type="button" class="phone-more" data-reload>${this.t("Try again")}</button></div>` : "";
  }

  /** Without a calling account nothing can be dialled: what is missing, and the way to it. */
  _noAccountHtml() {
    return this.accounts.length || this.failed.has("accounts") ? "" : `
      <div class="phone-notice" role="note"><span>${this.t("To make calls, add a phone account from your phone provider or your office.")}</span>
        <button type="button" class="phone-more" data-open-accounts>${this.t("Add a phone account")}</button></div>`;
  }

  /** Loads a list (history, contacts, favorites) as far as it is shown, or with `more` its next rows. */
  async _loadList(name, { more = false } = {}) {
    const request = (this._listRequests ||= {});
    const id = request[name] = (request[name] || 0) + 1;
    const offset = more ? this[name].length : 0;
    const limit = more ? PAGE : Math.min(500, Math.max(PAGE, this[name].length));
    const search = name === this._shownList() && this.searchQuery ? { search: this.searchQuery } : {};
    const answer = name === "history" ? await this.rpc("VoipRpc.getHistory", { ...search, ...(this.historyFilter === "missed" ? { missed: true } : {}), limit, offset })
      : await this.rpc("ContactsRpc.listContacts", { hasPhone: true, ...(name === "favorites" ? { starred: true } : {}), ...search, limit, offset });
    if (this._phoneDisposed || id !== request[name]) return; // the person has typed on, or a newer load is under way
    const answered = name === "history" ? answer?.calls : answer?.contacts || answer;
    const rows = Array.isArray(answered) ? answered : [];
    this[name] = more ? [...this[name], ...rows] : rows;
    this.totals[name] = answer?.total ?? this[name].length;
  }

  async _loadHistory() {
    await this._load("history");
    this.render();
  }

  async _loadContacts() {
    await Promise.all([this._load("contacts"), this._load("favorites")]);
    this.render();
  }

  /** The list that the open page shows; its search is done by the service, which knows all of it. */
  _shownList() { return this.view === "recents" ? "history" : this.view; }

  async _search(text) {
    this._setSearch(text);
    const name = this._shownList();
    if (LISTS.includes(name)) {
      this[name] = this[name].slice(0, PAGE);
      await this._load(name);
    }
    this._drawResults();
  }

  _hasMore(name) { return LISTS.includes(name) && this.totals[name] > this[name].length; }

  async _filterHistory(filter) {
    this.historyFilter = filter;
    this.render();
    await this._loadHistory();
  }

  async _showMore() {
    const name = this._shownList();
    await this._load(name, () => this._loadList(name, { more: true }));
    this._drawResults();
  }

  /** The contacts that fit the number or name typed on the dial pad, each with the number that fits. */
  async _suggest() {
    const typed = this.number.trim();
    const id = this._suggestRequest = (this._suggestRequest || 0) + 1;
    let suggestions = [];
    if (typed) {
      try {
        const { contacts = [] } = await this.rpc("ContactsRpc.listContacts", { hasPhone: true, search: typed, keypad: true, limit: SUGGESTIONS }) || {};
        const digits = digitsOf(typed);
        suggestions = contacts.flatMap(contact => {
          const numbers = numbersOf(contact), fitting = digits ? numbers.filter(({ value }) => digitsOf(value).includes(digits)) : [];
          return (fitting.length ? fitting : numbers).map(({ value }) => ({ name: contact.displayName, phone: value }));
        }).slice(0, SUGGESTIONS);
      } catch (error) {
        this.log.warn("No suggestions for the dial pad", { code: error?.code }); // the number can be dialled without them
      }
    }
    if (this._phoneDisposed || id !== this._suggestRequest) return;
    this.suggestions = suggestions;
    const row = this.host?.querySelector(".phone-suggestions");
    if (!row) return;
    row.innerHTML = this._suggestionsHtml();
    this._bindResults(row);
  }

  _suggestSoon() {
    clearTimeout(this._suggestTimer);
    this._suggestTimer = setTimeout(() => this._suggest(), 120);
  }

  _suggestionsHtml() {
    return this.suggestions.map(({ name, phone }) => `
              <button type="button" class="phone-suggestion-chip" data-call-target="${escapeHtml(phone)}">
                <span class="avatar" aria-hidden="true" data-i18n-skip>${escapeHtml(name?.slice(0, 1) || "?")}</span>
                <span><span data-i18n-skip>${escapeHtml(name)}</span> (<bdi>${escapeHtml(phone)}</bdi>)</span>
              </button>
            `).join("");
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

    this._forgetEndedCall(active?.callId || null);

    // A call that rings or ends is shown at once; everything else waits for the composed word.
    const callsShown = activeCalls.map(call => `${call.callId} ${call.state}`).join("\n");
    if (this._composing && callsShown === this._callsShown) { this._drawAfterComposing = true; return this.container || this.host; }
    this._composing = false;
    this._callsShown = callsShown;

    redrawInPlace(this.host, () => { this.host.innerHTML = `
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
            <span>${this.t("Lines ready: {count}", { count: registeredCount })}</span>
          </div>
        </aside>

        <section class="phone-main">
          <div class="phone-content" data-scroll="${escapeHtml(this.view)}">${this._renderView()}</div>
        </section>

        ${active ? this._renderActive(active, activeCalls) : ""}
        ${this.addContactModalNumber ? this._renderAddContactModal() : ""}
      </div>
    `; });
    this._syncDurationTick(activeCalls);
    this.titlebar?.sync(); // the view title and the calling account follow every render

    // Bind event handlers
    this.host.querySelectorAll("[data-view]").forEach(button => {
      button.onclick = () => this.selectView(button.dataset.view).catch(error => this.log.warn("Phone view selection failed", { code: error.code }));
    });

    this.host.querySelectorAll("[data-key]").forEach(button => pressAndHold(button, () => this.appendDigit(button.dataset.key), button.dataset.key === "0" ? () => this.appendDigit("+") : null));

    const numberInput = this.host.querySelector(".phone-number");
    if (numberInput) {
      numberInput.oninput = event => {
        this.number = event.target.value;
        this._followNumber();
      };
      // Enter in the field is the window's key handler (_bindEvents): dialling here too called twice.
    }

    pressAndHold(this.host.querySelector(".phone-backspace-btn"), () => this.backspace(), () => this._setNumber(""));

    this.host.querySelector("[data-dial]")?.addEventListener("click", () => this._dial());

    this._bindResults(this.host);

    this.host.querySelectorAll("[data-call-action]").forEach(button => {
      button.onclick = () => this._callAction(button.dataset.callAction, button.dataset.callId);
    });

    // In-Call DTMF and Transfer triggers
    this.host.querySelectorAll("[data-dtmf-digit]").forEach(btn => {
      btn.onclick = () => {
        if (active) this._sendTone(active.callId, btn.dataset.dtmfDigit);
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
        if (target && active?.callId) return this._transfer(active.callId, target);
        return undefined;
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

    // Search: only the list below the field is drawn again
    const searchInput = this.host.querySelector(".phone-search-input");
    if (searchInput) {
      searchInput.addEventListener("input", e => {
        const text = e.target.value;
        this.searchText = text;
        clearTimeout(this._searchDebounceTimer);
        this._searchDebounceTimer = setTimeout(() => this._search(text), 150);
      });
    }

    // History filter buttons
    this.host.querySelectorAll("[data-history-filter]").forEach(button => {
      button.onclick = () => this._filterHistory(button.dataset.historyFilter);
    });

    // Clear history
    this.host.querySelector("[data-clear-history]")?.addEventListener("click", () => {
      this._clearHistory();
    });

    // Add Contact Modal actions
    this.host.querySelector("[data-modal-cancel]")?.addEventListener("click", () => this._closeAddContact());

    this.host.querySelector("[data-modal-place]")?.addEventListener("change", (event) => {
      this.addContactPlace = event.target.value;
      const place = this._contactPlaces().find(({ id }) => id === this.addContactPlace);
      const where = this.host.querySelector("[data-modal-where]");
      if (place && where) where.textContent = whereSaved(place, (key, values) => this.t(key, values));
    });

    const contactNameInput = this.host.querySelector(".phone-modal-name-input");
    contactNameInput?.addEventListener("input", e => { this.contactName = e.target.value; });
    contactNameInput?.addEventListener("keydown", e => {
      if (e.isComposing) return; // Enter ends the word being composed
      if (e.key === "Enter") { e.preventDefault(); this._saveContact(); }
    });
    this.host.querySelector(".phone-modal-card")?.addEventListener("keydown", e => {
      if (e.key === "Escape" && !e.isComposing) { e.stopPropagation(); this._closeAddContact(); }
    });

    this.host.querySelector("[data-modal-save]")?.addEventListener("click", () => this._saveContact());

    return this.container || this.host;
  }

  /** There is no undo, so both ask first. */
  async _clearHistory() {
    const sure = await appDialogs.destructive("All calls are removed from the list, with what was written down of the Assistant's calls. This cannot be undone.",
      { title: "Clear the call history?", labels: { primary: "Clear History", secondary: "Cancel" } });
    if (sure) await this._forget(this.clearHistory({}), "The call history could not be cleared. Try again.");
  }

  async _deleteCall(callId) {
    const call = this.history.find(item => item.callId === callId);
    if (!call) return;
    const sure = await appDialogs.destructive("The call with {name}, {time}, is removed from the list. This cannot be undone.",
      { title: "Delete this call?", vars: { name: peerLabel(call.displayName || call.peerUri), time: callTime(call.createdAt) }, labels: { primary: "Delete", secondary: "Cancel" } });
    if (sure) await this._forget(this.deleteCall({ callId }), "The call could not be deleted. Try again.");
  }

  async _forget(done, failure) {
    try { await done; } catch (error) {
      this.log.warn("Call history was not changed", { code: error.code });
      this.notify(failure, "error");
    }
  }

  /** The keypad, its digits (often a PIN) and a half-typed transfer belong to one call: the next one starts without them. */
  _forgetEndedCall(callId) {
    if (callId === this._drawnCallId) return;
    this._drawnCallId = callId;
    this.inCallKeypadOpen = this.inCallTransferOpen = false;
    this.dtmfSentString = this.transferTarget = "";
  }

  async _sendTone(callId, digit) {
    this.dtmfSentString += digit;
    this._dtmfPlayer.playTone(digit);
    this.render();
    try { await this.rpc("VoipRpc.sendDtmf", { callId, digits: digit }); } catch (error) {
      this.log.warn("A key tone was not sent", { code: error?.code, error: error?.message });
      this.notify("The other side did not get that key. Try again.", "error");
    }
  }

  async _transfer(callId, target) {
    if (this._transferring) return; // a second press must not hand the call on twice
    this._transferring = true;
    try {
      await this.rpc("VoipRpc.transfer", { callId, target });
      this.inCallTransferOpen = false;
      this.transferTarget = "";
      this.notify("The call is being transferred.", "success");
      await this.refresh();
    } catch (error) {
      this.log.warn("Call was not transferred", { code: error?.code, error: error?.message });
      this.notify("The call could not be transferred. Check the number and try again.", "error");
    } finally { this._transferring = false; }
  }

  /** The buttons of the list rows. */
  _bindResults(root) {
    root.querySelectorAll("[data-reload]").forEach(button => { button.onclick = () => this.refresh(); });

    root.querySelectorAll("[data-open-accounts]").forEach(button => {
      button.onclick = () => this.openAccounts({}).catch(error => {
        this.log.warn("Settings did not open", { code: error.code });
        this.notify("Settings could not be opened. Open Settings and choose Online Accounts.", "error");
      });
    });

    root.querySelectorAll("[data-delete-call]").forEach(button => { button.onclick = () => this._deleteCall(button.dataset.deleteCall); });

    root.querySelector("[data-show-more]")?.addEventListener("click", () => this._showMore());

    root.querySelectorAll("[data-call-target]").forEach(button => {
      button.onclick = () => {
        this.number = button.dataset.callTarget;
        this._dial();
      };
    });

    // Star / Favorite toggle buttons
    root.querySelectorAll("[data-toggle-star]").forEach(button => {
      button.onclick = async e => {
        e.stopPropagation();
        const contactId = button.dataset.toggleStar;
        const currentStarred = button.dataset.isStarred === "true";
        try {
          await this.rpc("ContactsRpc.setFavorite", { contactId, starred: !currentStarred });
        } catch (err) {
          this.log.warn("Favorite could not be changed", { code: err.code, error: err.message });
          this.notify("The favorite couldn't be changed. Try again.", "error");
          return;
        }
        await this._loadContacts();
      };
    });

    // Add to Contacts triggers
    root.querySelectorAll("[data-add-contact-num]").forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        return this._openAddContact(btn.dataset.addContactNum);
      };
    });
  }

  /** The list of the open view alone, so that the search field above it keeps the cursor. */
  _drawResults() {
    const results = this.host?.querySelector(".phone-results");
    if (this._phoneDisposed || !results) return;
    results.innerHTML = this._resultsHtml();
    this._bindResults(results);
  }

  _searchBox(placeholder) {
    return `
          <div class="phone-search-box">
            <i class="bi bi-search"></i>
            <input type="text" class="phone-search-input" data-field="search" dir="auto" value="${escapeHtml(this.searchText)}" placeholder="${placeholder}" />
          </div>`;
  }

  _resultsHtml() {
    const query = this.searchQuery;
    if (this.view === "recents") {
      const calls = this.historyFilter === "missed" ? this.history.filter(isMissedCall) : this.history;
      const failed = this._failedHtml(["history"], "Your calls could not be loaded.");
      if (failed && !calls.length) return failed;
      return failed + this._rows(calls) + this._moreHtml("history");
    }
    const failed = this._failedHtml([this.view], "Your contacts could not be loaded.");
    if (failed && !this[this.view].length) return failed;
    return failed + this._contactRows(this[this.view], query ? this.t("No results") : this.view === "favorites" ? this.t("No favorite contacts with phone numbers") : this.t("No contacts with phone numbers found"));
  }

  _moreHtml(name) {
    return this._hasMore(name) ? `<button type="button" class="phone-more" data-show-more>${this.t("Show more")}</button>` : "";
  }

  _renderView() {
    if (this.view === "dialpad") {
      return `
        <div class="phone-dialpad-container">
          ${this._failedHtml(["accounts", "calls"], "The phone service does not answer. Calls may not work.")}${this._noAccountHtml()}
          <div class="phone-suggestions">
            ${this._suggestionsHtml()}
          </div>

          <div class="phone-input-row">
            <input
              type="text"
              class="phone-number"
              data-field="number"
              dir="auto"
              value="${escapeHtml(this.number)}"
              placeholder="${this.t("Enter number or search...")}"
              autofocus
            />
            <button class="phone-backspace-btn" title="${this.t("Backspace (Hold to clear)")}" aria-label="${this.t("Backspace (Hold to clear)")}" ${this.number ? "" : "hidden"}>
              <i class="bi bi-backspace-fill"></i>
            </button>
          </div>

          ${this.numberFromLink && this.numberFromLink === this.number ? `<div class="phone-link-note" role="status">${this.t(FILLED_NOTES[this.numberSource] || FILLED_NOTES.link)}</div>` : ""}

          <div class="phone-keypad os-number-pad">
            ${KEYS.map(([digit, letters]) => `
              <button type="button" class="phone-key" data-key="${digit}">
                <span class="phone-key-digit">${digit}</span>
                <span class="phone-key-letters">${letters}</span>
              </button>
            `).join("")}
          </div>

          <div class="phone-dial-row">
            <button class="phone-dial-btn" data-dial title="${this.t("Call")}" aria-label="${this.t("Call")}">
              <i class="bi bi-telephone-fill"></i>
            </button>
          </div>
        </div>
      `;
    }

    if (this.view === "recents") {
      return `
        <div class="phone-filter-bar">${this._searchBox(this.t("Search call history..."))}
          <div class="phone-filter-pills">
            <button class="phone-filter-pill ${this.historyFilter === "all" ? "active" : ""}" data-history-filter="all">${this.t("All")}</button>
            <button class="phone-filter-pill ${this.historyFilter === "missed" ? "active" : ""}" data-history-filter="missed">${this.t("Missed")}</button>
          </div>
          ${this.history.length > 0 || this.searchQuery || this.historyFilter !== "all" ? `
            <button class="phone-action-btn" data-clear-history title="${this.t("Clear History")}" aria-label="${this.t("Clear History")}" style="border-radius:var(--os-radius-sm);">
              <i class="bi bi-trash3"></i>
            </button>
          ` : ""}
        </div>
        <div class="phone-results">${this._resultsHtml()}</div>
      `;
    }

    if (this.view === "favorites" || this.view === "contacts") {
      return `
        <div class="phone-filter-bar">${this._searchBox(this.view === "contacts" ? this.t("Search contacts...") : this.t("Search favorites..."))}
        </div>
        <div class="phone-results">${this._resultsHtml()}</div>
      `;
    }

    // Voicemail view
    return `
      ${this._failedHtml(["accounts", "voicemail"], "Your voicemail could not be loaded.")}
      <div class="phone-list" ${this.failed.has("accounts") && !this.accounts.length ? "hidden" : ""}>
        ${this.accounts.length ? this.accounts.map(account => {
          const state = this.voicemail.find(item => item.accountId === account.accountId);
          return `
            <div class="phone-row">
              <div class="phone-avatar" style="background:var(--os-info);">
                <i class="bi bi-record-circle"></i>
              </div>
              <div class="phone-row-meta">
                <div class="phone-row-name" data-i18n-skip>${escapeHtml(account.label)}</div>
                <div class="phone-row-sub">
                  ${escapeHtml(state ? this.t("New messages: {fresh}. Saved: {old}.", { fresh: state.newMessages, old: state.oldMessages }) : this.t("Your line has not said yet whether there are messages."))}
                </div>
              </div>
              ${account.voicemail?.enabled && account.voicemail?.target ? `
                <button class="phone-action-btn" data-call-target="${escapeHtml(account.voicemail.target)}" title="${this.t("Call voicemail")}" aria-label="${this.t("Call voicemail")}">
                  <i class="bi bi-telephone-fill"></i>
                </button>
              ` : ""}
            </div>
          `;
        }).join("") : this._noAccountHtml()}
      </div>
    `;
  }

  _rows(calls) {
    if (!calls.length) {
      return `<p style="color:var(--os-text-secondary);text-align:center;padding:32px;">${this.t("No calls found")}</p>`;
    }

    return `
      <div class="phone-list">
        ${calls.map(call => {
          const isIncoming = call.direction === "incoming";
          const isMissed = isMissedCall(call);
          const icon = isMissed
            ? `<i class="bi bi-telephone-x-fill" style="color:var(--os-danger);" title="${this.t("Missed")}"></i>`
            : isIncoming
              ? `<i class="bi bi-telephone-inbound-fill" style="color:var(--os-success);" title="${this.t("Incoming")}"></i>`
              : `<i class="bi bi-telephone-outbound-fill" style="color:var(--os-info);" title="${this.t("Outgoing")}"></i>`;
          const name = peerLabel(call.displayName || call.peerUri), number = peerLabel(call.peerUri);
          const initials = name.slice(0, 2).toUpperCase();
          const isKnownContact = Boolean(call.contactId) || this.contacts.some(c => numbersOf(c).some(({ value }) => digitsOf(value).length > 6 && digitsOf(value) === digitsOf(number))
            || Boolean(call.displayName && c.displayName?.toLowerCase() === call.displayName.toLowerCase()));

          return `
            <div class="phone-row">
              <div class="phone-avatar" data-i18n-skip>${escapeHtml(initials)}</div>
              <div class="phone-row-meta">
                <div class="phone-row-name" style="${isMissed ? "color:var(--os-danger);" : ""}">
                  <span data-i18n-skip>${escapeHtml(name)}</span>
                  ${isMissed ? `<span class="phone-tag-missed">${this.t("Missed")}</span>` : ""}
                </div>
                <div class="phone-row-sub">
                  ${icon}
                  <bdi data-i18n-skip>${escapeHtml(number)}</bdi>
                  ${call.createdAt ? `<span class="phone-row-when">· ${escapeHtml(callTime(call.createdAt))}</span>` : ""}
                  ${call.duration ? `<span class="phone-row-length">· ${callLength(call.duration)}</span>` : ""}
                  ${call.disposition === "rejected" ? `<span>· ${this.t("Declined")}</span>` : ""}
                </div>
              </div>
              ${!isKnownContact && call.peerUri ? `
                <button class="phone-action-btn btn-add-contact" data-add-contact-num="${escapeHtml(number)}" title="${this.t("Add to contacts")}" aria-label="${this.t("Add to contacts")}">
                  <i class="bi bi-person-plus"></i>
                </button>
              ` : ""}
              <button class="phone-action-btn" data-call-target="${escapeHtml(call.peerUri || name)}" title="${this.t("Call back")}" aria-label="${this.t("Call back")}">
                <i class="bi bi-telephone-fill"></i>
              </button>
              <button class="phone-action-btn phone-delete-btn" data-delete-call="${escapeHtml(call.callId)}" title="${this.t("Delete this call")}" aria-label="${this.t("Delete this call")}">
                <i class="bi bi-trash3"></i>
              </button>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  _contactRows(contacts, emptyMsg) {
    if (!contacts.length) {
      return `<p style="color:var(--os-text-secondary);text-align:center;padding:32px;">${emptyMsg}</p>`;
    }

    return `
      <div class="phone-list">
        ${contacts.map(c => {
          const name = c.displayName || this.t("Unknown");
          const numbers = numbersOf(c);
          const initials = name.slice(0, 2).toUpperCase();
          const isStarred = Boolean(c.starred);

          return `
            <div class="phone-row">
              <div class="phone-avatar" data-i18n-skip>${escapeHtml(initials)}</div>
              <div class="phone-row-meta">
                <div class="phone-row-name" data-i18n-skip>${escapeHtml(name)}</div>
                ${numbers.map(({ value, label }) => `<div class="phone-row-number">
                  <span class="phone-row-sub"><bdi>${escapeHtml(value)}</bdi>${numbers.length > 1 && label ? ` <span>· ${escapeHtml(this.t(NUMBER_LABELS[label.toLowerCase()] || label))}</span>` : ""}</span>
                  <button class="phone-action-btn" data-call-target="${escapeHtml(value)}" title="${this.t("Call")}" aria-label="${this.t("Call")}">
                    <i class="bi bi-telephone-fill"></i>
                  </button>
                </div>`).join("")}
              </div>
              <button class="phone-star-btn ${isStarred ? "starred" : ""}" data-toggle-star="${escapeHtml(c.id)}" data-is-starred="${isStarred}" title="${isStarred ? this.t("Unstar") : this.t("Star")}" aria-label="${isStarred ? this.t("Unstar") : this.t("Star")}">
                <i class="bi bi-star${isStarred ? "-fill" : ""}"></i>
              </button>
            </div>
          `;
        }).join("")}
      </div>
    ` + this._moreHtml(this.view);
  }

  /** The places are read first, so that the window says from the start where the contact goes. */
  async _openAddContact(number) {
    try { this.contactSources = await this.rpc("ContactsRpc.listSources", {}); }
    catch (error) { this.contactSources = []; this.log.warn("The places for contacts could not be read", { code: error.code, error: error.message }); }
    this.addContactPlace = null;
    this.addContactModalNumber = number;
    this.contactName = "";
    this.render();
  }

  _closeAddContact() {
    this.addContactModalNumber = null;
    this.render();
  }

  async _saveContact() {
    if (this._savingContact) return; // a second press must not make a second contact
    const name = this.host.querySelector(".phone-modal-name-input")?.value?.trim();
    if (!name) return void this.notify("Please enter a contact name", "warning");
    this._savingContact = true;
    try {
      await this.rpc("ContactsRpc.createContact", { displayName: name, phones: [{ value: this.addContactModalNumber, label: "mobile" }], sourceId: this._contactPlace().id });
      this.notify("Contact created", "success");
      this.addContactModalNumber = null;
      await this._loadContacts();
      await this._loadHistory();
    } catch (err) {
      this.log.warn("Contact could not be saved", { code: err.code, error: err.message });
      this.notify("The contact couldn't be saved. Check what you typed and try again.", "error");
    } finally { this._savingContact = false; }
  }

  _contactPlaces() { return contactPlaces(this.contactSources, (key, values) => this.t(key, values)); }
  _contactPlace() { const places = this._contactPlaces(); return places.find(({ id }) => id === this.addContactPlace) || places.find(({ isDefault }) => isDefault); }

  _renderAddContactModal() {
    const num = this.addContactModalNumber, places = this._contactPlaces(), place = this._contactPlace();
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
            <input type="text" class="phone-modal-input phone-modal-name-input" data-field="contact-name" dir="auto" value="${escapeHtml(this.contactName)}" placeholder="${this.t("e.g. Jane Smith")}" autofocus />
          </div>
          <div class="phone-modal-field">
            ${places.length > 1 ? `<label class="phone-modal-label" for="phone-modal-place">${this.t("Save Contact To")}</label>
            <select id="phone-modal-place" class="phone-modal-input" data-modal-place>${places.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === place.id ? "selected" : ""} ${item.own ? "" : "data-i18n-skip"}>${escapeHtml(item.name)}</option>`).join("")}</select>` : ""}
            <small data-modal-where aria-live="polite">${escapeHtml(whereSaved(place, (key, values) => this.t(key, values)))}</small>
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
    const name = peerLabel(active.displayName || active.peerUri) || this.t("Active Call");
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
                  <strong data-i18n-skip>${escapeHtml(peerLabel(c.displayName || c.peerUri))}</strong>
                  <span style="opacity:0.6;margin-inline-start:6px;">(${this.t(CALL_STATES[c.state] || (c.held ? "On hold" : "Calling..."))})</span>
                </div>
                <div class="phone-leg-btns">
                  ${c.state === "INCOMING" ? `
                    <button class="phone-leg-btn answer" data-call-action="hold-answer" data-call-id="${escapeHtml(c.callId)}">${this.t("Answer & Hold")}</button>
                    <button class="phone-leg-btn reject" data-call-action="reject" data-call-id="${escapeHtml(c.callId)}">${this.t("Decline")}</button>
                  ` : `
                    <button class="phone-leg-btn" data-call-action="swap" data-call-id="${escapeHtml(c.callId)}">${this.t("Switch")}</button>
                    <button class="phone-leg-btn reject" data-call-action="hangup" data-call-id="${escapeHtml(c.callId)}" title="${this.t("End")}" aria-label="${this.t("End")}"><i class="bi bi-telephone-x"></i></button>
                  `}
                </div>
              </div>
            `).join("")}
          </div>
        ` : ""}

        <div class="phone-active-card">
          <div class="phone-active-avatar" data-i18n-skip>${active.avatarUrl ? `<img src="${escapeHtml(active.avatarUrl)}" alt="" style="width:100%;height:100%;border-radius:inherit;object-fit:cover">` : escapeHtml(initials)}</div>
          <div class="phone-active-status ${isHeld ? "held" : ""}">${statusText}</div>
          <h2 class="phone-active-name" data-i18n-skip>${escapeHtml(name)}</h2>
          <div class="phone-active-uri" data-i18n-skip><bdi>${escapeHtml(peerLabel(active.peerUri))}</bdi></div>
          ${agentOwned && active.intent ? `<div class="phone-active-uri" data-i18n-skip>${escapeHtml(active.intent)}</div>` : ""}
          <div class="phone-active-timer">${this._formatElapsed(active.establishedAt)}</div>
          ${[active.muted && this.t("Microphone off"), active.microphoneUnknown && this.t("Not sure whether the other side hears you. Try Mute again."), active.soundOff && this.t("Sound is off")].filter(Boolean).map((text) => `<div class="phone-active-switch">${escapeHtml(text)}</div>`).join("")}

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
              ${active.state === "ESTABLISHED" ? `<button class="phone-active-action-btn" data-call-action="mute" data-call-id="${escapeHtml(active.callId)}">
                <div class="phone-round ${isMuted ? "active" : ""}"><i class="bi bi-mic-${isMuted ? "mute-" : ""}fill"></i></div>
                <span>${isMuted ? this.t("Unmute") : this.t("Mute")}</span>
              </button>` : "" /* only a connected call has a microphone to mute */}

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
              <div class="phone-dtmf-display os-number-pad">${escapeHtml(this.dtmfSentString || " ")}</div>
              <div class="phone-dtmf-grid os-number-pad">
                ${KEYS.map(([k]) => `
                  <button class="phone-dtmf-key" data-dtmf-digit="${k}">${k}</button>
                `).join("")}
              </div>
            </div>
          ` : ""}

          ${this.inCallTransferOpen ? `
            <div class="phone-transfer-drawer">
              <div style="font-size:var(--os-text-sm);font-weight:600;color:var(--os-text-primary);text-align:start;">${this.t("Transfer Call To:")}</div>
              <input type="text" class="phone-transfer-input" data-field="transfer" placeholder="${this.t("Enter extension, number or SIP URI")}" value="${escapeHtml(this.transferTarget)}" autofocus />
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

  /** Enter calls the number the person typed. One a link put there needs the Call button: the Enter that
   *  opened the link, or one more by habit, must not place a call. */
  _dialByKey() {
    if (this.numberFromLink && this.numberFromLink === this.number) return undefined;
    return this._dial();
  }

  notify(message, type = "info") {
    return this.appClient?.notifier?.notify(this.t(message), { type });
  }

  async _dial() {
    const target = this.number.trim();
    if (!target || this._dialling) return; // a second press must not place a second call
    this._dialling = true;
    this.numberFromLink = null;
    try {
      await this.rpc("VoipRpc.dial", { target, accountId: this.selectedAccountId || undefined });
      await this.refresh();
    } catch (error) {
      this.log.warn("Call could not be started", { code: error.code, error: error.message });
      this.notify("The call could not be started. Check your phone account and try again.", "error");
    } finally { this._dialling = false; }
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

    const pressed = `${action} ${callId}`, pressing = (this._pressing ||= new Set());
    if (pressing.has(pressed)) return; // the first press is still on its way
    pressing.add(pressed);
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
      this.log.warn("A call button did not work", { action, code: error?.code, error: error?.message });
      this.notify(CALL_FAILURES[action], "error");
    } finally { pressing.delete(pressed); }
  }

  destroy() {
    if (this._phoneDisposed) return;
    this._phoneDisposed = true;
    if (this._durationTimer) clearTimeout(this._durationTimer);
    if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
    clearTimeout(this._suggestTimer);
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
