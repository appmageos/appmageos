import { escapeHtml } from "@appmage/app-sdk";
import { diskMissing, machineProblem, machineStatus, noticeHtml, openPortsText, unreachable } from "../MachineStatus.js";
import { MachinesBoxDetails } from "./MachinesBoxDetails.js";
import { MachinesConsoleView } from "../console/MachinesConsoleView.js";
import { MachinesTerminalView } from "../console/MachinesTerminalView.js";
import { MachinesLogsView } from "../console/MachinesLogsView.js";
import { MachinesMetricsView } from "../console/MachinesMetricsView.js";
import { MachinesEnvironmentPolicyDialog } from "../dialogs/MachinesEnvironmentPolicyDialog.js";


export function formatRuntimeType(type, short = false) {
  if (!type) return short ? "VM" : "Virtual Machine";
  const str = String(type).toLowerCase();
  if (str.includes("vm")) return short ? "VM" : "Virtual Machine";
  if (str.includes("system") || str.includes("incus-container")) return short ? "System" : "System Container";
  if (str.includes("app") || str.includes("podman") || str.includes("oci") || str.includes("container")) return short ? "App" : "App Container";
  return short ? "VM" : "Virtual Machine";
}

/** Anything the engine may still be running, also when it hangs, is stuck stopping or its state isn't known. */
const canForceStop = (comp) => !diskMissing(comp) && !["stopped", "creating", "deleting"].includes(comp.live?.health || "stopped");

function deleteQuestion(host, comp) {
  return ["running", "paused", "stopping"].includes(comp.live?.health)
    ? host.t("Delete {name}? It is running: it is stopped at once, and everything in it is deleted. This can't be undone.", { name: comp.name })
    : host.t("Delete {name} and everything in it? This can't be undone.", { name: comp.name });
}

/** With what the engine says about the data in its own volumes, read now: the answer is always to this very question. */
const withOwnData = async (host, question, comps, options) => [question, await host.ownDataWords?.(comps, options)].filter(Boolean).join("\n\n");

/** A workload goes with its machines: the question names how many, and that what is in them goes too. */
export function deleteWorkloadQuestion(host, workload, components = []) {
  const count = components.filter(item => item.workloadId === workload.id).length;
  return count
    ? host.t("Delete the workload {name}? Its machines ({count}) are stopped and deleted with everything in them. This can't be undone.", { name: workload.name, count })
    : host.t("Delete the workload {name}? It has no machines.", { name: workload.name });
}

/**
 * MachinesEnvironmentView — 3-Column Master-Detail Workspace
 *
 * Col 1: Workloads list with collapsible rail, icon filter dropdown, and + New Workload.
 * Col 2: Components list with collapsible rail, icon filter dropdown, and + Add Instance.
 * Col 3: Details Area — toggles between Workload Overview and Component Inspector with cached live surfaces.
 */
