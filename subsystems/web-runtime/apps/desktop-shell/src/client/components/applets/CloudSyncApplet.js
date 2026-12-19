import { DesktopComponentBase } from "@appmage/app-sdk/component";

export class CloudSyncApplet extends DesktopComponentBase {
  static styles = `
    .cloud-sync-applet-host {
      display: inline-flex;
      align-items: center;
      position: relative;
    }
    .cloud-sync-btn {
      position: relative;
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-sm);
      color: var(--os-text-primary, var(--bs-body-color));
      padding: 0;
      font-size: var(--os-text-base);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      width: 32px;
      min-width: 32px;
      height: 32px;
      transition: all var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
    }
    .cloud-sync-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      color: var(--bs-primary, #38bdf8);
    }
    .cloud-sync-btn.is-syncing {
      color: var(--os-info);
      background: color-mix(in srgb, var(--os-info) 14%, transparent);
      box-shadow: 0 0 12px color-mix(in srgb, var(--os-info) 35%, transparent);
      animation: sync-pulse-glow 2s infinite ease-in-out;
    }
    .cloud-sync-btn.just-synced {
      color: var(--os-success) !important;
      background: color-mix(in srgb, var(--os-success) 18%, transparent) !important;
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-success) 50%, transparent) !important;
      animation: sync-flash-success var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }
    .cloud-sync-btn.has-error {
      color: var(--os-danger) !important;
      background: color-mix(in srgb, var(--os-danger) 18%, transparent) !important;
      box-shadow: 0 0 16px color-mix(in srgb, var(--os-danger) 50%, transparent) !important;
      animation: sync-shake-danger var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }
    .sync-badge {
      position: absolute;
      top: 0;
      right: 0;
      font-size: calc(var(--os-text-base) * 0.571);
      font-weight: 700;
      min-width: 13px;
      height: 13px;
      padding: 0 2px;
      border-radius: var(--os-radius-pill);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--os-info);
      color: var(--os-on-color);
      box-shadow: 0 1px 4px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
    }
    .sync-icon-spin {
      display: inline-block;
      animation: sync-spin 1.4s linear infinite;
    }
    @keyframes sync-spin {
      100% { transform: rotate(360deg); }
    }
    @keyframes sync-pulse-glow {
      0%, 100% { box-shadow: 0 0 4px color-mix(in srgb, var(--os-info) 20%, transparent); }
      50% { box-shadow: 0 0 14px 2px color-mix(in srgb, var(--os-info) 50%, transparent); }
    }
    @keyframes sync-flash-success {
      0% { transform: scale(0.9); }
      50% { transform: scale(1.15); box-shadow: 0 0 20px color-mix(in srgb, var(--os-success) 60%, transparent); }
      100% { transform: scale(1); }
    }
    @keyframes sync-shake-danger {
      0%, 100% { transform: translateX(0); }
      20%, 60% { transform: translateX(-3px); }
      40%, 80% { transform: translateX(3px); }
    }
  `;

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.syncState = { status: "up-to-date", activeCount: 0 };
    // Whether any sync policy exists: null until the first read. With none, nothing is synced, so the
    // icon must not say "All cloud files synchronized".
    this.syncConfigured = null;
    this.activeSyncTasks = new Set();
    // A terminal watcher event can arrive just before the durable ledger read
    // observes the same write. Remember it so that one stale reconciliation
    // cannot resurrect a completed job and leave the icon spinning forever.
    this.terminalSyncTasks = new Set();
    this.flashTimeout = null;
    this.applyStyles("CloudSyncApplet-style", this.constructor.styles);
  }

  async render() {
    this.element = this.el("div", "cloud-sync-applet-host");
    this.element.style.order = "32";
    this.element.id = "panel-cloud-sync-host";

    // Neutral until the policies are known: a green tick claims files are synced.
    const button = this.button("cloud-sync-btn", '<i class="bi bi-cloud"></i>', () => {
      if (this.panel?.toggleShellOverlay) {
        this.panel.toggleShellOverlay("cloudsync");
      } else if (this.panel?.openShellOverlay) {
        this.panel.openShellOverlay("cloudsync");
      }
    });
    button.title = this.t("Cloud Synchronization");
    button.setAttribute("aria-label", (globalThis.translationManager?.t("Cloud Synchronization") ?? "Cloud Synchronization"));
    this.element.appendChild(button);

    // Initial check -- fire-and-forget. Hits TaskRunnerRpc / StorageRpc,
    // whose services are deferred (non-boot-critical); awaiting here blocked
    // the panel from painting for ~7s during the deferred-init window.
    this.reconcileAuthoritativeState().catch(() => {});

    // The panel can render before ApplicationClient publishes its socket.
    // Retry only listener attachment (never task state polling) until the
    // transport exists, then immediately reconcile the durable ledger.
    this.setupSocketListeners();

    return this.element;
  }

  setupSocketListeners() {
    if (this._socketBound) return;
    const socket = this.socket;
    if (!socket) {
      if (!this._socketBindRetry) {
        this._socketBindRetry = setInterval(() => this.setupSocketListeners(), 100);
      }
      return;
    }
    this._socketBound = true;
    this._socket = socket;
    if (this._socketBindRetry) {
      clearInterval(this._socketBindRetry);
      this._socketBindRetry = null;
    }
      this._onTaskProgress = (task) => {
        if (this.isSyncTask(task)) {
          const isSyncing = task.status === "running" || task.status === "pending";
          if (isSyncing) {
            // A terminal event is irreversible for one task id. Socket replay
            // or a lagging ledger snapshot must never restart its animation.
            if (this.terminalSyncTasks.has(task.id)) return;
            this.activeSyncTasks.add(task.id);
          } else {
            this.terminalSyncTasks.add(task.id);
            this.activeSyncTasks.delete(task.id);
          }
          this.syncState.activeCount = this.activeSyncTasks.size;
          this.setSyncStatus(this.activeSyncTasks.size ? "syncing" : (task.status === "failed" ? "error" : "up-to-date"));
          // Terminal events are the trigger; the durable task ledger is the
          // authority. Reconcile once so a missed/out-of-order earlier event
          // cannot leave a different task id spinning forever.
          if (!isSyncing) void this.reconcileAuthoritativeState();
        }
      };
      this._onTaskListUpdated = (tasks) => {
        if (!Array.isArray(tasks)) return;
        for (const task of tasks) {
          if (this.isSyncTask(task) && task.status !== "running" && task.status !== "pending") {
            this.terminalSyncTasks.add(task.id);
          }
        }
        const syncTasks = tasks.filter(t => this.isSyncTask(t) && (t.status === "running" || t.status === "pending") && !this.terminalSyncTasks.has(t.id));
        const latestSync = tasks.filter(t => this.isSyncTask(t)).sort((a,b)=>(b.startTime||0)-(a.startTime||0))[0];
        this.activeSyncTasks = new Set(syncTasks.map(task => task.id));
        this.syncState.activeCount = syncTasks.length;
        this.setSyncStatus(syncTasks.length > 0 ? "syncing" : (latestSync?.status === "failed" ? "error" : "up-to-date"));
      };

      socket.on("task-progress", this._onTaskProgress);
      socket.on("task-list-updated", this._onTaskListUpdated);
      this._onSocketConnect = () => { void this.reconcileAuthoritativeState(); };
      socket.on("connect", this._onSocketConnect);
      this._onPoliciesChanged = policies => {
        if (!Array.isArray(policies)) return;
        this.syncConfigured = policies.length > 0;
        const enabled=policies.filter(policy=>policy.enabled!==false);
        const isQueuedOrSyncing = enabled.some(policy => policy.dirty || policy.state === "queued" || policy.state === "syncing");
        const issue=enabled.some(policy=>["suspended","needs-initialization"].includes(policy.state));
        if (isQueuedOrSyncing) {
          this.setSyncStatus("syncing");
        } else if (!this.activeSyncTasks.size) {
          this.setSyncStatus(issue ? "error" : (policies.length && !enabled.length ? "paused" : "up-to-date"));
        }
      };
      socket.on("storage-sync-policies-changed",this._onPoliciesChanged);
      void this.reconcileAuthoritativeState();
  }

  async reconcileAuthoritativeState() {
    try {
      const [tasks,policies] = await Promise.all([
        this.rpc("TaskRunnerRpc.listTasks").catch(() => []),
        this.rpc("StorageRpc.listSyncPolicies").catch(() => [])
      ]);
      const allSyncTasks = (Array.isArray(tasks) ? tasks : []).filter(t => this.isSyncTask(t)).sort((a,b)=>(b.startTime||0)-(a.startTime||0));
      for (const task of allSyncTasks) {
        if (task.status !== "running" && task.status !== "pending") this.terminalSyncTasks.add(task.id);
      }
      const syncTasks = allSyncTasks.filter(t => (t.status === "running" || t.status === "pending") && !this.terminalSyncTasks.has(t.id));
      this.activeSyncTasks = new Set(syncTasks.map(task => task.id));
      this.syncState.activeCount = syncTasks.length;
      if (Array.isArray(policies)) this.syncConfigured = policies.length > 0;
      const enabledPolicies=(Array.isArray(policies)?policies:[]).filter(policy=>policy.enabled!==false);
      const isQueuedOrSyncing = enabledPolicies.some(policy => policy.dirty || policy.state === "queued" || policy.state === "syncing");
      const hasIssue=enabledPolicies.some(policy=>["suspended","needs-initialization"].includes(policy.state));
      this.syncState.status = (syncTasks.length > 0 || isQueuedOrSyncing) ? "syncing" : (hasIssue || allSyncTasks[0]?.status === "failed" ? "error" : ((policies?.length && !enabledPolicies.length) ? "paused" : "up-to-date"));
      this.updateIcon();
    } catch {}
  }

  isSyncTask(t) {
    return t?.channel === "sync" || t?.channel === "backup" || t?.category === "storage";
  }

  setSyncStatus(status) {
    if (this.syncState.status === status) return;
    const wasSyncing = this.syncState.status === "syncing";
    this.syncState.status = status;

    if (wasSyncing && status === "up-to-date") {
      this.triggerFlash("just-synced");
    } else if (status === "error") {
      this.triggerFlash("has-error");
    }

    this.updateIcon();
  }

  triggerFlash(className) {
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    const btn = this.element?.querySelector(".cloud-sync-btn");
    if (btn) {
      btn.classList.add(className);
      this.flashTimeout = setTimeout(() => {
        btn.classList.remove(className);
      }, 3000);
    }
  }

  updateIcon() {
    const btn = this.element?.querySelector(".cloud-sync-btn");
    if (!btn) return;
    btn.classList.remove("is-syncing", "just-synced", "has-error");

    if (this.syncState.status === "syncing") {
      btn.classList.add("is-syncing");
      btn.innerHTML = `
        <i class="bi bi-arrow-repeat sync-icon-spin"></i>
        ${this.syncState.activeCount > 0 ? `<span class="sync-badge">${this.syncState.activeCount}</span>` : ""}
      `;
      btn.title = this.t("Synchronizing cloud files...");
    } else if (this.syncState.status === "paused") {
      btn.innerHTML = `<i class="bi bi-pause-circle text-warning"></i>`;
      btn.title = this.t("Cloud synchronization paused");
    } else if (this.syncState.status === "error") {
      btn.classList.add("has-error");
      btn.innerHTML = `
        <i class="bi bi-cloud-slash text-danger"></i>
        <span class="sync-badge" style="background:var(--os-danger);">!</span>
      `;
      btn.title = this.t("Cloud sync issue detected");
    } else if (this.syncConfigured !== true) {
      btn.innerHTML = `<i class="bi bi-cloud"></i>`;
      btn.title = this.syncConfigured === false ? this.t("Cloud sync is not set up") : this.t("Cloud Synchronization");
    } else {
      btn.innerHTML = `<i class="bi bi-cloud-check text-success"></i>`;
      btn.title = this.t("All cloud files synchronized");
    }
  }

  destroy() {
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    if (this._socketBindRetry) clearInterval(this._socketBindRetry);
    const socket = this._socket;
    if (socket) {
      if (this._onTaskProgress) socket.off("task-progress", this._onTaskProgress);
      if (this._onTaskListUpdated) socket.off("task-list-updated", this._onTaskListUpdated);
      if (this._onSocketConnect) socket.off("connect", this._onSocketConnect);
      if (this._onPoliciesChanged) socket.off("storage-sync-policies-changed",this._onPoliciesChanged);
    }
    super.destroy();
  }
}
