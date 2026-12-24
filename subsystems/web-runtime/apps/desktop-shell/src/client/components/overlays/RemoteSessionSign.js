import { RemoteSessionApplet } from "../applets/RemoteSessionApplet.js";

const RETRY_MS = 5000;

/** The panel's sign of an open remote session, in a small surface of its own where no panel shows it (RemoteSignSurfaces). */
export class RemoteSessionSign extends RemoteSessionApplet {
  static styles = `${RemoteSessionApplet.styles}
.os-remote-sign { position: fixed; inset: 0; display: flex; justify-content: center; }
.os-remote-sign .os-panel-remote-session { inline-size: auto; max-inline-size: 100%; block-size: 32px; gap: 8px; padding-inline: 14px;
  display: inline-flex; align-items: center; border: 1px solid var(--os-border-color); border-radius: var(--os-radius-pill); background: var(--os-surface-raised); cursor: pointer; }
.os-remote-sign .os-panel-remote-session:hover { background: linear-gradient(var(--os-hover-bg), var(--os-hover-bg)), var(--os-surface-raised) !important; }
.os-remote-sign .os-remote-sign-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--os-text-primary); font-size: var(--os-text-sm); }
.os-remote-sign .os-panel-remote-session:focus-visible { outline: 2px solid var(--os-accent); outline-offset: -3px; }`;

  async render() {
    const button = await super.render();
    this.label = this.el("span", "os-remote-sign-label");
    this.label.textContent = this.t("Remote session");
    button.append(this.label);
    // This surface exists only because a session is open: it says so at once, before it knows more.
    button.title = this.label.textContent;
    button.setAttribute("aria-label", this.label.textContent);
    button.classList.remove("hidden");
    const place = this.el("main", "os-remote-sign");
    place.append(button);
    return place;
  }

  async refresh() {
    clearTimeout(this._retry);
    const known = await super.refresh();
    if (!known && !this._componentDisposed) this._retry = setTimeout(() => this.refresh(), RETRY_MS);
    return known;
  }

  destroy() {
    clearTimeout(this._retry);
    super.destroy();
  }

  onLanguageChanged() {
    if (this.label) this.label.textContent = this.t("Remote session");
    this.apply(this.sessions);
  }
}
