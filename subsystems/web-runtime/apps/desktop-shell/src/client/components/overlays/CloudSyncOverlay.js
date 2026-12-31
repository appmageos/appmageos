import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { createTransientTargetGuard, transientTargetSchema } from "../../DesktopTransientTarget.js";
import { launchPopupApplication, verifyNativeApplication } from "../../DesktopApplicationLaunch.js";

const CLOUD_SYNC_VIEWS = ["activity", "volumes", "accounts"];
const collections = {
  drive: { field: "drives", key: "driveId", rpc: "StorageRpc.setDriveEnabled" },
  policy: { field: "policies", key: "policyId", rpc: "StorageRpc.setSyncPolicyEnabled" },
  "home-sync": { field: "homeSyncProfiles", key: "homeSyncId", rpc: "StorageRpc.setHomeSyncEnabled" }
};
const validId = id => typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id);
const targetInput = { type: "object", additionalProperties: false, required: ["target"], properties: { target: transientTargetSchema } };

export class CloudSyncOverlay extends DesktopComponentBase {
  _transient = createTransientTargetGuard(this, () => this.element, "Cloud Sync");

  syncStateQuery = state({
    id: "desktop.cloud-sync.state",
    description: "Exact popup, internal view and bounded observed sync identities/flags, never credentials or private file contents. Transfer qualification is separate."
  }, function () {
    return { active: this._transient.ready(), target: this._transient.current(), view: this.activeTab,
      views: CLOUD_SYNC_VIEWS, readiness: this.dataReady ? "ready" : this.loading ? "loading" : "error",
      status: this.dataReady ? this.syncState.status : "unknown", coverage: "partial",
      counts: { accounts: this.accounts.length, backups: this.backups.length, recentFiles: this.recentFiles.length, issues: this.syncIssues.length },
      launchError: this.applicationLaunchError?.code || null,
      records: Object.entries(collections).map(([kind, definition]) => {
        const records = this[definition.field];
        return { kind, total: records.length, truncated: records.length > 100,
          items: records.slice(0, 100).map(record => ({ id: validId(record?.[definition.key]) ? record[definition.key] : null,
            enabled: record?.enabled === undefined ? true : typeof record.enabled === "boolean" ? record.enabled : null })) };
      }) };
  });

  openApplication = command({
    id: "desktop.cloud-sync.application.open", risk: "local-write", description: "Open/reuse Files at the default Documents path or Settings' existing sync/storage internal view. Verify the exact native window then dismiss this popup; destination readiness/view/folder is a separate app-contract check.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "destination"], properties: { target: transientTargetSchema, destination: { type: "string", enum: ["files", "sync", "storage"] } } },
    enabled() { return this._transient.ready(); },
    verify(_input, result, { signal }) { return verifyNativeApplication(this, result, signal); }
  }, async function ({ target, destination }, { signal }) {
    this._transient.assert(target, signal);
    this.applicationLaunchError = null;
    try {
      return await launchPopupApplication(this, this._transient, target, signal,
        destination === "files" ? "org.appmage.Files" : "org.appmage.Settings",
        destination === "files" ? { filePath: "~/Documents" } : { tab: destination === "sync" ? "sync" : "online-accounts", ...(destination === "storage" ? { category: "cloud_storage" } : {}) });
    } catch (error) { this.showApplicationLaunchError?.(error, target); throw error; }
  });

  chooseView = command({
    id: "desktop.cloud-sync.view.select", risk: "local-write", description: "Select an existing Cloud Sync internal tab; verify the same popup and view.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "view"], properties: { target: transientTargetSchema, view: { type: "string", enum: CLOUD_SYNC_VIEWS } } },
    enabled() { return this._transient.ready(); },
    verify({ target, view }, _result, { signal }) { this._transient.assert(target, signal); return { passed: this.activeTab === view }; }
  }, function ({ target, view }, { signal }) { this._transient.assert(target, signal); this.selectView(view); return { view }; });

  refreshInventory = command({
    id: "desktop.cloud-sync.refresh", risk: "local-write", description: "Read all canonical inventories. Errors remain unknown, never synchronized or empty-success.",
    inputSchema: targetInput,
    enabled() { return this._transient.ready(); },
    verify({ target }, _result, { signal }) { this.assertInventoryReady(target, signal); return { passed: this.dataReady, scope: "canonical-inventory" }; }
  }, async function ({ target }, { signal }) {
    this._transient.assert(target, signal);
    await this.refreshData({ strict: true }); this.assertInventoryReady(target, signal); return { observed: true };
  });