export class MachinesEnvironmentView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.environment = null;
    this.workloads = [];
    this.components = [];

    this.selectedWorkloadId = null;
    this.selectedComponentId = null;
    this.activeSurface = "metrics"; // "metrics" | "terminal" | "logs" | "display"

    this.workloadFilter = "all";    // "all" | "running" | "stopped"
    this.componentFilter = "all";   // "all" | "vm" | "container" | "running" | "stopped"

    this.isWorkloadsCollapsed = false;
    this.isComponentsCollapsed = false;
    this.isCompsSectionOpen = true;
    this.isResSectionOpen = true;

    // Cache active surface instances so switching tabs does not tear down terminal sessions
    this.surfaceViews = new Map();
    this.cachedComponentId = null;

    this.activeMenuEl = null;
    this._docClickHandler = () => {
      if (this.activeMenuEl) {
        this.activeMenuEl.remove();
        this.activeMenuEl = null;
      }
      const more = this.container?.querySelector(".machines-comp-dropdown");
      if (more) more.style.display = "none";
    };
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-3col-workspace";
    parentEl.appendChild(this.container);
    document.addEventListener("click", this._docClickHandler);
    this.render();
  }

  get component() {
    return this.components.find(c => c.id === this.selectedComponentId && c.workloadId === this.selectedWorkloadId);
  }

  setEnvironmentData(env, workloads, components, tab = {}) {
    this.environment = env;
    this.workloads = Array.isArray(workloads) ? workloads : [];
    this.components = Array.isArray(components) ? components : [];

    this.selectedWorkloadId = this.workloads.find(w => w.id === tab.workloadId)?.id || this.workloads[0]?.id || null;
    this.selectedComponentId = tab.componentId || null;
    if (!this.component) this.selectedComponentId = null;

    const shown = JSON.stringify([env, this.workloads, this.components, this.host.resources, this.selectedWorkloadId, this.selectedComponentId, this.host.loadState?.errors],
      (key, value) => (key === "metrics" ? undefined : value));
    if (shown === this._shown) return; // nothing in sight changed
    const again = this._shown !== undefined;
    this._shown = shown;
    if (!again || !this.container) return this.render();
    // Drawn again under the person's hands: the field they type in and the places in the lists stay.
    const lists = () => [...this.container.querySelectorAll(".machines-col-list, .machines-metrics-container")];
    const places = lists().map(list => list.scrollTop);
    const focused = this.container.contains(document.activeElement) ? document.activeElement : null;
    this.render();
    lists().forEach((list, index) => { list.scrollTop = places[index] || 0; });
    if (focused && this.container.contains(focused)) focused.focus({ preventScroll: true });
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    if (!this.environment) {
      this.container.innerHTML = `
        <div class="machines-empty-state" style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center;">
          <i class="bi bi-folder-x machines-empty-icon" style="font-size:2.5rem; color:var(--machines-muted);"></i>
          <div class="machines-empty-title" style="font-size:1.125rem; font-weight:700; margin-top:12px; color:var(--os-text-primary);">${escapeHtml(this.host.t("No Environment Selected"))}</div>
          <div class="machines-empty-sub" style="font-size:0.875rem; color:var(--machines-muted); margin-top:4px;">${escapeHtml(this.host.t("Select an environment from the top-left scope menu."))}</div>
        </div>
      `;
      return;
    }

    // ==========================================
    // COLUMN 1: Workloads (~240px or 44px collapsed)
    // ==========================================
    const col1 = document.createElement("aside");
    col1.className = `machines-col-workloads ${this.isWorkloadsCollapsed ? "collapsed" : ""}`;
    // On a phone the workloads become a drawer, and the components and the details show one at a time.
    col1.setAttribute("data-os-adaptive", "sidebar");
    col1.setAttribute("data-os-open-items", ".machines-col-item");
    if (this.isWorkloadsCollapsed) {
      col1.style.cssText = "inline-size:44px; min-inline-size:44px; flex:0 0 44px; block-size:100%; background:var(--os-surface-1); border-inline-end:1px solid var(--machines-border); display:flex; flex-direction:column; align-items:center; overflow:hidden;";
      col1.innerHTML = `
        <button type="button" class="machines-mini-btn action-expand-col1" title="${escapeHtml(this.host.t("Expand Workloads"))}" style="margin:10px 0; inline-size:28px; block-size:28px;">
          <i class="bi bi-chevron-bar-right"></i>
        </button>
        <div style="writing-mode:vertical-rl; transform:rotate(180deg); font-size:0.75rem; font-weight:700; color:var(--machines-muted); margin-top:16px; letter-spacing:0.05em;">
          ${escapeHtml(this.host.t("WORKLOADS"))} (${this.workloads.length})
        </div>
      `;
      col1.querySelector(".action-expand-col1")?.addEventListener("click", () => {
        this.isWorkloadsCollapsed = false;
        this.render();
      });
    } else {
      col1.style.cssText = "inline-size:240px; min-inline-size:240px; flex:0 0 240px; block-size:100%; background:var(--os-surface-1); border-inline-end:1px solid var(--machines-border); display:flex; flex-direction:column; overflow:hidden;";
      col1.innerHTML = `
        <div class="machines-col-header" style="height:42px; min-height:42px; padding:0 12px; display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid var(--machines-border); background:var(--os-surface-1); flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:6px; font-size:0.8125rem; font-weight:700; color:var(--os-text-primary);">
            <i class="bi bi-stack" style="color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
            <span>${escapeHtml(this.host.t("Workloads"))}</span>
            <span style="font-size:0.6875rem; background:var(--os-surface-2, #f1f5f9); color:var(--machines-muted); padding:1px 6px; border-radius:var(--os-radius-pill); font-weight:600;">${this.workloads.length}</span>
          </div>
          <div style="display:flex; align-items:center; gap:4px;">
            <button type="button" class="machines-mini-btn action-filter-wl" title="${escapeHtml(this.host.t("Filter Workloads"))}">
              <i class="bi bi-funnel"></i>
            </button>
            <button type="button" class="machines-mini-btn action-new-workload" title="${escapeHtml(this.host.t("New Workload"))}">
              <i class="bi bi-plus-lg"></i>
            </button>
            <button type="button" class="machines-mini-btn action-collapse-col1" title="${escapeHtml(this.host.t("Collapse Panel"))}">
              <i class="bi bi-chevron-bar-left"></i>
            </button>
          </div>
        </div>

        <div class="machines-col-list col-workloads-list" style="flex:1; overflow-y:auto; padding:6px; display:flex; flex-direction:column; gap:3px;"></div>
      `;

      col1.querySelector(".action-collapse-col1")?.addEventListener("click", () => {
        this.isWorkloadsCollapsed = true;
        this.render();
      });

      col1.querySelector(".action-new-workload")?.addEventListener("click", () => {
        this.host.showCreateWorkloadDialog(this.environment.id);
      });

      col1.querySelector(".action-filter-wl")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openFilterMenu(e.currentTarget, [
          { id: "all", label: this.host.t("All Workloads") },
          { id: "running", label: this.host.t("Running Only") },
          { id: "stopped", label: this.host.t("Stopped Only") }
        ], this.workloadFilter, (val) => {
          this.workloadFilter = val;
          this.render();
        });
      });

      const wlsList = col1.querySelector(".col-workloads-list");
      const filteredWls = this.workloads.filter(wl => {
        const wlComps = this.components.filter(c => c.workloadId === wl.id);
        const hasRunning = wlComps.some(c => c.live?.health === "running");
        if (this.workloadFilter === "running") return hasRunning;
        if (this.workloadFilter === "stopped") return !hasRunning;
        return true;
      });

      if (filteredWls.length === 0) {
        wlsList.innerHTML = `
          <div style="padding:20px 12px; text-align:center; color:var(--machines-muted); font-size:0.75rem;">
            ${escapeHtml(this.host.t("No workloads match filter"))}
          </div>
        `;
      } else {
        for (const wl of filteredWls) {
          const wlComps = this.components.filter(c => c.workloadId === wl.id);
          const runningComps = wlComps.filter(c => c.live?.health === "running");
          const isWlSelected = wl.id === this.selectedWorkloadId;

          const item = document.createElement("div");
          item.className = `machines-col-item ${isWlSelected ? "active" : ""}`;

          item.innerHTML = `
            <div style="display:flex; flex-direction:column; min-width:0; flex:1;">
              <div class="machines-col-item-title">
                <i class="bi bi-layers" style="color:${isWlSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "inherit"}; font-size:0.875rem;"></i>
                <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>${escapeHtml(wl.name)}</span>
              </div>
              <div class="machines-col-item-sub">
                ${wlComps.length} ${escapeHtml(this.host.t("instances"))} · <span style="color:${runningComps.length > 0 ? "#16a34a" : "inherit"}; font-weight:${runningComps.length > 0 ? "600" : "normal"};">${runningComps.length} ${escapeHtml(this.host.t("running"))}</span>
              </div>
            </div>
            <span class="env-dot ${runningComps.length > 0 ? "running" : ""}" style="flex-shrink:0; margin-inline-start:6px;"></span>
          `;

          item.addEventListener("click", () => {
            this.host.drillIntoWorkload(wl.id);
          });

          wlsList.appendChild(item);
        }
      }
    }
    this.container.appendChild(col1);

    // ==========================================
    // COLUMN 2: Components (~280px or 44px collapsed)
    // ==========================================
    const col2 = document.createElement("aside");
    col2.className = `machines-col-components ${this.isComponentsCollapsed ? "collapsed" : ""}`;
    col2.setAttribute("data-os-adaptive", "list");
    col2.setAttribute("data-os-open-items", ".machines-col-item");

    const activeWl = this.workloads.find(w => w.id === this.selectedWorkloadId);
    const wlComps = this.components.filter(c => c.workloadId === this.selectedWorkloadId);

    if (this.isComponentsCollapsed) {
      col2.style.cssText = "inline-size:44px; min-inline-size:44px; flex:0 0 44px; block-size:100%; background:var(--os-surface-1); border-inline-end:1px solid var(--machines-border); display:flex; flex-direction:column; align-items:center; overflow:hidden;";
      col2.innerHTML = `
        <button type="button" class="machines-mini-btn action-expand-col2" title="${escapeHtml(this.host.t("Expand Components"))}" style="margin:10px 0; inline-size:28px; block-size:28px;">
          <i class="bi bi-chevron-bar-right"></i>
        </button>
        <div style="writing-mode:vertical-rl; transform:rotate(180deg); font-size:0.75rem; font-weight:700; color:var(--machines-muted); margin-top:16px; letter-spacing:0.05em;">
          ${escapeHtml(this.host.t("COMPONENTS"))} (${wlComps.length})
        </div>
      `;
      col2.querySelector(".action-expand-col2")?.addEventListener("click", () => {
        this.isComponentsCollapsed = false;
        this.render();
      });
    } else {
      col2.style.cssText = "inline-size:280px; min-inline-size:280px; flex:0 0 280px; block-size:100%; background:var(--os-surface-1); border-inline-end:1px solid var(--machines-border); display:flex; flex-direction:column; overflow:hidden;";
      col2.innerHTML = `
        <div class="machines-col-header" style="height:42px; min-height:42px; padding:0 12px; display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid var(--machines-border); background:var(--os-surface-1); flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:6px; font-size:0.8125rem; font-weight:700; color:var(--os-text-primary);">
            <i class="bi bi-cpu" style="color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
            <span>${escapeHtml(this.host.t("Components"))}</span>
            <span style="font-size:0.6875rem; background:var(--os-surface-2, #f1f5f9); color:var(--machines-muted); padding:1px 6px; border-radius:var(--os-radius-pill); font-weight:600;">${wlComps.length}</span>
          </div>
          <div style="display:flex; align-items:center; gap:4px;">
            <button type="button" class="machines-mini-btn action-filter-comp" title="${escapeHtml(this.host.t("Filter Components"))}">
              <i class="bi bi-funnel"></i>
            </button>
            <button type="button" class="machines-mini-btn action-add-comp" title="${escapeHtml(this.host.t("Add Machine or Container"))}">
              <i class="bi bi-plus-lg"></i>
            </button>
            <button type="button" class="machines-mini-btn action-collapse-col2" title="${escapeHtml(this.host.t("Collapse Panel"))}">
              <i class="bi bi-chevron-bar-left"></i>
            </button>
          </div>
        </div>
        <div class="col-components-notice"></div>
        <div class="machines-col-list col-components-list" style="flex:1; overflow-y:auto; padding:6px; display:flex; flex-direction:column; gap:3px;"></div>
      `;

      col2.querySelector(".action-collapse-col2")?.addEventListener("click", () => {
        this.isComponentsCollapsed = true;
        this.render();
      });

      col2.querySelector(".action-add-comp")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openAddComponentMenu(e.currentTarget, this.environment?.id, this.selectedWorkloadId);
      });

      col2.querySelector(".action-filter-comp")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openFilterMenu(e.currentTarget, [
          { id: "all", label: this.host.t("All Instances") },
          { id: "box", label: this.host.t("Boxes") },
          { id: "vm", label: this.host.t("Virtual Machines") },
          { id: "system-container", label: this.host.t("System Containers") },
          { id: "app-container", label: this.host.t("App Containers") },
          { id: "running", label: this.host.t("Running Only") },
          { id: "stopped", label: this.host.t("Stopped Only") }
        ], this.componentFilter, (val) => {
          this.componentFilter = val;
          this.render();
        });
      });

      const compsList = col2.querySelector(".col-components-list");
      const unread = this.host.loadState?.errors?.components;
      const problem = unread ? this.host.t("The machines could not be read. This list may be out of date.")
        : wlComps.some(unreachable) ? this.host.t("Some machines can't be reached at the moment, so whether they are running isn't known. Nothing was changed.") : "";
      if (problem) {
        col2.querySelector(".col-components-notice").innerHTML = noticeHtml(problem, this.host.t("Try again"));
        col2.querySelector(".action-reload")?.addEventListener("click", () => this.host.runCommand("machines.refresh"));
      }
      const filteredComps = wlComps.filter(c => {
        if (this.componentFilter === "box") return Boolean(c.box);
        if (c.box && !["all", "running", "stopped"].includes(this.componentFilter)) return false;
        if (this.componentFilter === "vm") return c.runtimeType?.includes("vm");
        if (this.componentFilter === "system-container") return c.runtimeType?.includes("system") || c.runtimeType === "incus-container";
        if (this.componentFilter === "app-container" || this.componentFilter === "podman") return c.runtimeType?.includes("podman") || c.runtimeType?.includes("app") || c.runtimeType === "container";
        if (this.componentFilter === "running") return c.live?.health === "running";
        if (this.componentFilter === "stopped") return c.live?.health !== "running";
        return true;
      });

      if (filteredComps.length === 0) {
        compsList.innerHTML = `
          <div style="padding:24px 12px; text-align:center; color:var(--machines-muted); font-size:0.75rem;">
            ${escapeHtml(this.host.t(unread ? "Nothing to show" : wlComps.length ? "No components match filter" : "No machines here yet"))}
            <div style="margin-top:10px;">
              <button type="button" class="machines-btn machines-btn-secondary action-add-instance-inline" style="padding:4px 10px; font-size:0.75rem;">
                <i class="bi bi-plus"></i> <span>${escapeHtml(this.host.t("Add Component"))}</span> <i class="bi bi-chevron-down ms-1" style="font-size:0.65rem;"></i>
              </button>
            </div>
          </div>
        `;
        compsList.querySelector(".action-add-instance-inline")?.addEventListener("click", (e) => {
          e.stopPropagation();
          this.openAddComponentMenu(e.currentTarget, this.environment?.id, this.selectedWorkloadId);
        });
      } else {
        for (const comp of filteredComps) {
          const status = machineStatus(comp);
          const isVm = comp.runtimeType?.includes("vm");
          const compIcon = comp.boxIcon ? "bi-" + escapeHtml(comp.boxIcon) : isVm ? "bi-display" : "bi-box-seam";
          const isCompSelected = comp.id === this.selectedComponentId;

          const item = document.createElement("div");
          item.className = `machines-col-item ${isCompSelected ? "active" : ""}`;

          item.innerHTML = `
            <div style="display:flex; flex-direction:column; min-width:0; flex:1;">
              <div class="machines-col-item-title">
                <i class="bi ${compIcon}" style="color:${isCompSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "inherit"}; font-size:0.875rem;"></i>
                <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>${escapeHtml(comp.name)}</span>
              </div>
              <div class="machines-col-item-sub">
                ${escapeHtml(comp.box ? this.host.t("Box") : this.host.t(formatRuntimeType(comp.runtimeType, true)))} · ${escapeHtml(this.host.t(status.word))}${comp.box?.profile || comp.live?.ipv4 ? ` · ${escapeHtml(comp.box?.profile || comp.live.ipv4)}` : ""}
              </div>
            </div>
            <span class="env-dot ${status.dot}" style="flex-shrink:0; margin-inline-start:6px;"></span>
          `;

          item.addEventListener("click", () => {
            this.host.drillIntoComponent(comp, "overview");
          });

          compsList.appendChild(item);
        }
      }
    }
    this.container.appendChild(col2);

    // ==========================================
    // COLUMN 3: Details Area (flex: 1)
    // ==========================================
    const col3 = document.createElement("main");
    col3.className = "machines-col-details";
    col3.setAttribute("data-os-adaptive", "detail");
    col3.style.cssText = "flex:1 1 auto; inline-size:100%; block-size:100%; min-inline-size:0; min-block-size:0; display:flex; flex-direction:column; overflow:hidden; background:var(--machines-bg); position:relative;";

    const activeComp = this.component;
    if (activeComp) this.renderComponentDetails(col3, activeComp);
    else this.renderWorkloadDetails(col3, activeWl);

    this.container.appendChild(col3);
  }

  // Render Component Details in Column 3 with retained surface views & progress buttons
  renderComponentDetails(parentEl, comp) {
    if (comp.box) {
      this.boxDetails = new MachinesBoxDetails({ app: this.host, component: comp });
      return this.boxDetails.render(parentEl);
    }
    const isRunning = comp.live?.health === "running";
    const isVm = comp.runtimeType?.includes("vm");
    const status = machineStatus(comp);

    // Uniform Master Header
    const header = document.createElement("div");
    header.style.cssText = `
      height: 52px;
      min-height: 52px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 20px;
      background: var(--os-surface-1, #ffffff);
      border-bottom: 1px solid var(--machines-border);
      gap: 12px;
      flex-shrink: 0;
      box-sizing: border-box;
    `;

    header.innerHTML = `
      <div style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
        <span class="env-dot ${status.dot}" style="width:10px; height:10px; flex-shrink:0;"></span>
        <h2 style="margin:0; font-size:1.125rem; font-weight:750; color:var(--os-text-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:260px;" data-i18n-skip>
          ${escapeHtml(comp.name)}
        </h2>
        <span style="font-size:0.75rem; background:var(--os-surface-2, #f1f5f9); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted); font-weight:600; white-space:nowrap; flex-shrink:0;">
          ${escapeHtml(this.host.t(formatRuntimeType(comp.runtimeType)))}
        </span>
        ${comp.throwaway ? `
          <span title="${escapeHtml(this.host.t("Stop, a shutdown inside the VM or a restart of this computer deletes the VM and everything in it. This can't be undone."))}" style="font-size:0.75rem; background:var(--os-surface-2, #f1f5f9); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--os-danger); font-weight:600; white-space:nowrap; flex-shrink:0;">
            ${escapeHtml(this.host.t("Throwaway"))}
          </span>
        ` : ""}
        <span class="machines-status-word" style="font-size:0.75rem; background:var(--os-surface-2, #f1f5f9); padding:2px 8px; border-radius:var(--os-radius-pill); color:${status.color}; font-weight:600; white-space:nowrap; flex-shrink:0;">
          ${escapeHtml(this.host.t(status.word))}
        </span>
        ${comp.live?.ipv4 ? `
          <span style="font-size:0.75rem; font-family:var(--os-font-mono, monospace); color:var(--machines-muted); white-space:nowrap; flex-shrink:0;">
            ${escapeHtml(comp.live.ipv4)}
          </span>
        ` : ""}
      </div>

      <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
        <!-- Primary Launch Buttons -->
        ${isVm ? `
          <button type="button" class="machines-btn machines-btn-primary action-launch-display" title="${escapeHtml(this.host.t("Open 3D Display in New Tab"))}" style="padding:4px 12px; font-size:0.75rem;">
            <i class="bi bi-display"></i> <span>${escapeHtml(this.host.t("Display"))}</span>
          </button>
        ` : ""}
        <button type="button" class="machines-btn ${isVm ? "machines-btn-secondary" : "machines-btn-primary"} action-launch-terminal" title="${escapeHtml(this.host.t("Open Interactive Terminal in New Tab"))}" style="padding:4px 10px; font-size:0.75rem;">
          <i class="bi bi-terminal"></i> <span>${escapeHtml(this.host.t("Terminal"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-launch-logs" title="${escapeHtml(this.host.t("Open Live Logs in New Tab"))}" style="padding:4px 10px; font-size:0.75rem;">
          <i class="bi bi-file-text"></i> <span>${escapeHtml(this.host.t("Live Logs"))}</span>
        </button>

        <div style="width:1px; height:18px; background:var(--machines-border); margin:0 4px;"></div>

        <!-- Main Power Action -->
        ${isRunning ? `
          <button type="button" class="machines-btn machines-btn-ghost action-stop" title="${escapeHtml(this.host.t("Stop Instance"))}" style="padding:4px 10px; font-size:0.75rem; color:var(--os-danger);">
            <i class="bi bi-stop-fill"></i> <span>${escapeHtml(this.host.t("Stop"))}</span>
          </button>
        ` : (comp.live?.health === "paused" ? `
          <button type="button" class="machines-btn machines-btn-primary action-unpause" title="${escapeHtml(this.host.t("Resume Instance"))}" style="padding:4px 10px; font-size:0.75rem;">
            <i class="bi bi-play-fill"></i> <span>${escapeHtml(this.host.t("Resume"))}</span>
          </button>
        ` : diskMissing(comp) ? `
          <button type="button" class="machines-btn machines-btn-secondary action-reset-clean" title="${escapeHtml(this.host.t("Make it again"))}" style="padding:4px 10px; font-size:0.75rem;">
            <i class="bi bi-arrow-counterclockwise"></i> <span>${escapeHtml(this.host.t("Make it again"))}</span>
          </button>
        ` : `
          <button type="button" class="machines-btn machines-btn-primary action-start" ${["creating", "starting", "deleting"].includes(comp.live?.health) ? "disabled" : ""} title="${escapeHtml(this.host.t("Start Instance"))}" style="padding:4px 10px; font-size:0.75rem;">
            <i class="bi bi-play-fill"></i> <span>${escapeHtml(this.host.t("Start"))}</span>
          </button>
        `)}

        <!-- More Actions Dropdown -->
        <div class="machines-comp-menu-wrap" style="position:relative;">
          <button type="button" class="machines-btn machines-btn-ghost action-comp-more" title="${escapeHtml(this.host.t("More Actions"))}" style="padding:4px 8px; font-size:0.875rem;">
            <i class="bi bi-three-dots-vertical"></i>
          </button>
          <div class="machines-comp-dropdown" style="display:none; position:absolute; inset-inline-end:0; top:calc(100% + 4px); z-index:100; min-width:180px; background:var(--os-surface-1, #1e293b); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); box-shadow:0 8px 24px color-mix(in srgb, var(--os-shadow-color) 30%, transparent); padding:4px; font-size:0.8125rem;">
            ${isRunning ? `
              <div class="machines-dropdown-item action-restart" style="display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--os-radius-xs); cursor:pointer; color:var(--os-text-primary);">
                <i class="bi bi-arrow-clockwise"></i> <span>${escapeHtml(this.host.t("Restart"))}</span>
              </div>
              <div class="machines-dropdown-item action-pause" style="display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--os-radius-xs); cursor:pointer; color:var(--os-text-primary);">
                <i class="bi bi-pause-fill"></i> <span>${escapeHtml(this.host.t("Pause"))}</span>
              </div>
            ` : ""}
            ${canForceStop(comp) ? `
              <div class="machines-dropdown-item action-force-stop" style="display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--os-radius-xs); cursor:pointer; color:var(--os-danger);">
                <i class="bi bi-power"></i> <span>${escapeHtml(this.host.t("Force stop"))}</span>
              </div>
            ` : ""}
            ${comp.live?.health !== "creating" && !diskMissing(comp) ? `
              <div class="machines-dropdown-item action-reset-clean" style="display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--os-radius-xs); cursor:pointer; color:var(--machines-primary, var(--os-accent, #6366f1));">
                <i class="bi bi-arrow-counterclockwise"></i> <span>${escapeHtml(this.host.t("Reset to Clean Base"))}</span>
              </div>
            ` : ""}
            <div style="height:1px; background:var(--machines-border); margin:4px 0;"></div>
            <div class="machines-dropdown-item action-delete" style="display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--os-radius-xs); cursor:pointer; color:var(--os-danger);">
              <i class="bi bi-trash"></i> <span>${escapeHtml(this.host.t("Delete Component"))}</span>
            </div>
          </div>
        </div>
      </div>
    `;

    const moreBtn = header.querySelector(".action-comp-more");
    const dropdown = header.querySelector(".machines-comp-dropdown");
    moreBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      const isOpen = dropdown.style.display !== "none";
      dropdown.style.display = isOpen ? "none" : "block";
    });

    // Progress-protected power buttons
    const startBtn = header.querySelector(".action-start");
    startBtn?.addEventListener("click", async () => {
      startBtn.disabled = true;
      startBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Starting..."))}`;
      try {
        await this.host.startComponent(comp.id);
      } finally {
        this.render();
      }
    });

    const stopBtn = header.querySelector(".action-stop");
    stopBtn?.addEventListener("click", async () => {
      stopBtn.disabled = true;
      stopBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Stopping..."))}`;
      try {
        await this.host.stopComponent(comp.id);
      } finally {
        this.render();
      }
    });

    header.querySelector(".action-force-stop")?.addEventListener("click", async () => {
      // Force-stopping a throwaway erases it too: Stop has the question for that.
      const forced = !comp.throwaway;
      if (forced && !await this.host.confirmDestructive(this.host.t("Force stop {name}? This is like pulling the plug: work that isn't saved in it is lost. Use it when Stop doesn't work.", { name: comp.name }), { title: "Force stop", confirmLabel: "Force stop" })) return;
      try {
        await (forced ? this.host.forceStopComponent(comp.id) : this.host.stopComponent(comp.id));
      } finally {
        this.render();
      }
    });

    const restartBtn = header.querySelector(".action-restart");
    restartBtn?.addEventListener("click", async () => {
      restartBtn.disabled = true;
      restartBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Restarting..."))}`;
      try {
        await this.host.restartComponent(comp.id);
      } finally {
        this.render();
      }
    });

    const pauseBtn = header.querySelector(".action-pause");
    pauseBtn?.addEventListener("click", async () => {
      pauseBtn.disabled = true;
      pauseBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Pausing..."))}`;
      try {
        await this.host.pauseComponent?.(comp.id);
      } finally {
        this.render();
      }
    });

    const unpauseBtn = header.querySelector(".action-unpause");
    unpauseBtn?.addEventListener("click", async () => {
      unpauseBtn.disabled = true;
      unpauseBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Resuming..."))}`;
      try {
        await this.host.unpauseComponent?.(comp.id);
      } finally {
        this.render();
      }
    });

    const resetBtn = header.querySelector(".action-reset-clean");
    resetBtn?.addEventListener("click", async () => {
      const confirmed = diskMissing(comp)
        ? await this.host.confirmDestructive(this.host.t("The disk of {name} can't be found. Making it again gives you a new, empty machine from its image. What was in the old one does not come back. If you have a backup, restore that instead.", { name: comp.name }), { title: this.host.t("Make {name} again?", { name: comp.name }), confirmLabel: "Make it again" })
        : await this.host.confirmDestructive(await withOwnData(this.host, comp.runtimeType === "podman-container"
          ? this.host.t("Reset {name}? It is made again from its image. Everything in it is deleted, also the data it keeps in its own volumes, such as a database. This can't be undone. Shared folders are not touched.", { name: comp.name })
          : this.host.t("Reset {name}? It is made again from its image. Everything in it is deleted, also its snapshots. This can't be undone. Shared folders are not touched.", { name: comp.name }), [comp], { onlyAmount: true }), { title: "Reset Component", confirmLabel: "Reset" });
      if (confirmed) {
        resetBtn.disabled = true;
        resetBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Resetting..."))}`;
        try {
          await this.host.resetComponentToClean?.(comp.id);
        } finally {
          this.render();
        }
      }
    });

    header.querySelector(".action-delete")?.addEventListener("click", async () => {
      const confirmed = await this.host.confirmDestructive(await withOwnData(this.host, deleteQuestion(this.host, comp), [comp]), { title: "Delete Component" });
      if (confirmed) {
        await this.host.deleteComponent?.(comp.id);
      }
    });

    header.querySelector(".action-launch-display")?.addEventListener("click", () => {
      this.host.openComponentInNewTab(comp, "display");
    });
    header.querySelector(".action-launch-terminal")?.addEventListener("click", () => {
      this.host.openComponentInNewTab(comp, "terminal");
    });
    header.querySelector(".action-launch-logs")?.addEventListener("click", () => {
      this.host.openComponentInNewTab(comp, "logs");
    });

    parentEl.appendChild(header);
    const notice = document.createElement("div");
    notice.innerHTML = noticeHtml(machineProblem(comp, (text) => this.host.t(text)));
    parentEl.appendChild(notice);
    const open = openPortsText(comp, (text, vars) => this.host.t(text, vars));
    if (open) {
      const ports = document.createElement("div");
      ports.className = "machines-open-ports";
      ports.innerHTML = noticeHtml(open, this.host.t("Only this computer"));
      const button = ports.querySelector(".action-reload");
      button.disabled = !["running", "stopped"].includes(comp.live?.health);
      button.addEventListener("click", async () => {
        button.disabled = true;
        try { await this.host.closeComponentPorts(comp); } finally { this.render(); }
      });
      parentEl.appendChild(ports);
    }

    // Surface Viewport Host (Dedicated to Metrics & Specs in 3-column environment view)
    const viewportHost = document.createElement("div");
    viewportHost.className = "machines-detail-viewport";
    viewportHost.style.cssText = "flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; position:relative;";
    parentEl.appendChild(viewportHost);

    let viewInstance = this.surfaceViews.get("metrics");
    if (!viewInstance || this.cachedComponentId !== comp.id) {
      // The replaced view must stop sampling and release its listeners (it would otherwise poll forever).
      viewInstance?.destroy();
      viewInstance = new MachinesMetricsView(this.host, { showCapabilityBar: false });
      this.surfaceViews.set("metrics", viewInstance);
      viewInstance.mount(viewportHost);
      viewInstance.setComponent(comp);
      this.cachedComponentId = comp.id;
    } else {
      viewportHost.appendChild(viewInstance.container);
      viewInstance.setComponent(comp);
    }
  }

  // Render Workload Overview in Column 3 with uniform header and collapsible sections
  renderWorkloadDetails(parentEl, wl) {
    if (!wl) {
      if (!this.environment) {
        parentEl.innerHTML = `
          <div style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; color:var(--machines-muted); text-align:center; padding:32px;">
            <i class="bi bi-stack" style="font-size:2.5rem; margin-bottom:12px; color:var(--machines-muted);"></i>
            <h3 style="margin:0 0 6px 0; font-size:1.125rem; font-weight:700; color:var(--os-text-primary);">${escapeHtml(this.host.t("No Workload Selected"))}</h3>
            <p style="margin:0; font-size:0.8125rem; color:var(--machines-muted);">${escapeHtml(this.host.t("Select a workload or component to inspect."))}</p>
          </div>
        `;
        return;
      }

      const envComps = this.components.filter(c => c.environmentId === this.environment.id);
      const isRunning = envComps.some(c => c.live?.health === "running");

      parentEl.innerHTML = `
        <div style="min-height:52px; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; padding:8px 20px; background:var(--os-surface-1, #ffffff); border-bottom:1px solid var(--machines-border); flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <span class="env-dot ${isRunning ? "running" : ""}" style="width:10px; height:10px;"></span>
            <h2 style="margin:0; font-size:1.125rem; font-weight:750; color:var(--os-text-primary);" data-i18n-skip>
              ${escapeHtml(this.environment.name)}
            </h2>
            ${this.environment.isDefault ? `<span class="machines-env-badge" style="font-size:0.6875rem;">${escapeHtml(this.host.t("Default"))}</span>` : ""}
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button type="button" class="machines-btn machines-btn-primary action-env-new-wl" style="padding:4px 12px; font-size:0.75rem;">
              <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.host.t("New Workload"))}</span>
            </button>
            <button type="button" class="machines-mini-btn action-env-policies-top" title="${escapeHtml(this.host.t("Governance & Policies"))}">
              <i class="bi bi-shield-lock"></i>
            </button>
          </div>
        </div>

        <div style="flex:1; overflow-y:auto; padding:clamp(12px, 4%, 32px); display:flex; flex-direction:column; gap:24px;">
          <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-md); padding:24px; display:flex; flex-direction:column; gap:16px;">
            <div style="display:flex; flex-wrap:wrap; gap:12px; align-items:flex-start; justify-content:space-between;">
              <div style="display:flex; gap:14px; align-items:center; min-width:0;">
                <div style="width:48px; height:48px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--machines-primary, var(--os-accent, #6366f1)); font-size:1.5rem;">
                  <i class="bi bi-folder2-open"></i>
                </div>
                <div>
                  <h3 style="margin:0; font-size:1.25rem; font-weight:750; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(this.environment.name)}</h3>
                  <p style="margin:4px 0 0 0; font-size:0.875rem; color:var(--machines-muted);" ${this.environment.description ? "data-i18n-skip" : ""}>${escapeHtml(this.environment.description || this.host.t("Isolated compute environment"))}</p>
                </div>
              </div>
              <span class="machines-env-badge" style="font-size:0.75rem; padding:4px 10px;">
                ${this.workloads.length} ${escapeHtml(this.host.t("Workloads"))} · ${envComps.length} ${escapeHtml(this.host.t("Components"))}
              </span>
            </div>

            <div style="height:1px; background:var(--machines-border);"></div>

            <div>
              <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary); margin-bottom:12px;">
                ${escapeHtml(this.host.t("Quick Actions"))}
              </div>
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap:12px;">
                <button type="button" class="action-env-quick-wl" style="display:flex; align-items:center; gap:10px; padding:12px 14px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); cursor:pointer; text-align: start;">
                  <i class="bi bi-stack" style="font-size:1.25rem; color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
                  <div>
                    <div style="font-size:0.8125rem; font-weight:650; color:var(--os-text-primary);">${escapeHtml(this.host.t("New Workload"))}</div>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.host.t("Group services and components"))}</div>
                  </div>
                </button>
                <button type="button" class="action-env-quick-vm" style="display:flex; align-items:center; gap:10px; padding:12px 14px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); cursor:pointer; text-align: start;">
                  <i class="bi bi-display" style="font-size:1.25rem; color:var(--os-info);"></i>
                  <div>
                    <div style="font-size:0.8125rem; font-weight:650; color:var(--os-text-primary);">${escapeHtml(this.host.t("Virtual Machine"))}</div>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.host.t("Full OS virtualization"))}</div>
                  </div>
                </button>
                <button type="button" class="action-env-quick-cnt" style="display:flex; align-items:center; gap:10px; padding:12px 14px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); cursor:pointer; text-align: start;">
                  <i class="bi bi-box-seam" style="font-size:1.25rem; color:var(--os-success);"></i>
                  <div>
                    <div style="font-size:0.8125rem; font-weight:650; color:var(--os-text-primary);">${escapeHtml(this.host.t("App Container"))}</div>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.host.t("Lightweight microservice container"))}</div>
                  </div>
                </button>
                <button type="button" class="action-env-quick-sys" style="display:flex; align-items:center; gap:10px; padding:12px 14px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); cursor:pointer; text-align: start;">
                  <i class="bi bi-hdd-stack" style="font-size:1.25rem; color:var(--os-warning);"></i>
                  <div>
                    <div style="font-size:0.8125rem; font-weight:650; color:var(--os-text-primary);">${escapeHtml(this.host.t("System Container"))}</div>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.host.t("Full Linux system container with init"))}</div>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      `;

      parentEl.querySelector(".action-env-new-wl")?.addEventListener("click", () => {
        this.host.showCreateWorkloadDialog?.(this.environment.id);
      });
      parentEl.querySelector(".action-env-quick-wl")?.addEventListener("click", () => {
        this.host.showCreateWorkloadDialog?.(this.environment.id);
      });
      parentEl.querySelector(".action-env-quick-vm")?.addEventListener("click", () => {
        this.host.showCreateVmDialog?.(this.environment.id);
      });
      parentEl.querySelector(".action-env-quick-cnt")?.addEventListener("click", () => {
        this.host.showCreateContainerDialog?.(this.environment.id);
      });
      parentEl.querySelector(".action-env-quick-sys")?.addEventListener("click", () => {
        this.host.showCreateSystemContainerDialog?.(this.environment.id);
      });
      parentEl.querySelector(".action-env-policies-top")?.addEventListener("click", () => {
        const dlgHost = document.createElement("div");
        document.body.appendChild(dlgHost);
        const dlg = new MachinesEnvironmentPolicyDialog({
          app: this.host,
          environment: this.environment,
          container: dlgHost
        });
        dlg.render();
      });
      return;
    }

    const wlComps = this.components.filter(c => c.workloadId === wl.id);
    const runningComps = wlComps.filter(c => c.live?.health === "running");

    // Uniform Master Header (Identical height & alignment to Component View)
    const header = document.createElement("div");
    header.style.cssText = `
      height: 52px;
      min-height: 52px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 20px;
      background: var(--os-surface-1, #ffffff);
      border-bottom: 1px solid var(--machines-border);
      gap: 12px;
      flex-shrink: 0;
      box-sizing: border-box;
    `;

    header.innerHTML = `
      <div style="display:flex; align-items:center; gap:10px; min-width:0;">
        <span class="env-dot ${runningComps.length > 0 ? "running" : ""}" style="width:10px; height:10px;"></span>
        <h2 style="margin:0; font-size:1.125rem; font-weight:750; color:var(--os-text-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>
          ${escapeHtml(wl.name)}
        </h2>
        <span style="font-size:0.75rem; background:var(--os-surface-2, #f1f5f9); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted); font-weight:550;">
          ${wlComps.length} ${escapeHtml(this.host.t("instances"))}
        </span>
      </div>

      <div style="display:flex; align-items:center; gap:8px;">
        <button type="button" class="machines-btn machines-btn-primary action-bulk-start" style="padding:4px 12px; font-size:0.75rem;">
          <i class="bi bi-play-fill"></i> <span>${escapeHtml(this.host.t("Start All"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-secondary action-bulk-stop" style="padding:4px 12px; font-size:0.75rem;">
          <i class="bi bi-stop-fill"></i> <span>${escapeHtml(this.host.t("Stop All"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-save-bp" title="${escapeHtml(this.host.t("Save as Blueprint"))}" aria-label="${escapeHtml(this.host.t("Save as Blueprint"))}" style="padding:4px 8px; font-size:0.875rem;">
          <i class="bi bi-boxes" aria-hidden="true"></i>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-del-wl text-danger" title="${escapeHtml(this.host.t("Delete Workload"))}" style="padding:4px 8px; font-size:0.875rem;">
          <i class="bi bi-trash"></i>
        </button>
      </div>
    `;

    if (wlComps.some(c => c.box)) {
      header.querySelectorAll(".action-bulk-start, .action-bulk-stop, .action-save-bp, .action-del-wl").forEach(button => { button.disabled = true; });
    }
    const bulkStartBtn = header.querySelector(".action-bulk-start");
    bulkStartBtn?.addEventListener("click", async () => {
      bulkStartBtn.disabled = true;
      bulkStartBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Starting All..."))}`;
      try {
        await this.host.startWorkload(wl.id);   // dependency waves are ordered by the owning service
      } finally {
        this.render();
      }
    });

    const bulkStopBtn = header.querySelector(".action-bulk-stop");
    bulkStopBtn?.addEventListener("click", async () => {
      bulkStopBtn.disabled = true;
      bulkStopBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Stopping All..."))}`;
      try {
        await this.host.stopWorkload(wl.id);
      } finally {
        this.render();
      }
    });

    const saveBtn = header.querySelector(".action-save-bp");
    saveBtn?.addEventListener("click", async () => {
      saveBtn.disabled = true;   // it shows the blueprints when it worked
      if (!await this.host.exportWorkloadBlueprint(wl)) saveBtn.disabled = false;
    });

    header.querySelector(".action-del-wl")?.addEventListener("click", async () => {
      const confirmed = await this.host.confirmDestructive(await withOwnData(this.host, deleteWorkloadQuestion(this.host, wl, this.components), (this.components || []).filter(item => item.workloadId === wl.id)), { title: "Delete Workload", isDestructive: true });
      if (confirmed) {
        await this.host.deleteWorkload?.(wl.id);
      }
    });

    parentEl.appendChild(header);

    const body = document.createElement("div");
    body.style.cssText = "flex:1; overflow-y:auto; padding:24px 32px; box-sizing:border-box;";

    // Filter real resources for this workload & environment
    const allResources = this.host.resources || [];
    const wlResources = allResources.filter(r => r.environmentId === this.environment.id && (r.workloadId === wl.id || !r.workloadId));

    body.innerHTML = `
      <!-- Stats summary cards -->
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:14px; margin-bottom:28px;">
        <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm);">
          <div style="font-size:0.75rem; color:var(--machines-muted); font-weight:600;">${escapeHtml(this.host.t("Total Instances"))}</div>
          <div style="font-size:1.375rem; font-weight:750; color:var(--os-text-primary); margin-top:4px;">${wlComps.length}</div>
        </div>
        <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm);">
          <div style="font-size:0.75rem; color:var(--machines-muted); font-weight:600;">${escapeHtml(this.host.t("Active Running"))}</div>
          <div style="font-size:1.375rem; font-weight:750; color:var(--os-success); margin-top:4px;">${runningComps.length}</div>
        </div>
        <div class="machines-card" style="padding:16px; background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm);">
          <div style="font-size:0.75rem; color:var(--machines-muted); font-weight:600;">${escapeHtml(this.host.t("Environment"))}</div>
          <div style="font-size:1.125rem; font-weight:750; color:var(--machines-primary, var(--os-accent, #6366f1)); margin-top:4px;" data-i18n-skip>${escapeHtml(this.environment.name)}</div>
        </div>
      </div>

      <!-- Collapsible Components Section -->
      <div style="margin-bottom:28px;">
        <div class="section-toggle-comps" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; cursor:pointer; user-select:none;">
          <div style="display:flex; align-items:center; gap:8px;">
            <i class="bi ${this.isCompsSectionOpen ? "bi-chevron-down" : "bi-chevron-right"}" style="font-size:0.875rem; color:var(--machines-muted);"></i>
            <h3 style="font-size:1rem; font-weight:750; margin:0; color:var(--os-text-primary);">${escapeHtml(this.host.t("Workload Components"))}</h3>
            <span style="font-size:0.6875rem; background:var(--os-surface-2, #f1f5f9); color:var(--machines-muted); padding:2px 8px; border-radius:var(--os-radius-pill); font-weight:600;">${wlComps.length}</span>
          </div>
          <button type="button" class="machines-btn machines-btn-ghost action-add-comp-inline" style="padding:3px 10px; font-size:0.75rem;">
            <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.host.t("Add Component"))}</span> <i class="bi bi-chevron-down ms-1" style="font-size:0.65rem;"></i>
          </button>
        </div>

        ${this.isCompsSectionOpen ? `
          <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); overflow:hidden;">
            <table style="width:100%; border-collapse:collapse; font-size:0.8125rem;">
              <thead>
                <tr style="border-bottom:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); text-align: start;">
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Name">Name</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Type">Type</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="IP Address">IP Address</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Status">Status</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600; text-align: end;" data-i18n="Actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${wlComps.length === 0 ? `
                  <tr>
                    <td colspan="5" style="padding:24px; text-align:center; color:var(--machines-muted);">
                      ${escapeHtml(this.host.t("No components in this workload yet."))}
                    </td>
                  </tr>
                ` : wlComps.map(c => `
                  <tr style="border-bottom:1px solid var(--machines-border);" data-comp-id="${escapeHtml(c.id)}">
                    <td style="padding:10px 14px; font-weight:600; color:var(--os-text-primary); cursor:pointer;" class="cell-inspect" data-i18n-skip>${escapeHtml(c.name)}</td>
                    <td style="padding:10px 14px; color:var(--machines-muted); cursor:pointer;" class="cell-inspect">${escapeHtml(c.box ? this.host.t("Box") : this.host.t(formatRuntimeType(c.runtimeType)))}</td>
                    <td style="padding:10px 14px; font-family:var(--os-font-mono, monospace); color:var(--os-text-primary); cursor:pointer;" class="cell-inspect">${escapeHtml(c.live?.ipv4 || this.host.t("Not available"))}</td>
                    <td style="padding:10px 14px; cursor:pointer;" class="cell-inspect">
                      <span class="env-dot ${machineStatus(c).dot}" style="margin-inline-end:6px;"></span>
                      <span style="color:${machineStatus(c).color}; font-weight:600;">
                        ${escapeHtml(this.host.t(machineStatus(c).word))}
                      </span>
                    </td>
                    <td style="padding:10px 14px; text-align: end;">
                      <button type="button" class="machines-mini-btn action-del-comp-row text-danger" title="Delete Component" data-i18n-title="Delete Component" data-id="${escapeHtml(c.id)}" style="width:26px; height:26px; margin-inline-end:4px;">
                        <i class="bi bi-trash" style="font-size:0.75rem;"></i>
                      </button>
                      <button type="button" class="machines-btn machines-btn-ghost action-select-comp" style="padding:2px 8px; font-size:0.75rem;">
                        ${escapeHtml(this.host.t("Inspect"))} <i class="bi bi-chevron-right"></i>
                      </button>
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : ""}
      </div>

      <!-- Entries of an earlier version, which no machine ever got: shown only where there are some, to be deleted. -->
      ${wlResources.length === 0 ? "" : `<div>
        <div class="section-toggle-res" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; cursor:pointer; user-select:none;">
          <div style="display:flex; align-items:center; gap:8px;">
            <i class="bi ${this.isResSectionOpen ? "bi-chevron-down" : "bi-chevron-right"}" style="font-size:0.875rem; color:var(--machines-muted);"></i>
            <h3 style="font-size:1rem; font-weight:750; margin:0; color:var(--os-text-primary);">${escapeHtml(this.host.t("Shared Resources"))}</h3>
            <span style="font-size:0.6875rem; background:var(--os-surface-2, #f1f5f9); color:var(--machines-muted); padding:2px 8px; border-radius:var(--os-radius-pill); font-weight:600;">${wlResources.length}</span>
          </div>
        </div>

        ${this.isResSectionOpen ? `
          <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); overflow:hidden;">
            <table style="width:100%; border-collapse:collapse; font-size:0.8125rem;">
              <thead>
                <tr style="border-bottom:1px solid var(--machines-border); background:var(--os-surface-2, #f8fafc); text-align: start;">
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Resource Name">Resource Name</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Kind">Kind</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600;" data-i18n="Config / Path">Config / Path</th>
                  <th style="padding:10px 14px; color:var(--machines-muted); font-weight:600; text-align: end;" data-i18n="Actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${wlResources.map(r => `
                  <tr style="border-bottom:1px solid var(--machines-border);">
                    <td style="padding:10px 14px; font-weight:600; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(r.name)}</td>
                    <td style="padding:10px 14px; color:var(--machines-muted);">${escapeHtml(this.host.t({ volume: "Shared Volume", mount: "Host Mount", network: "Bridge Network" }[r.type] || r.type))}</td>
                    <td style="padding:10px 14px; font-family:var(--os-font-mono, monospace);">${escapeHtml(r.config?.containerPath || r.config?.hostPath || r.config?.subnet || "—")}</td>
                    <td style="padding:10px 14px; text-align: end;">
                      <button type="button" class="machines-mini-btn action-del-res text-danger" title="Delete Resource" data-i18n-title="Delete Resource" data-id="${escapeHtml(r.id)}" style="width:26px; height:26px;">
                        <i class="bi bi-trash" style="font-size:0.75rem;"></i>
                      </button>
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : ""}
        <p style="font-size:0.75rem; color:var(--machines-muted); margin:8px 0 0;">${escapeHtml(this.host.t("No machine uses these. To give a machine a folder, open it and choose Devices."))}</p>
      </div>`}
    `;

    // Collapsible section event toggles
    body.querySelector(".section-toggle-comps")?.addEventListener("click", () => {
      this.isCompsSectionOpen = !this.isCompsSectionOpen;
      this.render();
    });
    body.querySelector(".section-toggle-res")?.addEventListener("click", () => {
      this.isResSectionOpen = !this.isResSectionOpen;
      this.render();
    });

    body.querySelector(".action-add-comp-inline")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openAddComponentMenu(e.currentTarget, this.environment.id, wl.id);
    });

    body.querySelectorAll(".cell-inspect, .action-select-comp").forEach(el => {
      el.addEventListener("click", (e) => {
        const tr = e.target.closest("tr[data-comp-id]");
        if (tr?.dataset?.compId) {
          this.host.drillIntoComponent(tr.dataset.compId, "overview");
        }
      });
    });

    body.querySelectorAll(".action-del-comp-row").forEach(btn => {
      if (wlComps.some(c => c.id === btn.dataset.id && c.box)) { btn.remove(); return; }
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const cid = btn.dataset.id;
        const targetC = wlComps.find(c => c.id === cid);
        const confirmed = await this.host.confirmDestructive(await withOwnData(this.host, deleteQuestion(this.host, targetC || { name: cid }), [targetC]), { title: "Delete Component" });
        if (confirmed) {
          await this.host.deleteComponent?.(cid);
        }
      });
    });

    body.querySelectorAll(".action-del-res").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const rid = btn.dataset.id;
        const confirmed = await this.host.confirmDestructive(this.host.t("Delete this shared resource?"), { title: "Delete Resource", isDestructive: true });
        if (confirmed) {
          await this.host.deleteResource?.(rid);
        }
      });
    });

    parentEl.appendChild(body);
  }

  // Floating Popover Menu to select Component Type (VM, App Container, System Container)
  openAddComponentMenu(anchorEl, envId = this.environment?.id, workloadId = this.selectedWorkloadId) {
    if (this.activeMenuEl) {
      this.activeMenuEl.remove();
      this.activeMenuEl = null;
    }

    const rect = anchorEl.getBoundingClientRect();
    const menu = document.createElement("div");
    menu.className = "machines-scope-menu";
    menu.style.cssText = `
      position: fixed;
      top: ${rect.bottom + 6}px;
      left: ${Math.min(rect.left, window.innerWidth - 250)}px;
      min-width: 240px;
      background: var(--machines-card-bg, var(--os-surface-1, #181c25));
      border: 1px solid var(--machines-border);
      border-radius: var(--os-radius-md, 8px);
      box-shadow: 0 12px 36px color-mix(in srgb, var(--os-shadow-color) 35%, transparent);
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 3px;
      z-index: 100000;
    `;

    const options = [
      {
        id: "box",
        label: this.host.t("Box"),
        desc: this.host.t("Run apps and tools in a private workspace"),
        icon: "bi-box-seam",
        action: () => this.host.showCreateBoxDialog(workloadId)
      },
      {
        id: "vm",
        label: this.host.t("Virtual Machine (KVM)"),
        desc: this.host.t("Full OS virtualization with 3D SPICE"),
        icon: "bi-display",
        action: () => this.host.showCreateVmDialog(envId, workloadId)
      },
      {
        id: "container",
        label: this.host.t("App Container"),
        desc: this.host.t("Lightweight microservice container"),
        icon: "bi-box",
        action: () => this.host.showCreateContainerDialog(envId, workloadId)
      },
      {
        id: "sys-container",
        label: this.host.t("System Container"),
        desc: this.host.t("Full Linux system container with init"),
        icon: "bi-box-seam",
        action: () => this.host.showCreateSystemContainerDialog(envId, workloadId)
      }
    ];

    for (const opt of options) {
      const item = document.createElement("div");
      item.className = "machines-scope-menu-item";
      item.style.cssText = `
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 10px;
        border-radius: var(--os-radius-sm, 6px);
        font-size: 0.8125rem;
        cursor: pointer;
        color: var(--os-text-primary);
        background: transparent;
        transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      `;
      item.innerHTML = `
        <div style="width:28px; height:28px; border-radius:var(--os-radius-sm); background:var(--machines-accent-surface, rgba(99,102,241,0.12)); color:var(--machines-primary, var(--os-accent, #6366f1)); display:flex; align-items:center; justify-content:center; font-size:1rem; flex-shrink:0;">
          <i class="bi ${escapeHtml(opt.icon)}"></i>
        </div>
        <div style="display:flex; flex-direction:column; overflow:hidden;">
          <div style="font-weight:650; line-height:1.2;">${escapeHtml(opt.label)}</div>
          <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:2px;">${escapeHtml(opt.desc)}</div>
        </div>
      `;

      item.addEventListener("mouseenter", () => {
        item.style.background = "var(--os-hover-bg, rgba(255, 255, 255, 0.08))";
      });
      item.addEventListener("mouseleave", () => {
        item.style.background = "transparent";
      });

      item.addEventListener("click", (e) => {
        e.stopPropagation();
        menu.remove();
        this.activeMenuEl = null;
        opt.action();
      });

      menu.appendChild(item);
    }

    document.body.appendChild(menu);
    this.activeMenuEl = menu;

    const onOutsideClick = (e) => {
      if (!menu.contains(e.target) && !anchorEl.contains(e.target)) {
        menu.remove();
        this.activeMenuEl = null;
        document.removeEventListener("pointerdown", onOutsideClick);
      }
    };
    setTimeout(() => document.addEventListener("pointerdown", onOutsideClick), 10);
  }

  // Generic Floating Popover Filter Menu
  openFilterMenu(anchorEl, options, currentValue, onSelect) {
    if (this.activeMenuEl) {
      this.activeMenuEl.remove();
      this.activeMenuEl = null;
    }

    const rect = anchorEl.getBoundingClientRect();
    const menu = document.createElement("div");
    menu.className = "machines-scope-menu";
    menu.style.cssText = `
      position: fixed;
      top: ${rect.bottom + 6}px;
      left: ${rect.left}px;
      min-width: 160px;
      background: var(--os-surface-1, #ffffff);
      border: 1px solid var(--machines-border);
      border-radius: var(--os-radius-md, 8px);
      box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      z-index: 100000;
    `;

    for (const opt of options) {
      const isSelected = opt.id === currentValue;
      const item = document.createElement("div");
      item.className = `machines-scope-menu-item ${isSelected ? "active" : ""}`;
      item.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 10px;
        border-radius: var(--os-radius-sm, 6px);
        font-size: 0.8125rem;
        cursor: pointer;
        color: ${isSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--os-text-primary)"};
        background: ${isSelected ? "var(--os-surface-2, #f1f5f9)" : "transparent"};
        font-weight: ${isSelected ? "650" : "500"};
      `;
      item.innerHTML = `
        <span>${escapeHtml(opt.label)}</span>
        ${isSelected ? `<i class="bi bi-check" style="font-size:1rem;"></i>` : ""}
      `;

      item.addEventListener("click", (e) => {
        e.stopPropagation();
        onSelect(opt.id);
        menu.remove();
        this.activeMenuEl = null;
      });

      menu.appendChild(item);
    }

    document.body.appendChild(menu);
    this.activeMenuEl = menu;
  }

  destroy() {
    document.removeEventListener("click", this._docClickHandler);
    for (const view of this.surfaceViews.values()) {
      view.destroy?.();
    }
    this.surfaceViews.clear();
    this.container?.remove();
  }
}
