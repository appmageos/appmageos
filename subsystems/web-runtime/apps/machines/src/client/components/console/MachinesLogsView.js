
import { escapeHtml } from "@appmage/app-sdk";
export const LOGS_POLL_MS = 5000;
const TAIL = 200;

/** Engine log lines carry no timestamp or level the app can trust; they are shown as they are. */
export function logEntriesFromLines(lines) {
  return (Array.isArray(lines) ? lines : []).map(line => ({ timestamp: "", severity: null, message: String(line) }));
}

/** The lines of NOW that came after BEFORE, an earlier answer (null: all of them). Both are the end of the same log. */
export function linesAfter(before, now) {
  if (!before?.length) return now;
  for (let start = 0; start < before.length; start += 1) {
    const rest = before.length - start;
    if (rest <= now.length && before.slice(start).every((line, at) => line === now[at])) return now.slice(rest);
  }
  return now;
}

/** A filter-only reading of a line's level; never shown as a tag on an engine line. */
export function logSeverity(entry) {
  if (entry?.severity) return entry.severity;
  const text = String(entry?.message || "");
  if (/\b(error|fatal|panic|critical)\b/iu.test(text)) return "error";
  if (/\bwarn(ing)?\b/iu.test(text)) return "warn";
  return "info";
}

/**
 * MachinesLogsView — the last lines of one machine's log, read again every LOGS_POLL_MS while it runs and is looked at.
 * Filter by severity, search, follow the end, copy what is shown, clear, full screen.
 */
