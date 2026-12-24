import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { monitorPreferences } from "../../DesktopMonitorModel.js";

const SETTINGS_KEY = "appmage.system-monitor.v2";

export class SystemMonitorApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.consumerId = `panel-applet:${crypto.randomUUID()}`;
    this.settings = this.loadSettings();
    this.lastSnapshot = null;
    this._snapshotHandler = snapshot => this.updateSnapshot(snapshot);
    this._renewal = null;
  }

  loadSettings() {
    let data;
    try {
      data = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    } catch { data = {}; }
    return monitorPreferences(data, { appletDefaults: ["cpu", "memory"] });
  }

  async render() {
    this.applyStyles();
    this.element = this.el("button", "os-panel-button system-monitor-applet");
    this.element.type = "button";
    this.element.title = this.t("System Performance — click to toggle Monitor Overlay");
    this._renderedMetricKey = null;
    
    const triggerToggle = (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      if (this.panel?.openShellOverlay) {
        this.panel.openShellOverlay("systemmonitor");
      } else if (this.panel?.toggleShellOverlay) {
        this.panel.toggleShellOverlay("systemmonitor");
      }
    };

    this.element.addEventListener("click", triggerToggle);
    this.element.addEventListener("contextmenu", triggerToggle);

    this._onSettingsUpdate = (detail) => {
      this.settings = detail ? monitorPreferences(detail, { appletDefaults: ["cpu", "memory"] }) : this.loadSettings();
      this._renderedMetricKey = null;
      if (this.lastSnapshot) this.updateSnapshot(this.lastSnapshot);
    };

    this._onStorage = (e) => {
      if (e.key === SETTINGS_KEY) {
        this._onSettingsUpdate?.(this.loadSettings());
      }
    };

    window.addEventListener("system-monitor-settings-changed", (e) => this._onSettingsUpdate?.(e.detail));
    window.addEventListener("storage", this._onStorage);

    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    socket?.on?.("system-metrics-snapshot", this._snapshotHandler);
    socket?.on?.("system-monitor-settings-changed", this._onSettingsUpdate);
    this.subscribe();
    this._renewal = setInterval(() => this.subscribe(), 20_000);
    return this.element;
  }

  subscribe() {
    this.rpc("SystemRpc.subscribeSystemMetrics", {
      consumerId: this.consumerId, intervalMs: this.settings.intervalMs, processes: false
    }).then(snapshot => this.updateSnapshot(snapshot)).catch(() => {});
  }

  updateSnapshot(snapshot) {
    if (!this.element || !snapshot?.summary) return;
    this.lastSnapshot = snapshot;
    const summary = snapshot.summary;
    const memory = summary.memory?.totalBytes ? (summary.memory.usedBytes / summary.memory.totalBytes) * 100 : 0;
    const diskMB = (((summary.disk?.readBytesPerSecond ?? summary.disk?.readBytesPerSec ?? 0) + (summary.disk?.writeBytesPerSecond ?? summary.disk?.writeBytesPerSec ?? 0)) / (1024 * 1024)).toFixed(1);
    const netKB = (((summary.network?.receivedBytesPerSecond ?? summary.network?.rxBytesPerSec ?? 0) + (summary.network?.transmittedBytesPerSecond ?? summary.network?.txBytesPerSec ?? 0)) / 1024).toFixed(0);

    const values = {
      cpu: { icon: "cpu", text: `${Math.round(summary.cpuUsage || 0)}%`, label: "CPU" },
      memory: { icon: "memory", text: `${Math.round(memory)}%`, label: "RAM" },
      load: { icon: "speedometer2", text: (summary.loadAverage?.[0] || 0).toFixed(2), label: "Load" },
      pressure: { icon: "graph-up-arrow", text: `${Math.round(Math.max(summary.pressure?.cpu?.avg10 || 0, summary.pressure?.memory?.avg10 || 0, summary.pressure?.io?.avg10 || 0))}%`, label: "PSI" },
      disk: { icon: "hdd", text: `${diskMB}M`, label: "Disk" },
      network: { icon: "arrow-down-up", text: `${netKB}K`, label: "Net" }
    };


    const activeMetrics = Array.isArray(this.settings.metrics) && this.settings.metrics.length > 0
      ? this.settings.metrics
      : [this.settings.metric || "cpu"];

    const showIcons = this.settings.showIcons !== false;
    const metricKey = `${activeMetrics.join(",")}:${showIcons}`;

    if (this._renderedMetricKey !== metricKey) {
      this._renderedMetricKey = metricKey;
      const badgeHtml = activeMetrics.map(id => {
        const metric = values[id] || values.cpu;
        // The theme's --os-metric-* colour, made readable on this panel (AppearanceManager); a
        // fixed dark-mode colour here was pale on light panels.
        const iconPart = showIcons ? `<i class="bi bi-${metric.icon} os-metric-${escapeHtml(id in values ? id : "cpu")}"></i>` : "";
        return `<span class="system-monitor-badge-item" data-metric="${escapeHtml(id)}">${iconPart}<span class="system-monitor-val" data-val="${escapeHtml(id)}">${metric.text}</span></span>`;
      }).join(`<span class="system-monitor-divider"></span>`);
      this.element.innerHTML = badgeHtml;
    } else {
      // In-place textContent update without destroying/recreating DOM nodes
      for (const id of activeMetrics) {
        const valEl = this.element.querySelector(`[data-val="${id}"]`);
        const text = values[id]?.text || "--";
        if (valEl && valEl.textContent !== text) {
          valEl.textContent = text;
        }
      }
    }

    this.element.setAttribute("aria-label", this.t("System Monitor: {metrics}", { metrics: activeMetrics.map(id => `${this.t(values[id]?.label || id)} ${values[id]?.text || ""}`).join(", ") }));
  }

  applyStyles() {
    if (document.getElementById("SystemMonitorApplet-style")) return;
    const style = document.createElement("style");
    style.id = "SystemMonitorApplet-style";
    style.textContent = `
      .system-monitor-applet {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        font-variant-numeric: tabular-nums;
        font-size: var(--os-text-2xs);
        font-weight: 600;
        padding: 0 6px;
        height: 30px;
        border-radius: var(--os-radius-sm);
        color: var(--os-ux-panel-color, var(--os-text-primary, var(--bs-body-color)));
        background: color-mix(in srgb, currentColor 7%, transparent);
        border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
        cursor: pointer;
        user-select: none;
        transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      }
      .system-monitor-applet:hover {
        background: color-mix(in srgb, currentColor 13%, transparent);
        border-color: color-mix(in srgb, currentColor 20%, transparent);
      }
      .system-monitor-applet.is-open,
      .system-monitor-applet.is-active {
        background: var(--os-accent-surface, rgba(168, 85, 247, 0.25)) !important;
        border-color: var(--os-accent, #a855f7) !important;
        color: var(--os-ux-panel-color, var(--os-text-primary)) !important;
        box-shadow: 0 0 10px color-mix(in srgb, var(--os-accent) 40%, transparent) !important;
      }
      .system-monitor-badge-item {
        display: inline-flex;
        align-items: center;
        justify-content: flex-end;
        gap: 4px;
        padding: 1px 3px;
      }
      .system-monitor-badge-item i {
        font-size: var(--os-text-2xs);
        flex-shrink: 0;
      }
      .system-monitor-val {
        display: inline-block;
        min-width: 24px;
        text-align: end;
        font-variant-numeric: tabular-nums;
        font-family: var(--app-font-terminal);
        letter-spacing: -0.2px;
      }
      .system-monitor-divider {
        width: 1px;
        height: 10px;
        background: var(--os-border-color, rgba(255, 255, 255, 0.15));
        margin: 0 2px;
        flex-shrink: 0;
      }
    `;
    document.head.append(style);
  }

  destroy() {
    if (this._renewal) clearInterval(this._renewal);
    this._renewal = null;
    this.rpc("SystemRpc.unsubscribeSystemMetrics", { consumerId: this.consumerId }).catch(() => {});
    if (this._onStorage) window.removeEventListener("storage", this._onStorage);
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this._snapshotHandler) socket.off("system-metrics-snapshot", this._snapshotHandler);
    if (socket && this._onSettingsUpdate) socket.off("system-monitor-settings-changed", this._onSettingsUpdate);
    super.destroy();
  }
}

