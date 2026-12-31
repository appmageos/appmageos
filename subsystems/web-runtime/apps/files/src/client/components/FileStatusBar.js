import { DesktopComponentBase } from "@appmage/app-sdk";
import { fileOutcomeText, fileProgressText, taskOutcome } from "@appmage/app-sdk/tasks";

export class FileStatusBar extends DesktopComponentBase {
  static styles = `
    .ofm-statusbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 16px;
      background: var(--bs-secondary-bg);
      border-block-start: 1px solid var(--fm-border);
      font-size: var(--os-text-xs);
      color: var(--bs-secondary-color);
      min-block-size: 32px;
      user-select: none;
    }
    .ofm-status-left, .ofm-status-right {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .ofm-status-left { min-inline-size: 0; flex: 1 1 auto; }
    .ofm-status-right { flex: 0 0 auto; }
    .ofm-status-task { display: flex; align-items: center; gap: 8px; min-inline-size: 0; flex: 0 1 auto; }
    .ofm-status-task-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ofm-status-progress {
      flex: 0 0 auto;
      inline-size: 96px;
      block-size: 4px;
      border-radius: 2px;
      background: var(--fm-border);
      overflow: hidden;
    }
    .ofm-status-progress > span { display: block; block-size: 100%; background: var(--fm-primary); transition: inline-size var(--os-motion-duration-base); }
    .ofm-status-cancel {
      flex: 0 0 auto;
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-xs);
      background: transparent;
      color: inherit;
      font: inherit;
      padding: 1px 8px;
      cursor: pointer;
    }
    .ofm-status-cancel:hover:not(:disabled) { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
    .ofm-status-cancel:active:not(:disabled) { background: color-mix(in srgb, var(--os-text-primary) 18%, transparent); }
    .ofm-status-cancel:disabled { opacity: 0.5; cursor: default; }
    .ofm-status-term-link {
      padding: 0;
      border: 0;
      background: transparent;
      font: inherit;
      color: var(--fm-primary);
      text-decoration: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .ofm-status-term-link:hover {
      color: var(--fm-primary-hover);
    }
    .ofm-status-spinner {
      display: inline-block;
      inline-size: 12px;
      block-size: 12px;
      border: 2px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.75s linear infinite;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.items = [];
    this.selected = [];
    this.searchLoading = false;
    this.tasks = [];
    this.lastTask = null;
    this.space = null;

    this.applyStyles("FileStatusBar-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("footer", "ofm-statusbar");
    this.render();
    await super.initialize();
  }

  setStats(items, selected) {
    this.items = items;
    this.selected = selected;
    this.render();
  }

  /** The file tasks going on now, the one that just ended (shown for a few seconds), and copies that are still uploading. */
  setTasks(tasks, last = null, uploading = []) {
    this.uploading = uploading;
    this.tasks = tasks;
    this.lastTask = last;
    if (this.container) this.render();
  }

  /** Free space of the disk the shown folder is on; null while it is not known, and then nothing is shown. */
  setSpace(space) {
    const known = Number.isFinite(space?.availableBytes) && space.totalBytes > 0 ? space : null;
    if (known?.availableBytes === this.space?.availableBytes && known?.totalBytes === this.space?.totalBytes) return;
    this.space = known;
    if (this.container) this.render();
  }

  taskText(task) {
    const t = (key, params) => this.t(key, params);
    if (task.type === "compress") return t("Creating the archive");
    if (task.type === "extract") return t("Extracting the archive");
    return fileProgressText(t, task.type, { count: task.metadata?.count, name: task.metadata?.name, phase: task.metadata?.phase });
  }

  renderTask() {
    const task = this.tasks[0];
    if (!task) {
      const last = this.lastTask || this.uploading?.[0];
      if (!last || last.status === "failed" || !["copy", "move", "delete"].includes(last.type)) return null; // a failure has its own dialog
      const done = this.el("span", "ofm-status-task-text", fileOutcomeText((key, params) => this.t(key, params), last.type, taskOutcome(last)));
      done.setAttribute("role", "status");
      return done;
    }
    const row = this.el("div", "ofm-status-task");
    const percent = Number.isFinite(task.progress) ? Math.max(0, Math.min(100, Math.round(task.progress))) : 0;
    const paused = task.status === "paused";
    const detail = [paused ? this.t("Paused") : `${percent}%`, paused ? "" : task.speed, this.tasks.length > 1 ? this.t("{count} more", { count: this.tasks.length - 1 }) : ""].filter(Boolean).join(" · ");
    const text = this.el("span", "ofm-status-task-text", `${this.taskText(task)} · ${detail}`);
    text.title = text.textContent;
    const bar = this.el("div", "ofm-status-progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100"); bar.setAttribute("aria-valuenow", String(percent));
    bar.setAttribute("aria-label", this.taskText(task));
    const fill = this.el("span");
    fill.style.inlineSize = `${percent}%`;
    bar.append(fill);
    const cancel = this.el("button", "ofm-status-cancel", this.t("Cancel"));
    cancel.type = "button";
    cancel.disabled = task.cancellable !== true;
    cancel.addEventListener("click", () => { cancel.disabled = true; void this.app.run("files.task.cancel", { taskId: task.id }); });
    row.append(text, bar, cancel);
    return row;
  }

  setSearchLoading(loading) {
    this.searchLoading = loading;
    this.render();
  }

  /** `partial`: it had found something before it failed. The code is for the state and the log, not for the screen. */
  setSearchError(code, { partial = false } = {}) {
    this.searchError = code ? { partial } : null;
    if (this.container) this.render();
  }

  render() {
    this.container.replaceChildren();

    const left = this.el("div", "ofm-status-left");
    if (this.searchError) {
      const error = this.el("span", "text-danger", this.searchError.partial ? this.t("The search stopped early. Some results may be missing.") : this.t("The search didn't work."));
      error.setAttribute("role", "alert");
      left.append(error);
    } else if (this.searchLoading) {
      const spinner = this.el("div", "ofm-status-spinner");
      const text = this.el("span", "", this.t("Searching directory..."));
      left.append(spinner, text);
    } else if (this.selected.length > 0) {
      const count = this.selected.length;
      const totalSize = this.selected.reduce((acc, curr) => acc + (curr.size || 0), 0);
      const sizeStr = this.app.browser.formatBytes(totalSize);
      left.appendChild(this.el("span", "", this.t("{count} selected ({size})", { count, size: sizeStr })));
    } else {
      const count = this.items.length;
      left.appendChild(this.el("span", "", this.t("Items in this folder: {count}", { count })));
    }
    const task = this.renderTask();
    if (task) left.append(task);
    this.container.appendChild(left);

    const right = this.el("div", "ofm-status-right");
    
    // Disk info
    if (this.space) right.appendChild(this.el("span", "ofm-status-space", this.t("Free space: {free} of {total}", { free: this.app.browser.formatBytes(this.space.availableBytes), total: this.app.browser.formatBytes(this.space.totalBytes) })));

    // Terminal Toggle Link
    const termLink = this.el("button", "ofm-status-term-link");   // a button: Tab reaches it
    termLink.type = "button";
    const termKey = this.app.terminalExpanded ? "Close Terminal" : "Open Terminal";
    const termIcon = this.app.terminalExpanded ? "terminal-fill" : "terminal";
    termLink.innerHTML = `<i class="bi bi-${termIcon}"></i> <span data-i18n="${termKey}">${this.t(termKey)}</span>`;
    termLink.addEventListener("click", async () => {
      // the same verified executor path as the contract command; a failure is logged and recorded by run(), never thrown here
      await this.app.run("files.terminal.set-open", { open: !this.app.terminalExpanded });
      this.render();
    });
    right.appendChild(termLink);

    this.container.appendChild(right);
    return this.container;
  }

  async renderElement() {
    return this.container;
  }
}