export class MachinesLogsView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.component = null;
    this.logs = [];
    this.notice = null;
    this.filterSeverity = "all"; // "all" | "info" | "warn" | "error"
    this.searchQuery = "";
    this.autoScroll = true;
    this.pollTimer = null;
    this._reading = false;
    this._read = null; // the last answer
    this._cleared = null; // the answer that was cleared from the view: only what came after it is shown
    this.logEl = null;
    this._fsHandler = () => {
      const fsBtn = this.container?.querySelector(".action-fs");
      if (fsBtn) {
        const isFs = !!document.fullscreenElement;
        fsBtn.title = isFs ? this.host.t("Exit Fullscreen (Esc)") : this.host.t("Fullscreen (F11)");
        fsBtn.innerHTML = `<i class="bi ${isFs ? "bi-fullscreen-exit" : "bi-arrows-fullscreen"}"></i>`;
      }
    };
  }

  setComponent(component) {
    const health = component?.live?.health;
    if (component && this.component?.id === component.id) {
      // The filter, the search and the place in the lines stay; the lines are read again when the machine's state changed.
      this.component = component;
      if (health === this._health) return;
      this._health = health;
      const dot = this.container?.querySelector?.(".env-dot");
      if (dot) dot.className = `env-dot ${health === "running" ? "running" : ""}`;
      this.fetchLogs();
      return;
    }
    this._health = health;
    this.component = component;
    this.logs = [];
    this._cleared = null;
    this.render();
    this.fetchLogs();
    this.follow();
  }

  /** Read again while the machine runs and somebody looks. */
  follow() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (!document.hidden && this.container?.isConnected !== false && this.component?.live?.health === "running") this.fetchLogs();
    }, LOGS_POLL_MS);
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-logs-container";
    this.container.style.cssText = "display:flex; flex-direction:column; height:100%; background:var(--os-surface-0, #090d16); color:var(--os-text-primary, #f8fafc); position:relative;";
    parentEl.appendChild(this.container);
    document.addEventListener("fullscreenchange", this._fsHandler);
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const compName = this.component?.name || this.host.t("Component");

    // 1. Logs Dedicated Toolbar
    const filterBar = document.createElement("div");
    filterBar.className = "machines-logs-filterbar";
    filterBar.style.cssText = "display:flex; justify-content:space-between; align-items:center; padding:8px 16px; background:var(--machines-sidebar-bg, var(--os-surface-1)); border-bottom:1px solid var(--machines-border); font-size:0.8125rem; gap:12px; flex-shrink:0;";

    const isFs = !!document.fullscreenElement;
    filterBar.innerHTML = `
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="env-dot ${this.component?.live?.health === "running" ? "running" : ""}"></span>
        <strong style="color:var(--os-text-primary); font-weight:700;" data-i18n-skip>${escapeHtml(compName)}</strong>
        <span style="color:var(--machines-muted); font-size:0.75rem;" data-i18n="(Live Logs)">(Live Logs)</span>
        <select class="machines-log-severity" style="background:var(--os-surface-2, #1e293b); color:var(--os-text-primary, #fff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); padding:3px 8px; font-size:0.75rem; margin-inline-start:8px;">
          <option value="all">${escapeHtml(this.host.t("All Severities"))}</option>
          <option value="info">${escapeHtml(this.host.t("Info"))}</option>
          <option value="warn">${escapeHtml(this.host.t("Warnings"))}</option>
          <option value="error">${escapeHtml(this.host.t("Errors"))}</option>
        </select>
      </div>

      <div style="display:flex; align-items:center; gap:8px;">
        <div class="machines-search-wrap" style="padding:2px 8px; font-size:0.75rem; width:180px;">
          <input type="text" class="machines-log-search" placeholder="${escapeHtml(this.host.t("Filter logs..."))}" style="background:transparent; border:none; color:var(--machines-text); width:100%; font-size:0.75rem;" />
        </div>
        <button type="button" class="machines-btn machines-btn-ghost action-autoscroll" style="padding:4px 8px; font-size:0.75rem; color:${this.autoScroll ? "var(--os-accent, #6366f1)" : "inherit"};">
          <i class="bi bi-arrow-down-circle"></i> <span>${escapeHtml(this.host.t(this.autoScroll ? "Auto-scroll: on" : "Auto-scroll: off"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-copy" title="${escapeHtml(this.host.t("Copy Logs"))}" style="padding:4px 8px; font-size:0.75rem;">
          <i class="bi bi-clipboard"></i>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-clear" title="${escapeHtml(this.host.t("Clear View"))}" style="padding:4px 8px; font-size:0.75rem;">
          <i class="bi bi-trash"></i>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-fs" title="${isFs ? escapeHtml(this.host.t("Exit Fullscreen (Esc)")) : escapeHtml(this.host.t("Fullscreen (F11)"))}" style="padding:4px 8px; font-size:0.8125rem;">
          <i class="bi ${isFs ? "bi-fullscreen-exit" : "bi-arrows-fullscreen"}"></i>
        </button>
      </div>
    `;

    filterBar.querySelector(".machines-log-severity")?.addEventListener("change", (e) => {
      this.filterSeverity = e.target.value;
      this.renderLogEntries();
    });

    filterBar.querySelector(".machines-log-search")?.addEventListener("input", (e) => {
      this.searchQuery = e.target.value.toLowerCase();
      this.renderLogEntries();
    });

    const autoBtn = filterBar.querySelector(".action-autoscroll");
    autoBtn?.addEventListener("click", () => {
      this.autoScroll = !this.autoScroll;
      autoBtn.style.color = this.autoScroll ? "var(--os-accent, #6366f1)" : "inherit";
      autoBtn.querySelector("span").textContent = this.host.t(this.autoScroll ? "Auto-scroll: on" : "Auto-scroll: off");
    });

    filterBar.querySelector(".action-copy")?.addEventListener("click", () => {
      const text = this.shownLogs().map(l => l.message).join("\n");
      navigator.clipboard?.writeText(text);
    });

    filterBar.querySelector(".action-clear")?.addEventListener("click", () => {
      this._cleared = this._read;
      this.logs = [];
      this.notice = null;
      this.renderLogEntries();
    });

    filterBar.querySelector(".action-fs")?.addEventListener("click", () => {
      this.toggleFullscreen();
    });

    this.container.appendChild(filterBar);

    // 3. Log Stream Body
    this.logEl = document.createElement("div");
    this.logEl.className = "machines-logs-body";
    this.logEl.style.cssText = `
      flex: 1;
      overflow-y: auto;
      padding: 14px 18px;
      font-family: var(--os-font-mono, monospace);
      font-size: 0.8125rem;
      line-height: 1.5;
      user-select: text;
    `;
    this.container.appendChild(this.logEl);

    this.renderLogEntries();
  }

  toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
    } else {
      this.container?.requestFullscreen?.();
    }
  }

  /** Only what the engine returned for this component (docs/usage.md, "Logs"); never made-up lines. */
  async fetchLogs() {
    const componentId = this.component?.id;
    if (!componentId) return;
    if (this._reading === componentId) { this._readAgain = true; return; }   // the last lines of a machine that just went off
    this._reading = componentId;
    this._readAgain = false;
    try {
      const answer = await this.host.rpc("MachinesComponentRpc.getLogs", { id: componentId, tail: TAIL, scope: "user" });
      if (this.component?.id !== componentId) return;
      const lines = String(answer ?? "").split(/\r?\n/u).filter(Boolean).slice(-TAIL);
      const shown = this._read;
      this._read = lines;
      const fresh = linesAfter(this._cleared, lines);
      if (this.logs.length && shown && shown.join("\n") === lines.join("\n")) return;   // nothing new: selected text stays
      this.logs = logEntriesFromLines(fresh);
      if (this._cleared && !fresh.length) { this.renderLogEntries(); return; }
      this.notice = this.logs.length ? null : this.host.t("The engine returned no log lines for this component.");
    } catch (err) {
      if (this.component?.id !== componentId) return;
      this.logs = [];
      this._read = null;
      const said = this.notice;
      this.notice = this.host.refusal(err, "The log could not be read. It is tried again while the machine runs.");
      if (this.notice !== said) this.log.warn("The log of a machine could not be read", { code: err?.code, error: err?.message });
    } finally {
      if (this._reading === componentId) {
        this._reading = false;
        if (this._readAgain && this.component?.id === componentId) queueMicrotask(() => this.fetchLogs());
      }
    }
    this.renderLogEntries();
  }

  shownLogs() {
    return this.logs.filter(entry => (this.filterSeverity === "all" || logSeverity(entry) === this.filterSeverity) && (!this.searchQuery || entry.message.toLowerCase().includes(this.searchQuery)));
  }

  renderLogEntries() {
    if (!this.logEl) return;
    this.logEl.innerHTML = "";

    const filtered = this.shownLogs();

    if (filtered.length === 0 && this.notice) {
      const note = document.createElement("div");
      note.className = "machines-logs-notice";
      note.style.cssText = "color:var(--os-text-muted, #94a3b8); font-style:italic;";
      note.textContent = this.notice;
      this.logEl.appendChild(note);
      return;
    }

    if (filtered.length === 0) {
      this.logEl.innerHTML = `<div style="color:var(--os-text-muted, #94a3b8); font-style:italic;" data-i18n="No log entries match the current filter.">No log entries match the current filter.</div>`;
      return;
    }

    for (const entry of filtered) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex; gap:12px; margin-bottom:2px; font-variant-numeric:tabular-nums;";

      let color = "#94a3b8";
      if (entry.severity === "error") color = "#ef4444";
      else if (entry.severity === "warn") color = "#f59e0b";
      else if (entry.severity === "info") color = "#38bdf8";

      row.innerHTML = `
        <span style="color:var(--os-text-muted, #64748b); flex-shrink:0;">${escapeHtml(entry.timestamp || "")}</span>
        ${entry.severity ? `<span style="color:${color}; flex-shrink:0; font-weight:600; width:45px;">[${escapeHtml(entry.severity.toUpperCase())}]</span>` : ""}
        <span style="color:var(--os-text-primary, #f8fafc); flex:1; white-space:pre-wrap; word-break:break-all;">${escapeHtml(entry.message)}</span>
      `;
      this.logEl.appendChild(row);
    }

    if (this.autoScroll) {
      this.logEl.scrollTop = this.logEl.scrollHeight;
    }
  }

  destroy() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    document.removeEventListener("fullscreenchange", this._fsHandler);
    this.container?.remove();
  }
}
