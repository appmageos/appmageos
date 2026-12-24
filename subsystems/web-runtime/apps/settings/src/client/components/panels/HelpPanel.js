import { loadUntrustedRenderer, renderUntrusted, safeLink } from "@appmage/app-sdk";
import { HELP_HOME, onlineDocsState, resolveGuideLink } from "./helpers/helpGuide.js";

// System › Help (TASK-903, First-Run spec §8 "offline Help"). Shows the guides installed with
// Settings, read from disk through HelpRpc.getGuide, so Help works without the internet. Links
// to other installed guides open here; web links open in the Browser. The online documentation
// address is the server's (HelpRpc.getOnlineDocsUrl, from OSSupernet.getPortalUrl()), and its
// button follows the one connectivity signal.

export default class HelpPanel {
  get log() {
    return this._log || (this._log = this.shell?.log || new window.Logger("HelpPanel"));
  }

  static id = "help";
  static label = "Help";
  static icon = "bi bi-book-fill";
  static position = 190;
  static adminOnly = false;
  static immediate = true;
  static keywords = ["documentation", "guide", "manual", "docs"];

  constructor() {
    this.history = [];
    this.reference = HELP_HOME;
  }

  async render(shell, container, options = {}) {
    this.shell = shell;
    this.container = container;
    if (typeof options.guide === "string" && options.guide) this.reference = options.guide;
    this.connectivityState = await shell.connectivity?.().catch?.(() => null) ?? null;
    if (!this._unsubscribeConnectivity && typeof shell.onConnectivity === "function") {
      this._unsubscribeConnectivity = shell.onConnectivity((connectivity) => {
        this.connectivityState = connectivity;
        this.renderOnlineState();
      });
    }
    container.innerHTML = `
      <style>
        .help-guide { line-height: 1.55; overflow-wrap: anywhere; }
        .help-guide h1 { font-size: var(--os-text-xl, 1.5rem); margin-block: 0 var(--os-space-3, 12px); }
        .help-guide h2 { font-size: var(--os-text-lg, 1.2rem); margin-block: var(--os-space-4, 16px) var(--os-space-2, 8px); }
        .help-guide h3 { font-size: var(--os-text-md, 1rem); margin-block: var(--os-space-3, 12px) var(--os-space-2, 8px); }
        .help-guide a { color: var(--os-accent, var(--bs-primary)); text-decoration: underline; cursor: pointer; }
        .help-guide a.help-link-none { color: inherit; text-decoration: none; cursor: default; }
        .help-guide code { padding-inline: 4px; border-radius: var(--os-radius-sm, 4px); background: var(--os-surface-2, rgba(127, 127, 127, 0.12)); }
        .help-guide pre { padding: var(--os-space-2, 8px); overflow-x: auto; border-radius: var(--os-radius-sm, 4px); background: var(--os-surface-2, rgba(127, 127, 127, 0.12)); }
        .help-guide table { border-collapse: collapse; }
        .help-guide th, .help-guide td { padding: 4px 8px; border: 1px solid var(--os-border-color, var(--bs-border-color)); }
        .help-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--os-space-2, 8px); }
        .help-toolbar .help-note { flex: 1 1 16rem; margin: 0; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm, 0.875rem); }
      </style>
      <div class="settings-group glass">
        <div class="help-toolbar">
          <button type="button" class="btn btn-sm btn-outline-secondary" id="help-back" hidden data-i18n="Back">${shell.escapeHtml(shell.t("Back"))}</button>
          <p class="help-note" id="help-online-note" role="status" aria-live="polite"></p>
          <button type="button" class="btn btn-sm btn-primary" id="help-online" data-i18n="Read the online documentation">${shell.escapeHtml(shell.t("Read the online documentation"))}</button>
        </div>
      </div>
      <div class="settings-group glass" style="margin-block-start: 16px;">
        <article class="help-guide" id="help-guide" data-i18n-skip aria-busy="true"></article>
      </div>`;
    this.renderOnlineState();
    container.querySelector("#help-online")?.addEventListener("click", () => this.openOnline());
    container.querySelector("#help-back")?.addEventListener("click", () => this.back());
    container.querySelector("#help-guide")?.addEventListener("click", (event) => this.onGuideClick(event));
    await this.showGuide(this.reference);
  }

  save() { /* Help changes nothing to save. */ }

  destroy() {
    this._unsubscribeConnectivity?.();
    this._unsubscribeConnectivity = null;
    this.container = null;
  }

  renderOnlineState() {
    const button = this.container?.querySelector?.("#help-online");
    const note = this.container?.querySelector?.("#help-online-note");
    const state = onlineDocsState(this.connectivityState);
    if (button) button.disabled = !state.enabled;
    if (note) {
      note.textContent = this.shell.t(state.note);
      note.setAttribute("data-i18n", state.note);
    }
  }

  async openOnline() {
    try {
      const answer = await this.shell.rpc("HelpRpc.getOnlineDocsUrl", {});
      if (!answer?.url) throw new Error("No documentation address");
      await this.shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Browser", url: answer.url });
    } catch (error) {
      this.log.warn("Online documentation not opened", { error: error?.message });
      this.shell.showStatus?.(this.shell.t("The online documentation could not be opened."), "error");
    }
  }

  async back() {
    const previous = this.history.pop();
    if (previous) await this.showGuide(previous, { remember: false });
  }

  async onGuideClick(event) {
    const link = event.target?.closest?.("a");
    if (!link) return;
    event.preventDefault();
    const target = resolveGuideLink(link.getAttribute("href"), this.reference);
    if (target.kind === "guide") await this.showGuide(target.reference);
    else if (target.kind === "web") {
      await this.shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Browser", url: target.url })
        .catch((error) => this.log.warn("Link not opened", { error: error?.message }));
    }
  }

  async showGuide(reference, { remember = true } = {}) {
    const article = this.container?.querySelector?.("#help-guide");
    if (!article) return;
    article.setAttribute("aria-busy", "true");
    const answer = await this.shell.rpc("HelpRpc.getGuide", { reference }).catch((error) => {
      this.log.warn("Help guide not read", { reference, error: error?.message });
      return null;
    });
    if (!this.container) return;
    if (!answer?.ok) {
      article.removeAttribute("aria-busy");
      article.innerHTML = `<p data-i18n="This guide could not be opened.">${this.shell.escapeHtml(this.shell.t("This guide could not be opened."))}</p>`;
      return;
    }
    if (remember && this.reference !== answer.reference && article.dataset.reference) this.history.push(this.reference);
    this.reference = answer.reference;
    article.dataset.reference = answer.reference;
    article.innerHTML = await this.guideHtml(answer.markdown);
    for (const link of article.querySelectorAll("a")) {
      const kind = resolveGuideLink(link.getAttribute("href"), this.reference).kind;
      if (kind === "none") link.classList.add("help-link-none");
      else if (kind === "web") link.setAttribute("rel", "noopener noreferrer");
    }
    article.removeAttribute("aria-busy");
    const back = this.container.querySelector("#help-back");
    if (back) back.hidden = this.history.length === 0;
    article.scrollIntoView?.({ block: "start" });
  }

  /** The guide as safe HTML (client core). Pictures point at the website, so they are left out. */
  async guideHtml(markdown) {
    await loadUntrustedRenderer().catch((error) => this.log.warn("Guide renderer not loaded", { error: error?.message }));
    // A link to another guide is a relative .md path; resolveGuideLink decides what a click does.
    return renderUntrusted(markdown, { breaks: false, pictures: false, resolveLink: (href) => (/^[\w./-]+\.md(#[\w-]*)?$/u.test(href) ? href : safeLink(href)) });
  }
}
