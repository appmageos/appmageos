// Settings > Recent changes -- the settings history behind "undo that". Each change
// shows what it was, the value before and after, when, and who made it (you or the Assistant),
// with Undo. Reads and undoes through the same OSConfigurationRpc methods the Assistant uses.
const STYLE_ID = "settings-recent-changes-style";
const STYLES = `
  .rcp { display: flex; flex-direction: column; gap: var(--os-space-3); }
  .rcp-list { display: flex; flex-direction: column; gap: var(--os-space-2); }
  .rcp-row { display: flex; align-items: center; gap: var(--os-space-3); }
  .rcp-main { flex: 1 1 auto; min-inline-size: 0; display: flex; flex-direction: column; gap: var(--os-space-1); }
  .rcp-what { font-weight: 600; font-size: var(--os-text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rcp-values { font-size: var(--os-text-xs); color: var(--os-text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rcp-meta { font-size: var(--os-text-xs); color: var(--os-text-secondary); display: flex; gap: var(--os-space-2); align-items: center; flex-wrap: wrap; }
  .rcp-by { display: inline-flex; align-items: center; gap: var(--os-space-1); }
  .rcp-by[data-by="assistant"] { color: var(--os-accent-default); }
  .rcp-undone { opacity: .6; }
  @media (max-width: 520px) { .rcp-row { flex-wrap: wrap; } }
`;

export default class RecentChangesPanel {
  static id = "recent-changes";
  static label = "Recent Changes";
  static icon = "bi bi-clock-history";
  static position = 990;
  static adminOnly = false;
  static immediate = true;

  get log() {
    return this.shell?.log || (this._log ||= new window.Logger("RecentChangesPanel"));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    return window.translationManager?.t ? window.translationManager.t(key, replacements) : key;
  }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES;
      document.head.appendChild(style);
    }
    const data = await shell.rpc("OSConfigurationRpc.listSettingsChanges", { limit: 30 }).catch((error) => {
      this.log.warn("Recent settings changes unavailable", { error: error?.message });
      return null;
    });
    this.changes = Array.isArray(data?.changes) ? data.changes : [];
    this.draw();
  }

  draw() {
    const esc = (v) => this.shell.escapeHtml(String(v ?? ""));
    const when = (iso) => {
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    };
    const row = (entry) => {
      const first = entry.changes[0] || {};
      const what = entry.changes.map((c) => c.label || c.setting).join(", ");
      const values = entry.changes.length === 1 && !first.note ? `${first.from} → ${first.to}` : this.t("{count} settings", { count: entry.changes.length });
      const by = entry.by === "assistant" ? `<span class="rcp-by" data-by="assistant"><i class="bi bi-stars"></i>${esc(this.t("Assistant"))}</span>`
        : `<span class="rcp-by" data-by="you"><i class="bi bi-person"></i>${esc(this.t("You"))}</span>`;
      const undoLabel = entry.undoOf ? this.t("Redo") : this.t("Undo");
      return `
        <div class="os-list-row rcp-row ${entry.undone ? "rcp-undone" : ""}" data-change-row data-id="${esc(entry.id)}">
          <div class="rcp-main">
            <span class="rcp-what" title="${esc(what)}">${esc(what)}</span>
            <span class="rcp-values" title="${esc(values)}">${esc(values)}</span>
            <span class="rcp-meta">${by}<span>${esc(when(entry.at))}</span>${entry.undone ? `<span>${esc(this.t("Undone"))}</span>` : ""}</span>
          </div>
          ${entry.undone ? "" : `<button class="os-button os-button-sm" data-undo-change="${esc(entry.id)}"><i class="bi bi-arrow-counterclockwise"></i> ${esc(undoLabel)}</button>`}
        </div>`;
    };
    this.container.innerHTML = `
      <div class="rcp" data-recent-changes-panel>
        <header class="os-page-header">
          <h2 class="os-page-title">${esc(this.t("Recent Changes"))}</h2>
          <p class="os-page-subtitle">${esc(this.t("Settings you or the Assistant changed lately. Undo puts a setting back the way it was."))}</p>
        </header>
        ${this.changes.length ? `<section class="os-card rcp-list">${this.changes.map(row).join("")}</section>`
          : `<div class="os-empty"><i class="bi bi-clock-history os-empty-icon"></i><div class="os-empty-title">${esc(this.t("No recent changes"))}</div></div>`}
      </div>`;
    this.container.querySelectorAll("[data-undo-change]").forEach((button) => {
      button.addEventListener("click", () => this.undo(button.dataset.undoChange, button));
    });
  }

  /** Nothing to save: each Undo applies at once. */
  async save() {
    return true;
  }

  async undo(id, button) {
    button.disabled = true;
    try {
      const result = await this.shell.rpc("OSConfigurationRpc.undoSettingsChange", { id });
      if (!result?.ok) {
        this.log.warn("Undo did not apply", { id, code: result?.code });
        this.shell.showStatus?.(result?.error || this.t("Could not undo that change"), "warning");
      } else {
        this.shell.showStatus?.(this.t("Change undone."), "success");
      }
    } catch (error) {
      this.log.warn("Undo failed", { id, error: error?.message });
      this.shell.showStatus?.(this.t("Could not undo that change"), "error");
    }
    await this.render(this.shell, this.container);
  }
}
