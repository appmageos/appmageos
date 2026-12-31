import { escapeHtml } from "@appmage/app-sdk";
import { MachinesCapabilityBar } from "./MachinesCapabilityBar.js";
import { formatRuntimeType } from "../views/MachinesEnvironmentView.js";
import { MachinesDevicesPanel, changeRefusal, diskGbOf } from "./MachinesDevicesPanel.js";


export const METRICS_POLL_MS = 2000;
const MIB = 1024 * 1024;

export function formatBytes(bytes) {
  if (bytes >= 1024 * MIB) return `${(bytes / (1024 * MIB)).toFixed(1)} GiB`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.round(bytes)} B`;
}

/**
 * The text and bar widths the Metrics surface shows for one MachinesMetricsRpc.getSnapshot answer
 * (docs/usage.md, "Metrics"). A missing value is "Not available", never an estimate or a default.
 */
export function describeMetrics(snapshot, t = s => s) {
  const na = t("Not available");
  if (!snapshot) return { cpu: t("Measuring…"), memory: na, network: { rx: na, tx: na }, cpuBar: null, memoryBar: null, note: null };
  if (!snapshot.available) {
    const note = snapshot.reason === "not-running" ? t("Not running") : t("The usage could not be read. It is tried again every 2 seconds.");
    return { cpu: na, memory: na, network: { rx: na, tx: na }, cpuBar: null, memoryBar: null, note };
  }
  const m = snapshot.metrics || {};
  const num = v => typeof v === "number" && Number.isFinite(v);
  const cpu = num(m.cpuPercent) ? `${m.cpuPercent}%` : (m.measuring ? t("Measuring…") : na);
  let memory = na;
  if (num(m.memoryUsedBytes)) memory = num(m.memoryLimitBytes) ? `${formatBytes(m.memoryUsedBytes)} / ${formatBytes(m.memoryLimitBytes)}` : formatBytes(m.memoryUsedBytes);
  const rate = v => (num(v) ? `${formatBytes(v)}/s` : (m.measuring ? t("Measuring…") : na));
  return {
    cpu,
    memory,
    network: { rx: rate(m.networkRxBytesPerSecond), tx: rate(m.networkTxBytesPerSecond) },
    cpuBar: num(m.cpuPercent) ? Math.min(100, Math.max(0, m.cpuPercent)) : null,
    memoryBar: num(m.memoryUsedBytes) && num(m.memoryLimitBytes) && m.memoryLimitBytes > 0 ? Math.min(100, Math.round((m.memoryUsedBytes / m.memoryLimitBytes) * 100)) : null,
    note: null
  };
}

/** The stored allocation shown in the hardware form; null where nothing is stored (docs/usage.md, "Hardware and allocations"). */
export function hardwareFormValues(component) {
  const cores = component?.hardware?.cpu?.cores;
  const bytes = component?.hardware?.memory?.sizeBytes;
  return {
    cpuCores: Number.isInteger(cores) && cores > 0 ? cores : null,
    memoryMb: typeof bytes === "number" && bytes > 0 ? Math.round(bytes / MIB) : null,
    diskGb: diskGbOf(component)
  };
}

/** Only the fields the person changed; an empty or unchanged field is not sent. */
export function changedHardware(initial, cpuText, memText, diskText) {
  const out = {};
  const cpu = Number.parseInt(String(cpuText ?? "").trim(), 10);
  const mem = Number.parseInt(String(memText ?? "").trim(), 10);
  if (Number.isInteger(cpu) && cpu > 0 && cpu !== initial?.cpuCores) out.cpuCores = cpu;
  if (Number.isInteger(mem) && mem > 0 && mem !== initial?.memoryMb) out.memoryMb = mem;
  const disk = Number.parseInt(String(diskText ?? "").trim(), 10);
  if (Number.isInteger(disk) && disk > 0 && disk !== initial?.diskGb) out.diskGb = disk;
  return out;
}

/**
 * MachinesMetricsView — per-component metrics sampled from the owning engine through MachinesMetricsRpc.getSnapshot,
 * every METRICS_POLL_MS while mounted. No host-wide data.
 */
export class MachinesMetricsView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.component = null;
    this.snapshot = null;
    this.capabilityBar = null;
    this._pollTimer = null;
    this._inFlight = false;
    this._destroyed = false;

    this._fsHandler = () => {
      this.capabilityBar?.setData(this.component, "metrics", !!document.fullscreenElement);
    };
  }

  /** As the service decides it (MachinesTypes.js, loginStart): the machine's own choice, else its environment's. */
  startsAtLogin() {
    const own = this.component?.lifecyclePolicy || {};
    const environment = (this.host.environments || []).find(item => item.id === this.component?.environmentId);
    return Boolean(own.autoStart || (!own.autoStartChosen && environment?.policies?.lifecycle?.autoStart));
  }

  setComponent(component) {
    if (component?.id !== this.component?.id) this.snapshot = null;
    this.component = component;
    this.devices?.setComponent(component);
    // What is typed in the hardware form stays: nothing is drawn again for news that isn't shown here, and else it is put back.
    if (this.shownPart() !== this._shown) {
      const typed = this.typedHardware();
      this.render();
      this.putBack(typed);
    }
    this.startPolling();
  }

  shownPart() {
    const c = this.component;
    return JSON.stringify([c?.id, c?.name, c?.runtimeType, c?.live?.health, c?.live?.ipv4, c?.hardware, c?.lifecyclePolicy]);
  }

  /** The fields that differ from what the form was filled with, and which one has the focus. */
  typedHardware() {
    const fields = ["comp-hw-cpu", "comp-hw-mem", "comp-hw-disk"].map(id => this.container?.querySelector?.(`#${id}`)).filter(Boolean);
    const id = this._filledFor;
    return { id, focus: fields.find(field => field === document.activeElement)?.id, values: fields.filter(field => field.value !== (this._filled[field.id] ?? "")).map(field => [field.id, field.value]) };
  }

  putBack({ id, focus, values }) {
    if (id !== this.component?.id) return;
    for (const [field, value] of values) this.container.querySelector(`#${field}`).value = value;
    if (focus) this.container.querySelector(`#${focus}`).focus();
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-metrics-container";
    this.container.style.cssText = "display:flex; flex-direction:column; height:100%; overflow-y:auto; background:var(--machines-bg); color:var(--machines-text); position:relative;";
    parentEl.appendChild(this.container);
    document.addEventListener("fullscreenchange", this._fsHandler);
    this.render();
    this.startPolling();
  }

  startPolling() {
    if (this._destroyed || !this.component?.id || this._pollTimer) return;
    this.poll();
    this._pollTimer = setInterval(() => this.poll(), METRICS_POLL_MS);
  }

  stopPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = null;
  }

  async poll() {
    if (this._destroyed || this._inFlight || !this.component?.id) return;
    const componentId = this.component.id;
    this._inFlight = true;
    try {
      const snapshot = await this.host.rpc("MachinesMetricsRpc.getSnapshot", { componentId });
      if (!this._destroyed && this.component?.id === componentId) this.snapshot = snapshot;
    } catch (error) {
      if (this.snapshot?.reason !== "rpc-error") this.log.warn("The usage of a machine could not be read", { code: error?.code, error: error?.message });
      if (!this._destroyed && this.component?.id === componentId) this.snapshot = { componentId, available: false, reason: "rpc-error" };
    } finally {
      this._inFlight = false;
    }
    if (!this._destroyed) this.updateLiveGauges();
  }

  updateLiveGauges() {
    if (!this.container?.querySelector) return;
    const view = describeMetrics(this.snapshot, s => this.host.t(s));
    const set = (selector, text) => { const el = this.container.querySelector(selector); if (el) el.textContent = text; };
    const bar = (selector, pct) => { const el = this.container.querySelector(selector); if (el) { el.style.width = `${pct ?? 0}%`; el.style.opacity = pct === null ? "0" : "1"; } };
    set(".metric-cpu-val", view.cpu);
    set(".metric-mem-val", view.memory);
    set(".metric-net-rx", view.network.rx);
    set(".metric-net-tx", view.network.tx);
    set(".metric-note", view.note || this.host.t("Sampled from the engine every 2 seconds"));
    if (this.snapshot?.available) set(".machine-address", this.snapshot.ipv4 || this.host.t("Not available"));
    bar(".metric-cpu-bar", view.cpuBar);
    bar(".metric-mem-bar", view.memoryBar);
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const compName = this.component?.name || this.host.t("Component");
    const view = describeMetrics(this.snapshot, s => this.host.t(s));
    const hw = hardwareFormValues(this.component);
    const ipv4 = this.component?.live?.ipv4 || null;
    this._shown = this.shownPart();
    this._filledFor = this.component?.id;
    this._filled = { "comp-hw-cpu": String(hw.cpuCores ?? ""), "comp-hw-mem": String(hw.memoryMb ?? ""), "comp-hw-disk": String(hw.diskGb ?? "") };

    // 1. Top Capability Switcher Bar (only when in dedicated tab)
    // Each render replaces the bar; the old one must release its document listeners first.
    this.capabilityBar?.destroy();
    this.capabilityBar = null;
    if (this.callbacks.showCapabilityBar !== false) {
      this.capabilityBar = new MachinesCapabilityBar(this.host, {
        onSwitchSurface: (surfaceId) => this.host.drillIntoComponent(this.component.id, surfaceId),
        onToggleFullscreen: () => this.toggleFullscreen()
      });
      this.capabilityBar.mount(this.container);
      this.capabilityBar.setData(this.component, "metrics", !!document.fullscreenElement);
    }

    // 2. Metrics Content Canvas
    const content = document.createElement("div");
    content.style.cssText = "padding:24px 32px; max-width:1100px; margin:0 auto; width:100%; box-sizing:border-box;";

    content.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:24px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="env-dot ${this.component?.live?.health === "running" ? "running" : ""}" style="width:10px; height:10px;"></span>
          <h2 style="margin:0; font-size:1.125rem; font-weight:750; color:var(--os-text-primary);"><span data-i18n-skip>${escapeHtml(compName)}</span> ${escapeHtml(this.host.t("Telemetry"))}</h2>
        </div>
        <div style="font-size:0.75rem; color:var(--machines-muted); display:flex; align-items:center; gap:6px;">
          <span class="metric-note">${escapeHtml(view.note || this.host.t("Sampled from the engine every 2 seconds"))}</span>
        </div>
      </div>

      <!-- Real-Time Metrics Cards -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:16px; margin-bottom:28px;">
        <!-- CPU Gauge -->
        <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <span style="font-size:0.8125rem; color:var(--machines-muted); display:flex; align-items:center; gap:6px;">
              <i class="bi bi-cpu" style="color:var(--os-accent, #6366f1);"></i> ${escapeHtml(this.host.t("CPU Usage"))}
            </span>
            <strong class="metric-cpu-val" style="font-size:1.125rem; color:var(--os-text-primary);">${escapeHtml(view.cpu)}</strong>
          </div>
          <div style="width:100%; height:6px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-pill); overflow:hidden;">
            <div class="metric-cpu-bar" style="width:${escapeHtml(view.cpuBar ?? 0)}%; opacity:${view.cpuBar === null ? 0 : 1}; height:100%; background:var(--os-accent, #6366f1); border-radius:var(--os-radius-pill);"></div>
          </div>
        </div>

        <!-- Memory Gauge -->
        <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <span style="font-size:0.8125rem; color:var(--machines-muted); display:flex; align-items:center; gap:6px;">
              <i class="bi bi-memory" style="color:var(--os-info);"></i> ${escapeHtml(this.host.t("Memory"))}
            </span>
            <strong class="metric-mem-val" style="font-size:1.125rem; color:var(--os-text-primary);">${escapeHtml(view.memory)}</strong>
          </div>
          <div style="width:100%; height:6px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-pill); overflow:hidden;">
            <div class="metric-mem-bar" style="width:${escapeHtml(view.memoryBar ?? 0)}%; opacity:${view.memoryBar === null ? 0 : 1}; height:100%; background:var(--os-info); border-radius:var(--os-radius-pill);"></div>
          </div>
        </div>
      </div>

      <!-- Network Throughput Card -->
      <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); margin-bottom:28px;">
        <div style="font-size:0.8125rem; color:var(--machines-muted); margin-bottom:8px; display:flex; align-items:center; gap:6px;">
          <i class="bi bi-arrow-left-right" style="color:var(--os-success);"></i> ${escapeHtml(this.host.t("Network Throughput"))}
        </div>
        <div class="metric-net-val" style="font-size:0.875rem; font-family:var(--os-font-mono, monospace);">
          <span style="color:var(--machines-muted);" data-i18n="↓ Rx:">↓ Rx:</span> <strong class="metric-net-rx">${escapeHtml(view.network.rx)}</strong> &nbsp; <span style="color:var(--machines-muted);" data-i18n="↑ Tx:">↑ Tx:</span> <strong class="metric-net-tx">${escapeHtml(view.network.tx)}</strong>
        </div>
      </div>

      <!-- Hardware & Allocations Table with Edit Controls -->
      <div style="display:flex; justify-content:space-between; align-items:center; margin:0 0 12px 0;">
        <h3 style="font-size:0.9375rem; font-weight:700; margin:0; color:var(--os-text-primary);">${escapeHtml(this.host.t("Hardware & Allocations"))}</h3>
        <button type="button" class="machines-btn machines-btn-ghost action-save-hw" style="padding:4px 10px; font-size:0.75rem; color:var(--os-accent, #6366f1);">
          <i class="bi bi-check2"></i> <span>${escapeHtml(this.host.t("Apply Hardware"))}</span>
        </button>
      </div>
      <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); overflow:hidden; margin-bottom:28px;">
        <table style="width:100%; border-collapse:collapse; font-size:0.8125rem;">
          <tbody>
            <tr style="border-bottom:1px solid var(--machines-border);">
              <td style="padding:10px 14px; color:var(--machines-muted); width:35%;">${escapeHtml(this.host.t("Instance Type"))}</td>
              <td style="padding:10px 14px; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.host.t(formatRuntimeType(this.component?.runtimeType)))}</td>
            </tr>
            <tr style="border-bottom:1px solid var(--machines-border);">
              <td style="padding:10px 14px; color:var(--machines-muted);">${escapeHtml(this.host.t("Network Address"))}</td>
              <td class="machine-address" style="padding:10px 14px; font-family:var(--os-font-mono, monospace); color:var(--os-text-primary); user-select:text;">${escapeHtml(ipv4 || this.host.t("Not available"))}</td>
            </tr>
            <tr style="border-bottom:1px solid var(--machines-border);">
              <td style="padding:10px 14px; color:var(--machines-muted);">${escapeHtml(this.host.t("Allocated CPU Cores"))}</td>
              <td style="padding:6px 14px;">
                <input type="number" id="comp-hw-cpu" class="machines-form-input" style="width:90px; padding:4px 8px; font-size:0.8125rem;" min="1" max="64" value="${escapeHtml(hw.cpuCores ?? "")}" placeholder="${escapeHtml(this.host.t("Not set"))}" />
              </td>
            </tr>
            <tr style="border-bottom:1px solid var(--machines-border);">
              <td style="padding:10px 14px; color:var(--machines-muted);">${escapeHtml(this.host.t("RAM Memory (MB)"))}</td>
              <td style="padding:6px 14px;">
                <input type="number" id="comp-hw-mem" class="machines-form-input" style="width:120px; padding:4px 8px; font-size:0.8125rem;" min="256" step="256" value="${escapeHtml(hw.memoryMb ?? "")}" placeholder="${escapeHtml(this.host.t("Not set"))}" />
              </td>
            </tr>
            ${hw.diskGb ? `<tr>
              <td style="padding:10px 14px; color:var(--machines-muted);"><label for="comp-hw-disk">${escapeHtml(this.host.t("Disk (GB)"))}</label></td>
              <td style="padding:6px 14px;">
                <input type="number" id="comp-hw-disk" class="machines-form-input" style="width:120px; padding:4px 8px; font-size:0.8125rem;" min="${escapeHtml(hw.diskGb)}" step="1" value="${escapeHtml(hw.diskGb)}" />
                <small style="color:var(--machines-muted);">${escapeHtml(this.host.t("A disk can be made larger, not smaller."))}</small>
              </td>
            </tr>` : ""}
          </tbody>
        </table>
        <div class="machine-hw-said" role="status">${/* label-ok: our own sentence about the change */ escapeHtml(this._hwSaid?.id === this.component?.id ? this._hwSaid?.text || "" : "")}</div>
      </div>

      <div class="machines-devices-place"></div>

      <!-- Governance & Lifecycle Policy (Collapsed & Read-Only) -->
      <details style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); margin-bottom:28px; overflow:hidden;">
        <summary style="padding:14px 16px; font-size:0.875rem; font-weight:650; color:var(--os-text-primary); cursor:pointer; display:flex; align-items:center; justify-content:space-between; user-select:none;">
          <div style="display:flex; align-items:center; gap:8px;">
            <i class="bi bi-shield-check" style="color:var(--machines-muted); font-size:1rem;"></i>
            <span>${escapeHtml(this.host.t("Governance & Lifecycle Policy"))}</span>
          </div>
          <span style="font-size:0.75rem; color:var(--machines-muted); font-weight:normal; display:flex; align-items:center; gap:4px;">
            ${escapeHtml(this.host.t("View Policy"))} <i class="bi bi-chevron-down" style="font-size:0.75rem;"></i>
          </span>
        </summary>
        <div style="padding:0 16px 16px 16px; border-top:1px solid var(--machines-border);">
          <table style="width:100%; border-collapse:collapse; font-size:0.8125rem; margin-top:10px;">
            <tbody>
              <tr style="border-bottom:1px solid var(--machines-border);">
                <td style="padding:8px 0; color:var(--machines-muted); width:45%;">${escapeHtml(this.host.t("Start when you log in"))}</td>
                <td style="padding:8px 0; font-weight:600; color:var(--os-text-primary);">${this.startsAtLogin() ? `<span style="color:var(--os-success);">● ${escapeHtml(this.host.t("Enabled"))}</span>` : `<span style="color:var(--machines-muted);">○ ${escapeHtml(this.host.t("Disabled"))}</span>`}</td>
              </tr>
              <tr style="border-bottom:1px solid var(--machines-border);">
                <td style="padding:8px 0; color:var(--machines-muted);">${escapeHtml(this.host.t("Crash Restart Policy"))}</td>
                <td style="padding:8px 0; font-weight:600; color:var(--os-text-primary); text-transform:capitalize;">${escapeHtml(this.component?.lifecyclePolicy?.restartPolicy || "on-failure")}</td>
              </tr>
              <tr style="border-bottom:1px solid var(--machines-border);">
                <td style="padding:8px 0; color:var(--machines-muted);">${escapeHtml(this.host.t("Shutdown Timeout"))}</td>
                <td style="padding:8px 0; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.component?.lifecyclePolicy?.shutdownTimeoutSeconds || 30)}s</td>
              </tr>
              <tr style="border-bottom:1px solid var(--machines-border);">
                <td style="padding:8px 0; color:var(--machines-muted);">${escapeHtml(this.host.t("Boot Priority"))}</td>
                <td style="padding:8px 0; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.component?.lifecyclePolicy?.bootPriority || 0)}</td>
              </tr>
              <tr>
                <td style="padding:8px 0; color:var(--machines-muted);">${escapeHtml(this.host.t("Boot Delay"))}</td>
                <td style="padding:8px 0; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.component?.lifecyclePolicy?.bootDelaySeconds || 0)}s</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
    `;

    if (this.component) {
      if (!this.devices) { this.devices = new MachinesDevicesPanel(this.host, this.log); this.devices.setComponent(this.component); }
      content.querySelector(".machines-devices-place")?.replaceWith(this.devices.el);
    }

    const saveHwBtn = content.querySelector(".action-save-hw");
    saveHwBtn?.addEventListener("click", async () => {
      const t = key => escapeHtml(this.host.t(key));
      const label = (icon, key) => { saveHwBtn.innerHTML = `<i class="bi ${icon}"></i> <span>${t(key)}</span>`; };
      const changes = changedHardware(hw, content.querySelector("#comp-hw-cpu")?.value, content.querySelector("#comp-hw-mem")?.value, content.querySelector("#comp-hw-disk")?.value);
      const id = this.component.id;
      const say = text => {
        this._hwSaid = { id, text };
        const place = this.container?.querySelector(".machine-hw-said");
        if (place && this.component?.id === id) place.textContent = text;
      };
      say("");
      const restore = () => setTimeout(() => {
        if (this._destroyed) return;
        saveHwBtn.disabled = false;
        label("bi-check2", "Apply Hardware");
      }, 2500);
      if (!Object.keys(changes).length) {
        label("bi-info-circle", "Nothing to apply");
        restore();
        return;
      }
      saveHwBtn.disabled = true;
      saveHwBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:4px;"></span> ${t("Applying…")}`;
      try {
        const result = await this.host.updateComponentHardware(this.component.id, changes);
        const refreshed = (this.host.components || []).find(item => item.id === this.component.id);
        if (refreshed) this.component = refreshed;
        if (result?.stillRunning) {
          label("bi-hourglass-split", "Applying…");
          say(this.host.t("This takes longer than usual and goes on by itself. Machines shows it below until it is done."));
        } else if (result?.applied === false) label("bi-exclamation-triangle", "Saved, not applied to the running instance");
        else label("bi-check2", "Applied");
        if (result?.diskAtNextStart) say(this.host.t("The disk gets its new size when the machine starts the next time."));
      } catch (err) {
        this.log.warn(`Hardware update failed: ${err?.message || err}`);
        label("bi-exclamation-circle", "Apply failed");
        say(changeRefusal(err, text => this.host.t(text)));
      }
      restore();
    });

    this.container.appendChild(content);
  }

  toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
    } else {
      this.container?.requestFullscreen?.();
    }
  }

  destroy() {
    this._destroyed = true;
    this.stopPolling();
    document.removeEventListener("fullscreenchange", this._fsHandler);
    this.capabilityBar?.destroy();
    this.capabilityBar = null;
    this.devices?.destroy();
    this.container?.remove();
  }
}
