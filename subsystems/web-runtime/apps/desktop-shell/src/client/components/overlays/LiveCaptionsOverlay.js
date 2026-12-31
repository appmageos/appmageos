// LiveCaptionsOverlay -- live captions on screen (Settings > Accessibility).
//
// The server (LiveCaptionService) turns the computer's sound or the microphone into text and
// sends "live-captions:text"; this draws the last two lines near the bottom of the screen, over
// everything, click-through. A badge says whether captions are listening and to what, for as
// long as audio is being captured. Nothing is drawn while captions are off.
export const LIVE_CAPTION_STYLES = `
  .os-captions { position: fixed; inset-inline: 0; inset-block-end: 88px; display: flex; justify-content: center;
    pointer-events: none; z-index: 14400; }
  .os-captions[hidden] { display: none; }
  .os-captions-box { max-inline-size: min(900px, calc(100vw - 32px)); box-sizing: border-box; padding: 10px 16px 12px;
    border-radius: var(--os-radius-lg, 12px); background: color-mix(in srgb, var(--os-scrim-color, #000) 82%, transparent); color: var(--os-on-color, #fff);
    font-size: clamp(18px, 1.6vw, 26px); line-height: 1.35; font-weight: 500; text-align: start;
    box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.35)); }
  .os-captions-badge { display: flex; align-items: center; gap: 6px; font-size: var(--os-text-xs, 12px); font-weight: 600; letter-spacing: .02em;
    color: color-mix(in srgb, var(--os-on-color, #fff) 78%, transparent); margin-block-end: 4px; }
  .os-captions-badge::before { content: ""; inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--os-danger, #ff4d4f); flex: none; }
  .os-captions[data-listening="false"] .os-captions-badge::before { background: color-mix(in srgb, var(--os-on-color, #fff) 45%, transparent); }
  .os-captions-line { margin: 0; overflow-wrap: anywhere; }
  .os-captions-line.is-partial { color: color-mix(in srgb, var(--os-on-color, #fff) 86%, transparent); }
  :root[data-contrast="high"] .os-captions-box { background: var(--os-scrim-color, #000); border: 2px solid var(--os-on-color, #fff); }
`;

const EVENTS = ["live-captions:state", "live-captions:text", "SETTINGS_CHANGED"];
const SHOWN_LINES = 2;
const IDLE_HIDE_MS = 8000;

/** The text to show: the last finished lines, then the line being spoken. */
export function captionView({ lines = [], partial = "" } = {}, shown = SHOWN_LINES) {
  const all = [...lines.map((text) => ({ text, partial: false })), ...(partial ? [{ text: partial, partial: true }] : [])];
  return all.slice(-shown);
}

export function badgeText(state = {}, t = (key) => key) {
  if (state.error) return t("Captions can't listen right now");
  const what = state.source === "microphone" ? t("the microphone") : t("this computer's sound");
  return state.listening ? `${t("Live captions")} · ${t("listening to")} ${what}` : `${t("Live captions")} · ${t("starting")}`;
}

export class LiveCaptionsOverlay {
  constructor({ mountRoot, socket, rpc = null, t = (key) => key }) {
    this.socket = socket;
    this.rpc = rpc;
    this.t = t;
    this.state = { enabled: false, listening: false, source: "system", lines: [], partial: "" };
    this.layer = document.createElement("div");
    this.layer.className = "os-captions";
    this.layer.hidden = true;
    const style = document.createElement("style");
    style.textContent = LIVE_CAPTION_STYLES;
    this.layer.appendChild(style);
    this.box = document.createElement("div");
    this.box.className = "os-captions-box";
    this.box.setAttribute("role", "log");
    this.box.setAttribute("aria-live", "polite");
    this.box.setAttribute("aria-label", t("Live captions"));
    this.layer.appendChild(this.box);
    mountRoot.appendChild(this.layer);
    this._handlers = EVENTS.map((event) => [event, (payload) => this.handle(event, payload)]);
    for (const [event, handler] of this._handlers) this.socket?.on?.(event, handler);
    this._load();
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  async _load() {
    if (typeof this.rpc !== "function") return;
    try {
      const state = await this.rpc("LiveCaptionRpc.getState", {});
      if (state) this.handle("live-captions:state", state);
    } catch (error) {
      this.log.debug?.("Live captions state not read", { error: error?.message });
    }
  }

  handle(event, payload = {}) {
    if (event === "SETTINGS_CHANGED") {
      if (payload?.name === "accessibility" && payload.settings?.liveCaptions === false) {
        this.state = { ...this.state, enabled: false, listening: false, lines: [], partial: "" };
        this.render();
      }
      return;
    }
    if (event === "live-captions:state") {
      this.state = { ...this.state, ...payload };
    } else if (event === "live-captions:text") {
      this.state = { ...this.state, enabled: true, listening: true, lines: payload.lines || this.state.lines, partial: payload.partial ?? "" };
      this._lastTextAt = Date.now();
      this._armIdle();
    }
    this.render();
  }

  _armIdle() {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      // Quiet for a while: keep the badge, drop the old words.
      this.state = { ...this.state, lines: [], partial: "" };
      this.render();
    }, IDLE_HIDE_MS);
  }

  render() {
    const on = Boolean(this.state.enabled);
    this.layer.hidden = !on;
    this.layer.dataset.listening = String(Boolean(this.state.listening));
    if (!on) {
      this.box.replaceChildren();
      return;
    }
    const badge = document.createElement("div");
    badge.className = "os-captions-badge";
    badge.textContent = badgeText(this.state, this.t);
    const rows = captionView(this.state).map((line) => {
      const p = document.createElement("p");
      p.className = `os-captions-line${line.partial ? " is-partial" : ""}`;
      p.textContent = line.text; p.dataset.i18nSkip = "";
      return p;
    });
    this.box.replaceChildren(badge, ...rows);
  }

  dispose() {
    clearTimeout(this._idleTimer);
    for (const [event, handler] of this._handlers || []) this.socket?.off?.(event, handler);
    this.layer?.remove();
  }
}
