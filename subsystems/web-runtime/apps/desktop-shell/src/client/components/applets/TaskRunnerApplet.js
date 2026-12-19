import { DesktopComponentBase } from "@appmage/app-sdk/component";

export class TaskRunnerApplet extends DesktopComponentBase {
  static styles = `
    .os-panel-task-runner-host {
      display: inline-flex;
      align-items: center;
      position: relative;
    }
    .os-task-runner-btn {
      position: relative;
      background: transparent;
      border: 0;
      border-radius: var(--os-button-radius);
      color: var(--os-text-primary, var(--bs-body-color));
      padding: 4px 8px;
      font-size: var(--os-button-size);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      min-width: 32px;
      height: var(--os-button-height);
      transition: all var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
    }
    .os-task-runner-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      color: var(--bs-primary, #a855f7);
    }
    .os-task-runner-btn.is-running {
      color: var(--bs-primary, #a855f7);
      background: color-mix(in srgb, var(--os-accent) 14%, transparent);
      box-shadow: 0 0 12px color-mix(in srgb, var(--os-accent) 35%, transparent);
      animation: task-pulse-glow 2s infinite ease-in-out;
    }
    .os-task-runner-btn.just-completed {
      color: var(--os-success) !important;
      background: color-mix(in srgb, var(--os-success) 18%, transparent) !important;
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-success) 50%, transparent) !important;
      animation: task-flash-success var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }
    .os-task-runner-btn.has-failed {
      color: var(--os-danger) !important;
      background: color-mix(in srgb, var(--os-danger) 18%, transparent) !important;
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-danger) 50%, transparent) !important;
      animation: task-shake-danger var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }
    .task-runner-badge {
      position: absolute;
      top: -3px;
      right: -3px;
      font-size: calc(var(--os-text-base) * 0.643);
      font-weight: 700;
      min-width: 14px;
      height: 14px;
      padding: 0 3px;
      border-radius: var(--os-radius-sm);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--os-accent, var(--bs-primary, #8b5cf6));
      color: var(--os-on-color);
      box-shadow: 0 1px 4px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
    }
    .task-icon-spin {
      display: inline-block;
      animation: task-spin 1.4s linear infinite;
    }
    @keyframes task-spin {
      100% { transform: rotate(360deg); }
    }
    @keyframes task-pulse-glow {
      0%, 100% { box-shadow: 0 0 4px color-mix(in srgb, var(--os-accent) 20%, transparent); }
      50% { box-shadow: 0 0 14px 2px color-mix(in srgb, var(--os-accent) 50%, transparent); }
    }
    @keyframes task-flash-success {
      0% { transform: scale(0.9); }
      50% { transform: scale(1.15); box-shadow: 0 0 20px color-mix(in srgb, var(--os-success) 60%, transparent); }
      100% { transform: scale(1); }
    }
    @keyframes task-shake-danger {
      0%, 100% { transform: translateX(0); }
      20%, 60% { transform: translateX(-3px); }
      40%, 80% { transform: translateX(3px); }
    }
  `;

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.tasks = [];
    this.interactions = [];
    this.prevRunningCount = 0;
    this.prevFailedCount = 0;
    this.flashTimeout = null;
    this.applyStyles("TaskRunnerApplet-style", this.constructor.styles);
  }

  async render() {
    this.element = this.el("div", "os-panel-task-runner-host");
    this.element.style.order = "30";
    this.element.id = "panel-task-runner-host";

    this.renderButton();

    // Initial load -- fire-and-forget. TaskRunnerService is a deferred
    // (non-boot-critical) service; awaiting its RPCs here blocked the whole
    // panel from painting for ~5s during the deferred-init window.
    Promise.all([
      this.rpc("TaskRunnerRpc.listTasks").catch(() => []),
      this.rpc("TaskRunnerRpc.listInteractions").catch(() => [])
    ]).then(([tasks, interactions]) => {
      this.tasks = tasks;
      this.interactions = interactions;
      this.updateState();
    }).catch(() => {});

    // Socket subscriptions
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.on("task-list-updated", (tasks) => {
        const systemTasks = this.tasks.filter(task => task.systemJob);
        const localTasks = Array.isArray(tasks) ? tasks : [];
        const localIds = new Set(localTasks.map(task => task.id));
        this.tasks = [...localTasks, ...systemTasks.filter(task => !localIds.has(task.id))];
        this.updateState();
      });
      socket.on("task-progress", (updatedTask) => {
        const idx = this.tasks.findIndex(t => t.id === updatedTask.id);
        if (idx !== -1) {
          this.tasks[idx] = updatedTask;
        } else {
          this.tasks.unshift(updatedTask);
        }
        this.updateState();
      });
      socket.on("root-interactions-changed", (requests) => {
        this.interactions = Array.isArray(requests) ? requests : [];
        this.updateState();
      });
    }

    return this.element;
  }

  isTaskForCentralRunner(t) {
    if (!t) return false;
    if (t.channel && t.channel !== "tasks") return false;
    return !t.hiddenFromTaskRunner;
  }

  renderButton() {
    if (!this.element) return;

    const centralTasks = this.tasks.filter(t => this.isTaskForCentralRunner(t));
    const activeTasks = centralTasks.filter(t => t.status === "running" || t.status === "pending" || t.status === "paused");
    const attentionCount = (this.interactions || []).length;
    const isRunning = activeTasks.length > 0;
    const stateKey = `${isRunning ? "running" : attentionCount > 0 ? "attention" : "idle"}:${activeTasks.length + attentionCount}`;

    if (!this.buttonEl) {
      this.element.replaceChildren();
      this.buttonEl = this.button("os-task-runner-btn", "", () => {
        if (this.panel?.toggleShellOverlay) {
          this.panel.toggleShellOverlay("tasks");
        } else if (this.panel?.openShellOverlay) {
          this.panel.openShellOverlay("tasks");
        }
      });
      this.element.appendChild(this.buttonEl);
      this._lastStateKey = null;
    }

    if (this._lastStateKey === stateKey) {
      return;
    }
    this._lastStateKey = stateKey;

    if (isRunning) {
      this.buttonEl.className = "os-task-runner-btn is-running";
      this.buttonEl.innerHTML = `
        <i class="bi bi-arrow-repeat task-icon-spin"></i>
        <span class="task-runner-badge">${activeTasks.length + attentionCount}</span>
      `;
      this.buttonEl.title = `${activeTasks.length} background task(s) active`;
    } else if (attentionCount > 0) {
      this.buttonEl.className = "os-task-runner-btn has-failed";
      this.buttonEl.innerHTML = `
        <i class="bi bi-exclamation-triangle-fill"></i>
        <span class="task-runner-badge" style="background:var(--os-danger);">${attentionCount}</span>
      `;
      this.buttonEl.title = `${attentionCount} action(s) required`;
    } else {
      this.buttonEl.className = "os-task-runner-btn";
      this.buttonEl.innerHTML = `<i class="bi bi-clock-history"></i>`;
      this.buttonEl.title = this.t("Background tasks");
    }

    this.buttonEl.setAttribute("aria-label", this.buttonEl.title);
  }

  updateState() {
    const centralTasks = this.tasks.filter(t => this.isTaskForCentralRunner(t));
    const activeTasks = centralTasks.filter(t => t.status === "running" || t.status === "pending" || t.status === "paused");
    const failedTasks = centralTasks.filter(t => t.status === "failed");
    const runningCount = activeTasks.length;
    const failedCount = failedTasks.length;

    if (this.prevRunningCount > 0 && runningCount === 0 && failedCount <= this.prevFailedCount) {
      this.triggerFlash("just-completed");
    } else if (failedCount > this.prevFailedCount) {
      this.triggerFlash("has-failed");
    }

    this.prevRunningCount = runningCount;
    this.prevFailedCount = failedCount;

    this.renderButton();
  }

  triggerFlash(className) {
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    const btn = this.buttonEl || this.element?.querySelector(".os-task-runner-btn");
    if (btn) {
      btn.classList.add(className);
      this.flashTimeout = setTimeout(() => {
        btn.classList.remove(className);
      }, 3000);
    }
  }

  destroy() {
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    super.destroy();
  }
}
