import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { question, summary, watched } from "./remoteSignModel.js";

/**
 * The sign that a remote session shows this desktop, for as long as it is open, with the way to end it. Part of the
 * system like the recording indicator: every style has it, and it hides itself without a session.
 */
export class RemoteSessionApplet extends DesktopComponentBase {
  static styles = `
.os-panel-remote-session.hidden { display: none !important; }
.os-panel-remote-session { color: var(--os-indicator-remote, #a855f7) !important; }
.os-panel-remote-session:not(.watched) i { opacity: .7; }`;

  constructor(config = {}) {
    super(config);
    this.sessions = [];
    this._onChanged = (event) => this.apply(event?.sessions);
    this._onConnect = () => this.refresh();
  }

  async render() {
    this.applyStyles("RemoteSessionApplet-style", this.constructor.styles);
    this.element = this.el("button", "os-panel-button os-panel-remote-session hidden");
    this.element.setAttribute("aria-haspopup", "dialog");
    this.icon = this.el("i", "bi bi-cast");
    this.icon.setAttribute("aria-hidden", "true");
    this.element.append(this.icon);
    this.element.addEventListener("click", () => this.ask());
    this.socket?.on?.("remote-sign-changed", this._onChanged);
    this.socket?.on?.("connect", this._onConnect);
    this.refresh();
    return this.element;
  }

  async refresh() {
    const state = await this.rpc("RemoteSignRpc.getSessions").catch(() => null);
    if (state) this.apply(state.sessions);
    return Boolean(state);
  }

  apply(sessions) {
    this.sessions = Array.isArray(sessions) ? sessions : [];
    if (!this.element) return;
    const text = summary(this.sessions, (key, values) => this.t(key, values));
    this.element.classList.toggle("hidden", !text);
    this.element.classList.toggle("watched", watched(this.sessions));
    this.icon.className = `bi ${watched(this.sessions) ? "bi-eye-fill" : "bi-cast"}`;
    this.element.title = text;
    this.element.setAttribute("aria-label", text);
  }

  async ask() {
    if (this.asking) return;
    if (!this.sessions.length) await this.refresh();
    if (this.asking || !this.sessions.length) return;
    this.asking = true;
    const t = (key, values) => this.t(key, values);
    const sessions = this.sessions;
    try {
      const end = await this.confirmDialog(question(sessions, t), {
        title: t("Remote session"),
        labels: { primary: sessions.length > 1 ? t("End all sessions") : t("End session"), secondary: t("Keep open") },
      });
      if (!end) return;
      const results = await Promise.allSettled(sessions.map(({ sessionId }) => this.rpc("RemoteSignRpc.endSession", { sessionId })));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) {
        this.log.warn("A remote session could not be ended", { error: failed.reason?.message });
        await this.alertDialog(t("The remote session could not be ended. Try again."), { title: t("Remote session") });
      }
    } finally {
      this.asking = false;
      this.refresh();
    }
  }

  destroy() {
    this.socket?.off?.("remote-sign-changed", this._onChanged);
    this.socket?.off?.("connect", this._onConnect);
    super.destroy();
  }
}