  setRecordEnabled = command({
    id: "desktop.cloud-sync.enabled.set", risk: "local-write", description: "Pause/resume one observed drive/policy/home-sync ID. Check expected flag, preserve permissions, verify canonical readback; not a backend atomic compare-and-swap.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "kind", "id", "expectedEnabled", "enabled"], properties: {
      target: transientTargetSchema, kind: { type: "string", enum: Object.keys(collections) }, id: { type: "string", maxLength: 128 }, expectedEnabled: { type: "boolean" }, enabled: { type: "boolean" }
    } },
    enabled() { return this._transient.ready() && this.dataReady; },
    async verify({ target, kind, id, enabled }, _result, { signal }) {
      this._transient.assert(target, signal); await this.refreshData({ strict: true }); this.assertInventoryReady(target, signal);
      return { passed: this.readSyncRecord(kind, id).enabled === enabled, scope: "canonical-record-readback" };
    }
  }, async function ({ target, kind, id, expectedEnabled, enabled }, { signal }) {
    this.assertInventoryReady(target, signal); await this.refreshData({ strict: true }); this.assertInventoryReady(target, signal);
    const before = this.readSyncRecord(kind, id);
    if (before.enabled !== expectedEnabled) throw contractError("STALE_TARGET", "The sync record enabled state changed");
    const result = await this.rpc(before.definition.rpc, { [before.definition.key]: id, enabled });
    this._transient.assert(target, signal);
    if (!result || result.success === false || result.ok === false) throw contractError("SYNC_UPDATE_FAILED", "The backend did not accept the sync update");
    return { kind, id, enabled };
  });

  assertInventoryReady(target, signal) {
    this._transient.assert(target, signal);
    if (!this.dataReady) throw contractError("TARGET_NOT_READY", "Cloud Sync inventory is unavailable");
  }

  readSyncRecord(kind, id) {
    const definition = collections[kind];
    if (!definition || !validId(id)) throw contractError("INVALID_COMMAND_INPUT", "A supported record kind and opaque ID are required");
    const matches = this[definition.field].filter(record => record?.[definition.key] === id);
    if (!matches.length) throw contractError("TARGET_NOT_FOUND", "The sync record no longer exists");
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "The sync record identity is duplicated");
    if (matches[0].enabled !== undefined && typeof matches[0].enabled !== "boolean") throw contractError("STATE_UNAVAILABLE", "The record has an invalid enabled flag");
    return { enabled: matches[0].enabled !== false, definition };
  }

  static styles = `
    .os-cloudsync-overlay-host {
      display: flex;
      flex-direction: column;
      height: 100%;
      width: 100%;
      color: var(--os-text-primary, var(--bs-body-color));
      gap: 12px;
      padding: 4px;
      box-sizing: border-box;
      overflow: hidden;
    }

    .os-cs-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
    }

    .os-cs-status-box {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .os-cs-status-icon {
      font-size: calc(var(--os-text-base) * 1.714);
      display: flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      border-radius: var(--os-radius-md);
      background: var(--os-surface-1, rgba(255, 255, 255, 0.06));
    }

    .os-cs-status-text h4 {
      margin: 0;
      font-size: var(--os-text-sm);
      font-weight: 600;
    }

    .os-cs-status-text p {
      margin: 2px 0 0 0;
      font-size: var(--os-text-2xs);
      color: var(--os-text-secondary, var(--bs-secondary-color));
    }

    .os-cs-sync-btn {
      background: var(--os-accent, var(--bs-primary, #a855f7));
      color: var(--os-on-color);
      border: none;
      padding: 6px 12px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }

    .os-cs-sync-btn:hover {
      filter: brightness(1.15);
      transform: translateY(-1px);
    }

    /* Tabs Navigation */
    .os-cs-tabs {
      display: flex;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.05));
      padding: 3px;
      border-radius: var(--os-radius-sm);
      gap: 3px;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .os-cs-tab-btn {
      flex: 1;
      background: transparent;
      border: none;
      color: var(--os-text-secondary, var(--bs-secondary-color));
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      padding: 6px 8px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .os-cs-tab-btn:hover {
      color: var(--os-text-primary, var(--bs-body-color));
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
    }

    .os-cs-tab-btn.active {
      background: var(--os-accent, var(--bs-primary, #a855f7));
      color: var(--os-on-color);
      box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
    }

    .os-cs-tab-content {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 8px;
      overflow-y: auto;
      min-height: 220px;
      max-height: 270px;
      padding-inline-end: 2px;
    }

    .os-cs-card {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 12px;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      border-radius: var(--os-card-radius);
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .os-cs-card:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }

    .os-cs-card-toggle {
      flex: 0 0 auto;
      background: transparent;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-sm);
      color: var(--os-text-primary, var(--bs-body-color));
      width: 30px;
      height: 30px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: calc(var(--os-text-base) * 1.071);
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .os-cs-card-toggle:hover { background: var(--os-hover-bg, rgba(255, 255, 255, 0.1)); }
    .os-cs-card-toggle:disabled { opacity: 0.4; cursor: default; }
    .os-cs-badge.paused { color: var(--bs-warning, #f59e0b); }

    .os-cs-card-icon {
      font-size: calc(var(--os-text-base) * 1.429);
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .os-cs-card-info {
      flex: 1;
      min-width: 0;
    }

    .os-cs-card-name {
      font-size: var(--os-text-xs);
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .os-cs-card-sub {
      font-size: var(--os-text-2xs);
      color: var(--os-text-secondary, var(--bs-secondary-color));
      margin-top: 1px;
    }

    .os-cs-badge {
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 600;
      padding: 2px 8px;
      border-radius: var(--os-radius-md);
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }

    .os-cs-badge.up-to-date {
      background: color-mix(in srgb, var(--os-success) 15%, transparent);
      color: var(--os-success);
    }

    .os-cs-badge.syncing {
      background: color-mix(in srgb, var(--os-info) 15%, transparent);
      color: var(--os-info);
    }

    .os-cs-badge.error {
      background: color-mix(in srgb, var(--os-danger) 15%, transparent);
      color: var(--os-danger);
    }

    .os-cs-empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 32px 16px;
      color: var(--os-text-secondary, var(--bs-secondary-color));
      text-align: center;
    }

    .os-cs-empty-state i {
      font-size: calc(var(--os-text-base) * 2);
      opacity: 0.6;
    }

    .os-cs-footer {
      margin-top: auto;
      display: flex;
      gap: 8px;
      border-top: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      padding-top: 10px;
    }

    .os-cs-footer-btn {
      flex: 1;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.06));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      color: var(--os-text-primary, var(--bs-body-color));
      padding: 7px 12px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .os-cs-footer-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.12));
      color: var(--os-accent, var(--bs-primary, #a855f7));
    }

    .spin {
      animation: os-cs-spin 1.2s linear infinite;
    }

    @keyframes os-cs-spin {
      100% { transform: rotate(360deg); }
    }
  `;

  constructor(config = {}) {
    super(config);
    this.syncState = { status: "up-to-date", activeTransfers: [], lastSync: Date.now() };
    this.activeTab = "activity"; // "activity" is now the default active tab
    this.policies = [];
    this.accounts = [];
    this.backups = [];
    this.homeSyncProfiles = [];
    this.drives = [];
    this.recentFiles = [];
    this.syncIssues = [];
    this.terminalSyncTasks = new Set();
    this._socketBound = false;
    this.active = false;
    this.dataReady = false;
    this.loading = false;
    this.loadError = null;
    this._refreshEpoch = 0;
    this.applyStyles("CloudSyncOverlay-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
  }

  selectView(view) {
    if (!CLOUD_SYNC_VIEWS.includes(view)) throw contractError("INVALID_COMMAND_INPUT", "Unknown Cloud Sync view");
    this.activeTab = view;
    this.renderContent();
    this.applicationContract?.notify("desktop.cloud-sync.state");
  }

  activate(request) {
    this.active = true;
    this.setupSocketListeners();
    this.refreshData();
  }

  deactivate() {
    this.active = false;
    this._refreshEpoch++;
    this.loading = false;
    this.dataReady = false;
    clearTimeout(this._eventRefreshTimer);
    this._eventRefreshTimer = null;
    this._eventRefreshDirty = false;
    this.applicationContract?.notify("desktop.cloud-sync.state");
  }

  queueRefresh() {
    if (!this.active) return;
    if (this._eventRefreshRunning) { this._eventRefreshDirty = true; return; }
    if (this._eventRefreshTimer) return;
    this._eventRefreshTimer = setTimeout(async () => {
      this._eventRefreshTimer = null;
      this._eventRefreshRunning = true;
      try { await this.refreshData(); }
      finally {
        this._eventRefreshRunning = false;
        if (this._eventRefreshDirty) { this._eventRefreshDirty = false; this.queueRefresh(); }
      }
    }, 120);
  }

  setupSocketListeners() {
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (!socket || this._socketBound) return;
    this._socketBound = true;

    this._onTaskProgress = (task) => {
      if (["sync", "backup"].includes(task?.channel)) {
        if (task.id && !["running", "pending"].includes(task.status)) this.terminalSyncTasks.add(task.id);
        this.queueRefresh();
      }
    };

    this._onTaskListUpdated = (tasks) => {
      if (Array.isArray(tasks)) this.queueRefresh();
    };

    socket.on("task-progress", this._onTaskProgress);
    socket.on("task-list-updated", this._onTaskListUpdated);
    this._onPoliciesChanged = () => this.queueRefresh();
    socket.on("storage-sync-policies-changed",this._onPoliciesChanged);
  }

  async render() {
    this.element = this.el("div", "os-cloudsync-overlay-host");
    this.renderContent();

    this.setupSocketListeners();
    this.refreshData();

    return this.element;
  }

  onLanguageChanged() {
    this.renderContent();
  }

  formatTime(timestamp) {
    if (!timestamp) return this.t("Just now");
    if (typeof timestamp === "string") return timestamp;
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 60) return this.t("Just now");
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour}h ago`;
    const diffDay = Math.floor(diffHour / 24);
    return `${diffDay}d ago`;
  }

  formatSize(bytes) {
    if (!bytes || typeof bytes !== "number") return "--";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  addRecentFile(f) {
    if (!f || !f.name) return;
    const existingIndex = this.recentFiles.findIndex(item => item.name === f.name);
    const formatted = {
      name: f.name,
      size: typeof f.size === "number" ? this.formatSize(f.size) : (f.size || "--"),
      time: f.timestamp ? this.formatTime(f.timestamp) : (f.time || this.t("Just now")),
      timestamp: f.timestamp || Date.now(),
      icon: f.action === "deleted" ? "bi-trash text-danger" : "bi-file-earmark-check text-success"
    };

    if (existingIndex !== -1) {
      this.recentFiles.splice(existingIndex, 1);
    }
    this.recentFiles.unshift(formatted);
    if (this.recentFiles.length > 20) {
      this.recentFiles.pop();
    }
  }

  async refreshData({ strict = false } = {}) {
    const epoch = ++this._refreshEpoch;
    const target = this.config?.readTransientTarget?.();
    const current = () => this.active && this.element?.isConnected && epoch === this._refreshEpoch &&
      JSON.stringify(this.config?.readTransientTarget?.()) === JSON.stringify(target);
    if (!current()) {
      if (strict) throw contractError("TARGET_NOT_READY", "Cloud Sync is not active");
      return false;
    }
    this.loading = true;
    this.dataReady = false;
    this.loadError = null;
    this.renderContent();
    this.applicationContract?.notify("desktop.cloud-sync.state");
    try {
      const [drives, policies, homeSync, accounts, backups, tasks] = await Promise.all([
        this.rpc("StorageRpc.listDrives", {}),
        this.rpc("StorageRpc.listSyncPolicies", {}),
        this.rpc("StorageRpc.listHomeSync", {}),
        this.rpc("StorageRpc.listAccounts", {}),
        this.rpc("StorageRpc.listBackups", {}),
        this.rpc("TaskRunnerRpc.listTasks", {})
      ]);
      if (!current()) throw contractError("STALE_TARGET", "Cloud Sync refresh was superseded");
      if (![drives, policies, homeSync, accounts, backups, tasks].every(list => Array.isArray(list) && list.every(item => item && typeof item === "object" && !Array.isArray(item))))
        throw contractError("STATE_UNAVAILABLE", "Cloud Sync inventory is malformed");
      this.drives = drives;
      this.policies = policies;
      this.homeSyncProfiles = homeSync;
      this.accounts = accounts;
      this.backups = backups;
      this.syncIssues = this.policies.filter(policy => policy.enabled !== false && ["suspended","needs-initialization"].includes(policy.state));
      const activeSyncTasks = (Array.isArray(tasks) ? tasks : []).filter(task => (task.channel === "sync" || task.channel === "backup") && ["running","pending"].includes(task.status) && !this.terminalSyncTasks.has(task.id));
      const latestSync = tasks.filter(task => task.channel === "sync").sort((a, b) => (b.startTime || 0) - (a.startTime || 0))[0];
      this.syncState.status = activeSyncTasks.length ? "syncing" : (this.syncIssues.length || latestSync?.status === "failed" ? "error" : "up-to-date");
      
      // Parse genuine recent synchronization task logs and policy states
      this.recentFiles = [];
      const collected = [];

      // 1. From policies
      for (const pol of this.policies) {
        if (Array.isArray(pol.recentFiles)) {
          collected.push(...pol.recentFiles);
        }
      }

      // 2. From tasks
      if (Array.isArray(tasks)) {
        const syncTasks = tasks.filter(t => t.channel === "sync");
        for (const st of syncTasks) {
          const files = st.files || st.metadata?.files;
          if (Array.isArray(files)) {
            collected.push(...files);
          }
        }
      }

      // Deduplicate and format
      collected.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      const seen = new Set();
      for (const f of collected) {
        if (!f || !f.name || seen.has(f.name)) continue;
        seen.add(f.name);
        this.recentFiles.push({
          name: f.name,
          size: typeof f.size === "number" ? this.formatSize(f.size) : (f.size || "--"),
          time: f.timestamp ? this.formatTime(f.timestamp) : (f.time || this.t("Synced")),
          timestamp: f.timestamp,
          icon: f.action === "deleted" ? "bi-trash text-danger" : "bi-file-earmark-check text-success"
        });
        if (this.recentFiles.length === 20) break;
      }

      this.dataReady = true;
      this.loading = false;
      this.renderContent();
      this.applicationContract?.notify("desktop.cloud-sync.state");
      return true;
    } catch (error) {
      if (current()) {
        this.loading = false;
        this.dataReady = false;
        this.loadError = this.t("Could not read sync state");
        this.renderContent();
        this.applicationContract?.notify("desktop.cloud-sync.state");
      }
      if (strict) throw error;
      return false;
    }
  }

  renderContent() {
    if (!this.element) return;
    this.releaseCommandBindings(this.element);
    this.element.replaceChildren();

    const isSyncing = this.syncState.status === "syncing";
    const hasError = this.syncState.status === "error";

    // 1. Header
    const header = this.el("div", "os-cs-header");
    const statusBox = this.el("div", "os-cs-status-box");
    
    let iconHtml = '<i class="bi bi-cloud-check-fill text-success"></i>';
    let titleText = this.t("No active sync tasks");
    let descText = this.t("No synchronization currently running");

    if (!this.dataReady) {
      iconHtml = '<i class="bi bi-cloud-slash text-secondary"></i>';
      titleText = this.loading ? this.t("Loading sync state...") : this.t("Sync state unavailable");
      descText = this.loadError || this.t("Waiting for storage state");
    } else if (isSyncing) {
      iconHtml = '<i class="bi bi-arrow-repeat spin text-primary"></i>';
      titleText = this.t("Synchronizing Files...");
      descText = this.t("Reconciling cloud drives and local volumes");
    } else if (hasError) {
      iconHtml = '<i class="bi bi-cloud-slash-fill text-danger"></i>';
      titleText = this.t("Sync Issue Detected");
      descText = this.t("Check storage credentials or connection");
    }

    statusBox.innerHTML = `
      <div class="os-cs-status-icon">${iconHtml}</div>
      <div class="os-cs-status-text">
        <h4>${titleText}</h4>
        <p>${descText}</p>
      </div>
    `;

    const needsRepair = this.syncIssues.length > 0;
    const hasCloudAccount = this.accounts.length > 0;
    const syncNowBtn = this.button("os-cs-sync-btn", `<i class="bi ${needsRepair ? "bi-wrench-adjustable" : "bi-arrow-clockwise"} ${isSyncing ? "spin" : ""}"></i> ${this.t(needsRepair ? "Fix Sync" : "Sync Now")}`, async () => {
      if (needsRepair) {
        await this.applicationContract.execute("desktop.cloud-sync.application.open", { target: this.config.readTransientTarget?.(), destination: "sync" })
          .catch(error => this.log.warn("Cloud Sync application launch failed", { code: error.code || "LAUNCH_FAILED" }));
        return;
      }
      if (!hasCloudAccount) return;
      try {
        this.syncState.status = "syncing";
        this.renderContent();

        const syncPromises = [];
        const managedPolicyIds = new Set(this.homeSyncProfiles.flatMap(profile => profile.managedPolicyIds || []));
        if (Array.isArray(this.homeSyncProfiles) && this.homeSyncProfiles.length > 0) {
          for (const hs of this.homeSyncProfiles) {
            if (hs.enabled !== false && hs.homeSyncId) {
              syncPromises.push(this.rpc("StorageRpc.runHomeSync", { homeSyncId: hs.homeSyncId }));
            }
          }
        }
        if (Array.isArray(this.policies) && this.policies.length > 0) {
          for (const pol of this.policies) {
            if (pol.enabled !== false && pol.policyId && !managedPolicyIds.has(pol.policyId)) {
              syncPromises.push(this.rpc("StorageRpc.runSyncPolicy", { policyId: pol.policyId }));
            }
          }
        }
        // "Sync Now" reconciles file sync only. Backups run on their own
        // schedule (or from Settings -> Backup -> "Back up now"); a sync
        // gesture must never silently kick off a full backup.
        if (syncPromises.length > 0) {
          await Promise.all(syncPromises);
        }
        await this.refreshData();
      } catch (err) {
        this.syncState.status = "error";
        this.renderContent();
      }
    });

    if (!this.dataReady || (!hasCloudAccount && !needsRepair)) {
      syncNowBtn.disabled = true;
      syncNowBtn.title = this.t("Connect a cloud account in Storage Settings to enable syncing");
      syncNowBtn.style.opacity = "0.5";
      syncNowBtn.style.cursor = "not-allowed";
    }

    header.append(statusBox, syncNowBtn);
    this.element.appendChild(header);

    // 2. Tabs Bar
    const tabsBar = this.el("div", "os-cs-tabs");
    const tabs = [
      { id: "activity", icon: "bi-clock-history", label: this.t("Recent Activity") },
      { id: "volumes", icon: "bi-hdd-network-fill", label: this.t("Volumes & Drives") },
      { id: "accounts", icon: "bi-cloud-fill", label: this.t("Cloud Accounts") }
    ];

    tabs.forEach(tab => {
      const btn = this.el("button", `os-cs-tab-btn ${this.activeTab === tab.id ? "active" : ""}`);
      btn.innerHTML = `<i class="bi ${tab.icon}"></i> ${tab.label}`;
      btn.dataset.cloudSyncView = tab.id;
      if (this.applicationContract) this.bindCommand(btn, { commandId: "desktop.cloud-sync.view.select",
        input: () => ({ target: this.config.readTransientTarget?.(), view: tab.id })
      });
      else btn.onclick = () => this.selectView(tab.id);
      tabsBar.appendChild(btn);
    });
    this.element.appendChild(tabsBar);

    // 3. Tab Body
    const content = this.el("div", "os-cs-tab-content");

    if (!this.dataReady) {
      const unavailable = this.el("div", "os-cs-empty-state");
      unavailable.textContent = descText;
      content.appendChild(unavailable);
      this.element.appendChild(content);
      return;
    }

    if (this.activeTab === "volumes") {
      this.renderVolumesTab(content, isSyncing);
    } else if (this.activeTab === "activity") {
      this.renderActivityTab(content);
    } else if (this.activeTab === "accounts") {
      this.renderAccountsTab(content);
    }

    this.element.appendChild(content);

    // 4. Footer
    const footer = this.el("div", "os-cs-footer");

    const btnOpenFolder = this.button("os-cs-footer-btn", `<i class="bi bi-folder2-open"></i> ${this.t("Open Sync Folder")}`);
    if (this.applicationContract) this.bindCommand(btnOpenFolder, { commandId: "desktop.cloud-sync.application.open", input: () => ({ target: this.config.readTransientTarget?.(), destination: "files" }) });

    const btnSettings = this.button("os-cs-footer-btn", `<i class="bi bi-gear-fill"></i> ${this.t("Storage Settings")}`);
    if (this.applicationContract) this.bindCommand(btnSettings, { commandId: "desktop.cloud-sync.application.open", input: () => ({ target: this.config.readTransientTarget?.(), destination: "storage" }) });

    footer.append(btnOpenFolder, btnSettings);
    this.element.appendChild(footer);
    if (this.applicationLaunchError) {
      const error = this.el("div", "os-cs-empty-state text-danger");
      error.textContent = this.applicationLaunchError.message;
      error.setAttribute("role", "alert");
      this.element.appendChild(error);
    }
  }

  showApplicationLaunchError(error, target) {
    const current = this.config.readTransientTarget?.();
    if (!this.active || !current || current.requestId !== target?.requestId || current.generation !== target?.generation) return;
    this.applicationLaunchError = { code: String(error.code || "LAUNCH_FAILED").slice(0, 80), message: String(error.message || "LAUNCH_FAILED").slice(0, 240) };
    this.renderContent();
    this.applicationContract?.notify("desktop.cloud-sync.state");
  }

  // Pause / resume control for one sync policy, home-sync profile, or drive.
  _pauseToggle(rpcMethod, params, paused) {
    const btn = this.button("os-cs-card-toggle", `<i class="bi ${paused ? "bi-play-fill" : "bi-pause-fill"}"></i>`);
    const kinds = { "StorageRpc.setDriveEnabled": "drive", "StorageRpc.setSyncPolicyEnabled": "policy", "StorageRpc.setHomeSyncEnabled": "home-sync" };
    if (this.applicationContract) this.bindCommand(btn, { commandId: "desktop.cloud-sync.enabled.set",
      input: () => ({ target: this.config.readTransientTarget?.(), kind: kinds[rpcMethod], id: Object.values(params)[0], expectedEnabled: !paused, enabled: paused })
    });
    else btn.onclick = async () => {
      btn.disabled = true;
      try {
        const result = await this.rpc(rpcMethod, { ...params, enabled: paused });
        if (!result || result.success === false || result.ok === false) throw contractError("SYNC_UPDATE_FAILED", "Sync update failed");
        await this.refreshData({ strict: true });
      } catch (err) {
        btn.disabled = false;
        this.showToast?.(err?.message || this.t("Could not change sync state"), "error");
      }
    };
    btn.title = paused ? this.t("Resume") : this.t("Pause");
    btn.setAttribute("aria-label", btn.title);
    return btn;
  }

  renderVolumesTab(container, isSyncing) {
    const hasVolumes = (this.drives && this.drives.length > 0) ||
                       (this.policies && this.policies.length > 0) ||
                       (this.homeSyncProfiles && this.homeSyncProfiles.length > 0);

    if (!hasVolumes) {
      const empty = this.el("div", "os-cs-empty-state");
      empty.innerHTML = `
        <i class="bi bi-hdd-network text-secondary"></i>
        <div><strong>${this.t("No Cloud Volumes Configured")}</strong></div>
        <p style="font-size:var(--os-text-2xs);margin:0;">${this.t("Connect a storage account or cloud drive in Storage Settings to begin syncing.")}</p>
      `;
      container.appendChild(empty);
      return;
    }

    if (this.drives && this.drives.length > 0) {
      this.drives.forEach(drive => {
        const card = this.el("div", "os-cs-card");
        const paused = drive.enabled === false;
        card.innerHTML = `
          <div class="os-cs-card-icon"><i class="bi bi-hdd-network-fill text-primary"></i></div>
          <div class="os-cs-card-info">
            <div class="os-cs-card-name">${this.escapeHtml(drive.label || "Cloud Drive")}</div>
            <div class="os-cs-card-sub">${this.escapeHtml(drive.cacheMode || "full")} · ${paused ? this.t("Paused") : this.t("Active")}</div>
          </div>
          <span class="os-cs-badge ${paused ? "paused" : (isSyncing ? "syncing" : "up-to-date")}">
            <i class="bi ${paused ? "bi-pause-circle-fill" : (isSyncing ? "bi-arrow-repeat spin" : "bi-check-circle-fill")}"></i>
            ${paused ? this.t("Paused") : (isSyncing ? this.t("Syncing") : this.t("Ready"))}
          </span>
        `;
        card.appendChild(this._pauseToggle("StorageRpc.setDriveEnabled", { driveId: drive.driveId }, paused));
        container.appendChild(card);
      });
    }

    if (this.policies && this.policies.length > 0) {
      this.policies.forEach(pol => {
        const card = this.el("div", "os-cs-card");
        const paused = pol.enabled === false;
        const broken = ["suspended", "needs-initialization"].includes(pol.state);
        card.innerHTML = `
          <div class="os-cs-card-icon"><i class="bi bi-folder-check ${paused ? "text-warning" : broken ? "text-danger" : "text-success"}"></i></div>
          <div class="os-cs-card-info">
            <div class="os-cs-card-name">${this.escapeHtml(pol.label || pol.relativePath)}</div>
            <div class="os-cs-card-sub">${this.escapeHtml(pol.mode || "two-way")} · ${paused ? this.t("Paused") : broken ? this.t("Needs attention") : this.t("Active")}</div>
          </div>
          <span class="os-cs-badge ${paused ? "paused" : broken ? "error" : "up-to-date"}"><i class="bi ${paused ? "bi-pause-circle-fill" : broken ? "bi-exclamation-triangle-fill" : "bi-check2"}"></i> ${paused ? this.t("Paused") : broken ? this.t("Issue") : this.t("Ready")}</span>
        `;
        card.appendChild(this._pauseToggle("StorageRpc.setSyncPolicyEnabled", { policyId: pol.policyId }, paused));
        container.appendChild(card);
      });
    }

    if (this.homeSyncProfiles && this.homeSyncProfiles.length > 0) {
      this.homeSyncProfiles.forEach(hs => {
        const card = this.el("div", "os-cs-card");
        const classes = Array.isArray(hs.classes) ? hs.classes.join(", ") : "Documents, Pictures";
        const paused = hs.enabled === false;
        card.innerHTML = `
          <div class="os-cs-card-icon"><i class="bi bi-house-door-fill ${paused ? "text-warning" : "text-info"}"></i></div>
          <div class="os-cs-card-info">
            <div class="os-cs-card-name">${this.t("User Home Sync")}</div>
            <div class="os-cs-card-sub">${this.escapeHtml(classes)} · ${paused ? this.t("Paused") : this.t("Active")}</div>
          </div>
          <span class="os-cs-badge ${paused ? "paused" : "up-to-date"}"><i class="bi ${paused ? "bi-pause-circle-fill" : "bi-check2"}"></i> ${paused ? this.t("Paused") : this.t("Ready")}</span>
        `;
        card.appendChild(this._pauseToggle("StorageRpc.setHomeSyncEnabled", { homeSyncId: hs.homeSyncId }, paused));
        container.appendChild(card);
      });
    }
  }

  renderActivityTab(container) {
    if (!this.recentFiles || this.recentFiles.length === 0) {
      const empty = this.el("div", "os-cs-empty-state");
      empty.innerHTML = `
        <i class="bi bi-clock-history text-secondary"></i>
        <div><strong>${this.t("No Recent Sync Activity")}</strong></div>
        <p style="font-size:var(--os-text-2xs);margin:0;">${this.t("Files synchronized to cloud volumes will appear here.")}</p>
      `;
      container.appendChild(empty);
      return;
    }

    this.recentFiles.forEach(item => {
      const card = this.el("div", "os-cs-card");
      card.style.padding = "8px 12px";
      card.innerHTML = `
        <i class="bi ${escapeHtml(item.icon)}" style="font-size:var(--os-text-lg);"></i>
        <div class="os-cs-card-info">
          <div class="os-cs-card-name" style="font-size:var(--os-text-xs);" data-i18n-skip>${this.escapeHtml(item.name)}</div>
          <div class="os-cs-card-sub" style="font-size:var(--os-text-2xs);">${this.escapeHtml(item.size)} · ${this.escapeHtml(item.time)}</div>
        </div>
        <span class="os-cs-badge up-to-date"><i class="bi bi-check2"></i> ${this.t("Synced")}</span>
      `;
      container.appendChild(card);
    });
  }

  renderAccountsTab(container) {
    if (this.accounts.length === 0) {
      const empty = this.el("div", "os-cs-empty-state");
      empty.innerHTML = `
        <i class="bi bi-cloud-plus text-primary"></i>
        <div><strong>${this.t("No Cloud Accounts Connected")}</strong></div>
        <p style="font-size:var(--os-text-2xs);margin:0;">${this.t("Connect S3, Backblaze B2, or custom WebDAV in Storage Settings.")}</p>
      `;
      container.appendChild(empty);
      return;
    }

    this.accounts.forEach(acc => {
      const card = this.el("div", "os-cs-card");
      card.innerHTML = `
        <div class="os-cs-card-icon"><i class="bi bi-cloud-check-fill text-primary"></i></div>
        <div class="os-cs-card-info">
          <div class="os-cs-card-name" ${acc.label || acc.name || acc.provider ? "data-i18n-skip" : ""}>${this.escapeHtml(acc.label || acc.name || acc.provider || "Cloud Account")}</div>
          <div class="os-cs-card-sub">${this.escapeHtml(acc.provider || "s3-compatible")} · ${this.escapeHtml(acc.bucket || "Connected")}</div>
        </div>
        <span class="os-cs-badge up-to-date"><i class="bi bi-check2"></i> ${this.t("Connected")}</span>
      `;
      container.appendChild(card);
    });
  }

  destroy() {
    this.deactivate();
    this.releaseCommandBindings();
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      if (this._onTaskProgress) socket.off("task-progress", this._onTaskProgress);
      if (this._onTaskListUpdated) socket.off("task-list-updated", this._onTaskListUpdated);
      if (this._onPoliciesChanged) socket.off("storage-sync-policies-changed",this._onPoliciesChanged);
    }
    this._socketBound = false;
    super.destroy();
  }
}
