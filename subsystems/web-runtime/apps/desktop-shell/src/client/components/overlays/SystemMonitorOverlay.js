import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { monitorPreferences, monitorPreferenceRecord, changeMonitorPreference, MONITOR_WIDGETS } from "../../DesktopMonitorModel.js";
import { createTransientTargetGuard, transientTargetSchema } from "../../DesktopTransientTarget.js";
import { launchPopupApplication, verifyNativeApplication } from "../../DesktopApplicationLaunch.js";
import { command, state } from "@appmage/app-sdk/component";
import { tokenColor } from "@appmage/app-sdk/appearance";

const SETTINGS_KEY = "appmage.system-monitor.v2";
const HISTORY_POINTS = 30;
const MONITOR_VIEWS = ["performance", "customize"];
const metrics = new Set(MONITOR_WIDGETS.map(item => item.id));
const observedNumber = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export class SystemMonitorOverlay extends DesktopComponentBase {
  _transient = createTransientTargetGuard(this, () => this.element, "System Monitor");

  monitorState = state({
    id: "desktop.monitor.state", description: "Exact popup, internal view, bounded metric flags and numeric snapshot only; no process names or arbitrary configuration."
  }, function () {
    const summary = this.lastSnapshot?.summary;
    return { active: this._transient.ready(), target: this._transient.current(), view: this.activeTab,
      views: MONITOR_VIEWS, snapshotCoverage: summary ? "observed" : "not-detected",
      cpuUsage: observedNumber(summary?.cpuUsage), memoryUsedBytes: observedNumber(summary?.memory?.usedBytes), memoryTotalBytes: observedNumber(summary?.memory?.totalBytes),
      showIcons: this.settings?.showIcons !== false,
      widgets: (Array.isArray(this.settings?.widgets) ? this.settings.widgets : []).filter(item => metrics.has(item?.id)).slice(0, 6)
        .map(item => ({ id: item.id, showApplet: Boolean(item.showApplet), showGraph: Boolean(item.showGraph) })) };
  });

  openTaskManager = command({
    id: "desktop.monitor.task-manager.open", risk: "local-write", description: "Launch/reuse Task Manager by registry policy, observe its exact native window, then dismiss only this popup. Verification covers tracked-window existence, not application readiness.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: transientTargetSchema } },
    enabled() { return this._transient.ready(); },
    verify(_input, result, { signal } = {}) { return verifyNativeApplication(this, result, signal); }
  }, async function ({ target }, { signal }) {
    return launchPopupApplication(this, this._transient, target, signal, "org.appmage.TaskManager");
  });

  setIcons = command({
    id: "desktop.monitor.icons.set", risk: "local-write", description: "Set panel badge icon visibility and verify local preference persistence; cross-window delivery is separate.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "enabled"], properties: { target: transientTargetSchema, enabled: { type: "boolean" } } },
    enabled() { return this._transient.ready(); },
    verify({ target, enabled }, _result, { signal } = {}) {
      this._transient.assert(target, signal); return { passed: this.preferencesPersisted() && this.settings.showIcons === enabled, scope: "persisted-monitor-preferences" };
    }
  }, function ({ target, enabled }, { signal }) {
    this._transient.assert(target, signal); const result = this.applyPreferenceChange({ kind: "icons", enabled }); this._transient.assert(target, signal); return result;
  });

  setWidgetVisibility = command({
    id: "desktop.monitor.widget.visibility.set", risk: "local-write", description: "Set one metric widget's graph or panel-badge flag by stable identity and verify persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "id", "field", "enabled"], properties: { target: transientTargetSchema, id: { type: "string", enum: [...metrics] }, field: { type: "string", enum: ["showApplet", "showGraph"] }, enabled: { type: "boolean" } } },
    enabled() { return this._transient.ready(); },
    verify({ target, id, field, enabled }, _result, { signal } = {}) {
      this._transient.assert(target, signal); return { passed: this.preferencesPersisted() && this.settings.widgets.find(item => item.id === id)?.[field] === enabled, scope: "persisted-monitor-preferences" };
    }
  }, function ({ target, id, field, enabled }, { signal }) {
    this._transient.assert(target, signal); const result = this.applyPreferenceChange({ kind: "visibility", id, field, enabled }); this._transient.assert(target, signal); return result;
  });

  moveWidget = command({
    id: "desktop.monitor.widget.move", risk: "local-write", description: "Move one observed metric widget up/down in saved order, refusing boundaries and verifying the resulting complete order.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "id", "direction"], properties: { target: transientTargetSchema, id: { type: "string", enum: [...metrics] }, direction: { type: "string", enum: ["up", "down"] } } },
    enabled() { return this._transient.ready(); },
    verify({ target }, result, { signal } = {}) {
      this._transient.assert(target, signal); return { passed: this.preferencesPersisted() && JSON.stringify(this.settings.widgets.map(item => item.id)) === JSON.stringify(result.order), scope: "persisted-monitor-widget-order" };
    }
  }, function ({ target, id, direction }, { signal }) {
    this._transient.assert(target, signal); const result = this.applyPreferenceChange({ kind: "move", id, direction }); this._transient.assert(target, signal); return result;
  });

  chooseView = command({
    id: "desktop.monitor.view.select", risk: "local-write", description: "Select an existing System Monitor internal tab and verify exact popup/view; does not change settings.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "view"], properties: { target: transientTargetSchema, view: { type: "string", enum: MONITOR_VIEWS } } },
    enabled() { return this._transient.ready(); },
    verify({ target, view }, _result, { signal } = {}) { this._transient.assert(target, signal); return { passed: this.activeTab === view, scope: "exact-monitor-view" }; }
  }, function ({ target, view }, { signal }) {
    this._transient.assert(target, signal); this.selectView(view); this._transient.assert(target, signal); return { view };
  });

  static styles = `
    .os-sys-overlay-host {
      display: flex;
      flex-direction: column;
      height: 100%;
      width: 100%;
      color: var(--os-text-primary, var(--bs-body-color));
      gap: 10px;
      box-sizing: border-box;
      overflow: hidden;
    }

    .os-sys-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      gap: 10px;
    }

    .os-sys-header-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }

    .os-sys-header-icon {
      font-size: var(--os-text-lg);
      color: var(--os-accent, var(--bs-primary, #a855f7));
      width: 32px;
      height: 32px;
      min-width: 32px;
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-1, rgba(255, 255, 255, 0.06));
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .os-sys-header-titles {
      min-width: 0;
      flex: 1;
    }

    .os-sys-header-titles h4 {
      margin: 0;
      font-size: var(--os-text-sm);
      font-weight: 700;
      white-space: nowrap;
      line-height: 1.2;
    }

    .os-sys-header-titles p {
      margin: 0;
      font-size: calc(var(--os-text-base) * 0.75);
      color: var(--os-text-secondary, var(--bs-secondary-color));
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .os-sys-launch-btn {
      background: var(--os-accent, var(--bs-primary, #a855f7));
      color: var(--os-on-color);
      border: none;
      padding: 5px 10px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      flex-shrink: 0;
      transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }

    .os-sys-launch-btn:hover {
      filter: brightness(1.15);
      transform: translateY(-1px);
    }

    /* Tabs Bar */
    .os-sys-tabs {
      display: flex;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.05));
      padding: 3px;
      border-radius: var(--os-radius-sm);
      gap: 3px;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .os-sys-tab-btn {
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

    .os-sys-tab-btn:hover {
      color: var(--os-text-primary, var(--bs-body-color));
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
    }

    .os-sys-tab-btn.active {
      background: var(--os-accent, var(--bs-primary, #a855f7));
      color: var(--os-on-color);
      box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
    }

    .os-sys-content {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      overflow-y: auto;
      min-height: 0;
      scrollbar-width: thin;
      padding-inline-end: 2px;
    }

    /* Compact Graph Card */
    .os-sys-card {
      background: var(--os-surface-1, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      border-radius: var(--os-radius-sm);
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .os-sys-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .os-sys-card-title {
      font-size: var(--os-text-2xs);
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .os-sys-card-val {
      font-size: var(--os-text-2xs);
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--os-accent, var(--bs-primary, #a855f7));
    }

    .os-sys-canvas {
      width: 100%;
      height: 36px;
      border-radius: var(--os-radius-sm);
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
    }

    .os-sys-cores-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(68px, 1fr));
      gap: 4px;
      margin-top: 2px;
    }

    .os-sys-core-box {
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.05));
      border-radius: var(--os-radius-xs);
      padding: 3px 5px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .os-sys-core-label {
      font-size: calc(var(--os-text-base) * 0.643);
      color: var(--os-text-secondary, var(--bs-secondary-color));
      display: flex;
      justify-content: space-between;
    }

    .os-sys-core-bar {
      width: 100%;
      height: 3px;
      border-radius: 2px;
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      overflow: hidden;
    }

    .os-sys-core-fill {
      height: 100%;
      background: var(--os-accent, var(--bs-primary, #a855f7));
      border-radius: 2px;
      transition: width var(--os-motion-duration-slow) var(--os-motion-easing-standard);
    }

    /* Toggle Config Items */
    .os-sys-config-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 7px 10px;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      border-radius: var(--os-radius-sm);
      gap: 8px;
    }

    .os-sys-config-left {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: calc(var(--os-text-base) * 0.821);
      font-weight: 600;
      min-width: 0;
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .os-sys-config-actions {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-shrink: 0;
    }

    .os-sys-legend-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 8px;
      background: var(--os-surface-1, rgba(255, 255, 255, 0.04));
      border-radius: var(--os-radius-sm);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      margin-bottom: 6px;
      font-size: calc(var(--os-text-base) * 0.75);
    }

    .os-sys-legend-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 600;
      padding: 2px 6px;
      border-radius: var(--os-radius-sm);
    }

    .os-sys-legend-pill.pill-applet {
      background: color-mix(in srgb, var(--os-info) 20%, transparent);
      color: var(--os-info);
      border: 1px solid color-mix(in srgb, var(--os-info) 35%, transparent);
    }

    .os-sys-legend-pill.pill-graph {
      background: rgba(147, 51, 234, 0.2);
      color: #c084fc;
      border: 1px solid rgba(192, 132, 252, 0.35);
    }

    .os-sys-pill-btn {
      border: none;
      padding: 3px 7px;
      border-radius: var(--os-button-radius);
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .os-sys-pill-btn.pill-applet.is-on {
      background: var(--os-info);
      color: var(--os-on-color);
      border: 1px solid var(--os-info);
    }

    .os-sys-pill-btn.pill-graph.is-on {
      background: #9333ea;
      color: var(--os-on-color);
      border: 1px solid #c084fc;
    }

    .os-sys-pill-btn.is-off {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: color-mix(in srgb, var(--os-text-primary) 40%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    }

    .os-sys-icon-btn {
      background: transparent;
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      color: var(--os-text-primary, var(--bs-body-color));
      width: 24px;
      height: 24px;
      border-radius: var(--os-radius-sm);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: calc(var(--os-text-base) * 0.714);
    }

    .os-sys-icon-btn:hover:not(:disabled) {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-accent, var(--bs-primary, #a855f7));
    }

    .os-sys-icon-btn:disabled {
      opacity: 0.3;
      cursor: default;
    }
  `;

  constructor(config = {}) {
    super(config);
    this.consumerId = `sys-mon-overlay-${crypto.randomUUID()}`;
    this.activeTab = "performance"; // "performance" | "customize"
    this.settings = this.loadSettings();
    this.lastSnapshot = null;
    this.active = false;

    // Rolling history buffers
    this.cpuHistory = new Array(HISTORY_POINTS).fill(0);
    this.memHistory = new Array(HISTORY_POINTS).fill(0);
    this.diskHistory = new Array(HISTORY_POINTS).fill(0);
    this.netHistory = new Array(HISTORY_POINTS).fill(0);

    this._snapshotHandler = (snapshot) => {
      this.onSnapshot(snapshot);
    };
  }

  loadSettings() {
    let data;
    try {
      data = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    } catch { data = {}; }
    return monitorPreferences(data, { translate: key => this.t(key) });
  }

  async initialize() {
    await super.initialize();
  }

  selectView(view) {
    if (!MONITOR_VIEWS.includes(view)) throw Object.assign(new Error("Unknown monitor view"), { code: "INVALID_COMMAND_INPUT" });
    this.activeTab = view;
    this.renderContent();
    this.applicationContract?.notify("desktop.monitor.state");
  }

  saveSettings(candidate = this.settings) {
    const confirmed = monitorPreferences(candidate, { translate: key => this.t(key) });
    const payload = monitorPreferenceRecord(confirmed);
    const serialized = JSON.stringify(payload);
    localStorage.setItem(SETTINGS_KEY, serialized);
    if (localStorage.getItem(SETTINGS_KEY) !== serialized) throw Object.assign(new Error("Monitor preference readback failed"), { code: "READBACK_FAILED" });
    this.settings = confirmed;
    window.dispatchEvent(new CustomEvent("system-monitor-settings-changed", { detail: payload }));
    
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.emit("system-monitor-settings-changed", payload);
    }
    this.applicationContract?.notify("desktop.monitor.state");
    return payload;
  }

  applyPreferenceChange(change) {
    const result = this.saveSettings(changeMonitorPreference(this.settings, change));
    this.renderContent();
    return { order: result.widgets.map(item => item.id) };
  }

  preferencesPersisted() {
    return localStorage.getItem(SETTINGS_KEY) === JSON.stringify(monitorPreferenceRecord(this.settings));
  }

  async render() {
    this.applyStyles();
    this.element = this.el("div", "os-sys-overlay-host");
    this.renderContent();
    return this.element;
  }

  activate() {
    this.active = true;
    this._subscriptionGeneration = (this._subscriptionGeneration || 0) + 1;
    this.applyStyles();
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.off("system-metrics-snapshot", this._snapshotHandler);
      socket.on("system-metrics-snapshot", this._snapshotHandler);
    }
    this.subscribe();
    if (this._renewal) clearInterval(this._renewal);
    this._renewal = setInterval(() => this.subscribe(), 20_000);
    this.renderContent();
    this.applicationContract?.notify("desktop.monitor.state");
  }

  deactivate() {
    this.active = false;
    this._subscriptionGeneration = (this._subscriptionGeneration || 0) + 1;
    if (this._renewal) {
      clearInterval(this._renewal);
      this._renewal = null;
    }
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.off("system-metrics-snapshot", this._snapshotHandler);
    }
    this.unsubscribe();
    this.applicationContract?.notify("desktop.monitor.state");
  }

  subscribe() {
    const generation = this._subscriptionGeneration;
    this.rpc("SystemRpc.subscribeSystemMetrics", {
      consumerId: this.consumerId,
      intervalMs: this.settings.intervalMs,
      processes: false
    }).then(snapshot => {
      if (snapshot && this.active && generation === this._subscriptionGeneration) this.onSnapshot(snapshot);
    }).catch(() => {});
  }

  unsubscribe() {
    this.rpc("SystemRpc.unsubscribeSystemMetrics", {
      consumerId: this.consumerId
    }).catch(() => {});
  }

  onSnapshot(snapshot) {
    if (!this.active || !snapshot?.summary) return;
    this.lastSnapshot = snapshot;

    const s = snapshot.summary;
    const cpu = s.cpuUsage || 0;
    const mem = s.memory?.totalBytes ? (s.memory.usedBytes / s.memory.totalBytes) * 100 : 0;
    const diskMB = ((s.disk?.readBytesPerSecond ?? s.disk?.readBytesPerSec ?? 0) + (s.disk?.writeBytesPerSecond ?? s.disk?.writeBytesPerSec ?? 0)) / (1024 * 1024);
    const netKB = ((s.network?.receivedBytesPerSecond ?? s.network?.rxBytesPerSec ?? 0) + (s.network?.transmittedBytesPerSecond ?? s.network?.txBytesPerSec ?? 0)) / 1024;

    this.pushHistory(this.cpuHistory, cpu);
    this.pushHistory(this.memHistory, mem);
    this.pushHistory(this.diskHistory, diskMB);
    this.pushHistory(this.netHistory, netKB);

    if (this.active && this.activeTab === "performance" && this.element) {
      this.updatePerformanceGauges(snapshot);
    }
    this.applicationContract?.notify("desktop.monitor.state");
  }

  pushHistory(arr, val) {
    arr.push(val);
    if (arr.length > HISTORY_POINTS) arr.shift();
  }

  onLanguageChanged() {
    this.settings = monitorPreferences(this.settings, { translate: key => this.t(key) });
    this.renderContent();
  }

  renderContent() {
    if (!this.element) return;
    this.releaseCommandBindings(this.element);
    this.element.replaceChildren();

    // 1. Header
    const header = this.el("div", "os-sys-header");
    header.innerHTML = `
      <div class="os-sys-header-left">
        <div class="os-sys-header-icon"><i class="bi bi-speedometer2"></i></div>
        <div class="os-sys-header-titles">
          <h4>${this.t("System Monitor")}</h4>
          <p>${this.t("Real-time performance analytics & hardware health")}</p>
        </div>
      </div>
      <button class="os-sys-launch-btn" id="btn-launch-taskmgr">
        <i class="bi bi-window-stack"></i> ${this.t("Resources")}
      </button>
    `;

    const launchButton = header.querySelector("#btn-launch-taskmgr");
    if (this.applicationContract) this.bindCommand(launchButton, { commandId: "desktop.monitor.task-manager.open", input: () => ({ target: this.config.readTransientTarget() }) });
    else launchButton.onclick = async e => {
      e.stopPropagation();
      try {
        const launched = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.TaskManager" });
        if (launched?.success !== true) throw new Error("Task Manager launch failed");
        await this.config.requestClose?.();
      } catch (error) { this.log.error("Task Manager launch failed", error); }
    };
    this.element.appendChild(header);

    // 2. Tabs Bar
    const tabsBar = this.el("div", "os-sys-tabs");
    const tabs = [
      { id: "performance", icon: "bi-activity", label: this.t("Performance Graphs") },
      { id: "customize", icon: "bi-sliders", label: this.t("Configure Widgets") }
    ];

    tabs.forEach(tab => {
      const btn = this.el("button", `os-sys-tab-btn ${this.activeTab === tab.id ? "active" : ""}`);
      btn.dataset.monitorView = tab.id;
      btn.innerHTML = `<i class="bi ${tab.icon}"></i> ${tab.label}`;
      if (this.applicationContract) this.bindCommand(btn, { commandId: "desktop.monitor.view.select", input: () => ({ target: this.config.readTransientTarget(), view: tab.id }) });
      else btn.onclick = (e) => {
        e.stopPropagation();
        this.selectView(tab.id);
      };
      tabsBar.appendChild(btn);
    });
    this.element.appendChild(tabsBar);

    // 3. Content Area
    const content = this.el("div", "os-sys-content");
    content.id = "os-sys-tab-body";

    if (this.activeTab === "performance") {
      this.renderPerformanceTab(content);
    } else if (this.activeTab === "customize") {
      this.renderCustomizeTab(content);
    }

    this.element.appendChild(content);

    // Initial draw if snapshot exists
    if (this.lastSnapshot && this.activeTab === "performance") {
      requestAnimationFrame(() => this.updatePerformanceGauges(this.lastSnapshot));
    }
  }

  renderPerformanceTab(container) {
    if (!container) return;
    container.replaceChildren();
    const widgets = (this.settings.widgets || []).filter(w => w.showGraph !== false && (w.showGraph || w.enabled));

    if (widgets.length === 0) {
      const empty = this.el("div");
      empty.innerHTML = `<p style="text-align:center;font-size:var(--os-text-xs);color:var(--os-text-secondary);margin-top:20px;">${this.t("No widgets enabled. Enable widgets in Configure tab.")}</p>`;
      container.appendChild(empty);
      return;
    }

    widgets.forEach(w => {
      if (w.id === "cpu") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-cpu text-primary"></i> ${this.t("CPU Utilization")}</span>
            <span class="os-sys-card-val" id="sys-val-cpu">--%</span>
          </div>
          <canvas class="os-sys-canvas" id="canvas-cpu" width="380" height="36"></canvas>
          <div class="os-sys-cores-grid" id="sys-cores-grid"></div>
        `;
        container.appendChild(card);
      } else if (w.id === "memory") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-memory text-info"></i> ${this.t("Memory & Swap")}</span>
            <span class="os-sys-card-val" id="sys-val-mem">-- / --</span>
          </div>
          <canvas class="os-sys-canvas" id="canvas-mem" width="380" height="36"></canvas>
        `;
        container.appendChild(card);
      } else if (w.id === "load") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-speedometer2 text-danger"></i> ${this.t("System Load Avg")}</span>
            <span class="os-sys-card-val" id="sys-val-load">--</span>
          </div>
        `;
        container.appendChild(card);
      } else if (w.id === "pressure") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-graph-up-arrow text-primary"></i> ${this.t("PSI Resource Pressure")}</span>
            <span class="os-sys-card-val" id="sys-val-psi">--</span>
          </div>
        `;
        container.appendChild(card);
      } else if (w.id === "disk") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-hdd text-warning"></i> ${this.t("Disk I/O Rate")}</span>
            <span class="os-sys-card-val" id="sys-val-disk" data-i18n="-- MB/s">-- MB/s</span>
          </div>
          <canvas class="os-sys-canvas" id="canvas-disk" width="380" height="36"></canvas>
        `;
        container.appendChild(card);
      } else if (w.id === "network") {
        const card = this.el("div", "os-sys-card");
        card.innerHTML = `
          <div class="os-sys-card-top">
            <span class="os-sys-card-title"><i class="bi bi-arrow-down-up text-success"></i> ${this.t("Network Throughput")}</span>
            <span class="os-sys-card-val" id="sys-val-net" data-i18n="-- KB/s">-- KB/s</span>
          </div>
          <canvas class="os-sys-canvas" id="canvas-net" width="380" height="36"></canvas>
        `;
        container.appendChild(card);
      }
    });
  }

  updatePerformanceGauges(snapshot) {
    const summary = snapshot.summary;
    if (!summary) return;

    // CPU
    const cpuEl = this.element.querySelector("#sys-val-cpu");
    if (cpuEl) cpuEl.textContent = `${Math.round(summary.cpuUsage || 0)}%`;
    this.drawChart("canvas-cpu", this.cpuHistory, 100, "var(--os-metric-cpu)");

    // Cores grid
    const coresGrid = this.element.querySelector("#sys-cores-grid");
    if (coresGrid && Array.isArray(summary.cores) && summary.cores.length > 0) {
      if (coresGrid.childElementCount === 0) {
        summary.cores.forEach((core, i) => {
          const box = this.el("div", "os-sys-core-box");
          box.id = `sys-core-box-${i}`;
          box.innerHTML = `
            <div class="os-sys-core-label"><span>C${i}</span><span id="sys-core-val-${i}">--%</span></div>
            <div class="os-sys-core-bar"><div class="os-sys-core-fill" id="sys-core-fill-${i}" style="width: 0%;"></div></div>
          `;
          coresGrid.appendChild(box);
        });
      }
      summary.cores.forEach((core, i) => {
        const valEl = this.element.querySelector(`#sys-core-val-${i}`);
        const fillEl = this.element.querySelector(`#sys-core-fill-${i}`);
        const u = Math.round(core.usage || 0);
        if (valEl) valEl.textContent = `${u}%`;
        if (fillEl) fillEl.style.width = `${u}%`;
      });
    }

    // Memory
    const memEl = this.element.querySelector("#sys-val-mem");
    if (memEl && summary.memory) {
      const usedGB = (summary.memory.usedBytes / (1024 ** 3)).toFixed(1);
      const totalGB = (summary.memory.totalBytes / (1024 ** 3)).toFixed(1);
      const pct = summary.memory.totalBytes ? Math.round((summary.memory.usedBytes / summary.memory.totalBytes) * 100) : 0;
      memEl.textContent = `${usedGB} / ${totalGB} GB (${pct}%)`;
    }
    this.drawChart("canvas-mem", this.memHistory, 100, "var(--os-metric-memory)");

    // Load & PSI
    const loadEl = this.element.querySelector("#sys-val-load");
    if (loadEl && summary.loadAverage) {
      loadEl.textContent = summary.loadAverage.map(l => l.toFixed(2)).join(" · ");
    }
    const psiEl = this.element.querySelector("#sys-val-psi");
    if (psiEl && summary.pressure) {
      const cpuAvg = (summary.pressure.cpu?.avg10 || 0).toFixed(1);
      const memAvg = (summary.pressure.memory?.avg10 || 0).toFixed(1);
      const ioAvg = (summary.pressure.io?.avg10 || 0).toFixed(1);
      psiEl.textContent = `CPU: ${cpuAvg}% · Mem: ${memAvg}% · IO: ${ioAvg}%`;
    }

    // Disk
    const diskEl = this.element.querySelector("#sys-val-disk");
    if (diskEl && summary.disk) {
      const readMB = ((summary.disk.readBytesPerSecond ?? summary.disk.readBytesPerSec ?? 0) / (1024 * 1024)).toFixed(1);
      const writeMB = ((summary.disk.writeBytesPerSecond ?? summary.disk.writeBytesPerSec ?? 0) / (1024 * 1024)).toFixed(1);
      diskEl.textContent = `R: ${readMB} MB/s · W: ${writeMB} MB/s`;
    }
    const maxDisk = Math.max(10, ...this.diskHistory);
    this.drawChart("canvas-disk", this.diskHistory, maxDisk, "var(--os-metric-disk)");

    // Network
    const netEl = this.element.querySelector("#sys-val-net");
    if (netEl && summary.network) {
      const rxKB = ((summary.network.receivedBytesPerSecond ?? summary.network.rxBytesPerSec ?? 0) / 1024).toFixed(0);
      const txKB = ((summary.network.transmittedBytesPerSecond ?? summary.network.txBytesPerSec ?? 0) / 1024).toFixed(0);
      netEl.textContent = `↓ ${rxKB} KB/s · ↑ ${txKB} KB/s`;
    }
    const maxNet = Math.max(50, ...this.netHistory);
    this.drawChart("canvas-net", this.netHistory, maxNet, "var(--os-metric-network)");
  }

  drawChart(canvasId, data, maxValue, color) {
    const canvas = this.element.querySelector(`#${canvasId}`);
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle grid
    ctx.strokeStyle = tokenColor("var(--os-text-primary)", canvas, 5);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.5);
    ctx.lineTo(w, h * 0.5);
    ctx.stroke();

    // Waveform line
    ctx.beginPath();
    const step = w / (data.length - 1);
    for (let i = 0; i < data.length; i++) {
      const val = Math.max(0, Math.min(maxValue, data[i]));
      const y = h - (val / maxValue) * (h - 6) - 3;
      const x = i * step;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }

    // Stroke
    ctx.strokeStyle = tokenColor(color, canvas);
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Gradient fill
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, tokenColor(color, canvas, 25));
    grad.addColorStop(1, "transparent");
    ctx.fillStyle = grad;
    ctx.fill();
  }

  renderCustomizeTab(container) {
    if (!container) return;
    container.replaceChildren();
    const orderCard = this.el("div", "os-sys-card");
    orderCard.innerHTML = `
      <div class="os-sys-card-title"><i class="bi bi-grid-1x2 text-info"></i> ${this.t("Configure Widgets & Badges")}</div>
      
      <div style="display:flex;align-items:center;justify-content:space-between;padding:5px 8px;background:var(--os-surface-1,rgba(255,255,255,0.04));border-radius:var(--os-radius-sm);margin-bottom:6px;border:1px solid var(--os-border-color,rgba(255,255,255,0.06));">
        <span style="font-size:var(--os-text-2xs);font-weight:600;"><i class="bi bi-tag text-warning"></i> ${this.t("Show Icons in Top Bar Badges")}</span>
        <button class="os-sys-pill-btn pill-applet ${this.settings.showIcons !== false ? 'is-on' : 'is-off'}" id="btn-toggle-icons">
          ${this.settings.showIcons !== false ? this.t("ON") : this.t("OFF")}
        </button>
      </div>

      <div class="os-sys-legend-bar">
        <span style="font-size:calc(var(--os-text-base) * 0.75);font-weight:600;color:var(--os-text-secondary);">${this.t("Legend:")}</span>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="os-sys-legend-pill pill-applet"><i class="bi bi-window-dock"></i> ${this.t("Top Bar Applet")}</span>
          <span class="os-sys-legend-pill pill-graph"><i class="bi bi-graph-up"></i> ${this.t("Overlay Graph")}</span>
        </div>
      </div>

      <div id="sys-cfg-widgets" style="display:flex;flex-direction:column;gap:5px;"></div>
    `;

    const iconsButton = orderCard.querySelector("#btn-toggle-icons");
    if (this.applicationContract) this.bindCommand(iconsButton, { commandId: "desktop.monitor.icons.set", input: () => ({ target: this.config.readTransientTarget(), enabled: !this.settings.showIcons }) });
    else iconsButton.onclick = e => { e.stopPropagation(); this.applyPreferenceChange({ kind: "icons", enabled: !this.settings.showIcons }); };

    const widgetList = orderCard.querySelector("#sys-cfg-widgets");
    this.renderWidgetConfigList(widgetList);
    container.appendChild(orderCard);
  }

  renderWidgetConfigList(container) {
    container.replaceChildren();
    const widgets = this.settings.widgets || [];

    widgets.forEach((w, index) => {
      const isAppletOn = w.showApplet !== false && (w.showApplet || w.enabled);
      const isGraphOn = w.showGraph !== false && (w.showGraph || w.enabled);

      const item = this.el("div", "os-sys-config-item");
      item.innerHTML = `
        <div class="os-sys-config-left">
          <i class="bi ${this.escapeHtml(w.icon || 'bi-activity')} text-primary"></i>
          <span>${this.escapeHtml(w.label)}</span>
        </div>
        <div class="os-sys-config-actions">
          <button class="os-sys-pill-btn pill-applet ${isAppletOn ? 'is-on' : 'is-off'}" id="btn-toggle-applet-${escapeHtml(w.id)}" title="${this.t("Toggle Top Bar Applet badge")}">
            <i class="bi bi-window-dock"></i> ${isAppletOn ? this.t("ON") : this.t("OFF")}
          </button>
          <button class="os-sys-pill-btn pill-graph ${isGraphOn ? 'is-on' : 'is-off'}" id="btn-toggle-graph-${escapeHtml(w.id)}" title="${this.t("Toggle Overlay Graph")}">
            <i class="bi bi-graph-up"></i> ${isGraphOn ? this.t("ON") : this.t("OFF")}
          </button>
          <button class="os-sys-icon-btn btn-up" ${index === 0 ? "disabled" : ""} title="${this.t("Move Up")}"><i class="bi bi-chevron-up"></i></button>
          <button class="os-sys-icon-btn btn-down" ${index === widgets.length - 1 ? "disabled" : ""} title="${this.t("Move Down")}"><i class="bi bi-chevron-down"></i></button>
        </div>
      `;

      for (const [suffix, field, enabled] of [["applet", "showApplet", !isAppletOn], ["graph", "showGraph", !isGraphOn]]) {
        const button = item.querySelector(`#btn-toggle-${suffix}-${w.id}`);
        if (this.applicationContract) this.bindCommand(button, { commandId: "desktop.monitor.widget.visibility.set", input: () => ({ target: this.config.readTransientTarget(), id: w.id, field, enabled }) });
        else button.onclick = e => { e.stopPropagation(); this.applyPreferenceChange({ kind: "visibility", id: w.id, field, enabled }); };
      }
      for (const direction of ["up", "down"]) {
        const button = item.querySelector(`.btn-${direction}`);
        button.dataset.monitorWidget = w.id;
        button.dataset.monitorDirection = direction;
        if ((direction === "up" && index === 0) || (direction === "down" && index === widgets.length - 1)) {
          button.disabled = true;
          continue;
        }
        if (this.applicationContract) this.bindCommand(button, { commandId: "desktop.monitor.widget.move", input: () => ({ target: this.config.readTransientTarget(), id: w.id, direction }) });
        else button.onclick = e => { e.stopPropagation(); this.applyPreferenceChange({ kind: "move", id: w.id, direction }); };
      }

      container.appendChild(item);
    });
  }

  destroy() {
    this.deactivate();
    super.destroy();
  }
}
