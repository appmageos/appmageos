import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesCreateResourceDialog — Add Shared Volume, Directory Mount, or Network
 */
export class MachinesCreateResourceDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.environments = config.environments || [];
    this.workloads = config.workloads || [];
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.targetWorkloadId = config.defaultWorkloadId || this.workloads[0]?.id || "";
    this.selectedType = "volume"; // "volume" | "mount" | "network"
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const filteredWorkloads = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(740px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display:flex; flex-direction:column;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-hdd-network" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New Shared Resource"))}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div class="machines-modal-body" style="padding:18px 24px; flex:1; overflow-y:auto;">
          <!-- Resource Type Selector -->
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Resource Kind"))}</label>
            <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px;">
              <div class="machines-card type-card ${this.selectedType === "volume" ? "active" : ""}" data-type="volume" style="padding:12px; cursor:pointer; text-align:center; border:1px solid ${this.selectedType === "volume" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:var(--os-surface-1);">
                <i class="bi bi-database" style="font-size:1.25rem; color:var(--os-info);"></i>
                <div style="font-size:0.75rem; font-weight:600; margin-top:4px;" data-i18n="Shared Volume">Shared Volume</div>
              </div>
              <div class="machines-card type-card ${this.selectedType === "mount" ? "active" : ""}" data-type="mount" style="padding:12px; cursor:pointer; text-align:center; border:1px solid ${this.selectedType === "mount" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:var(--os-surface-1);">
                <i class="bi bi-folder" style="font-size:1.25rem; color:var(--os-warning);"></i>
                <div style="font-size:0.75rem; font-weight:600; margin-top:4px;" data-i18n="Host Mount">Host Mount</div>
              </div>
              <div class="machines-card type-card ${this.selectedType === "network" ? "active" : ""}" data-type="network" style="padding:12px; cursor:pointer; text-align:center; border:1px solid ${this.selectedType === "network" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:var(--os-surface-1);">
                <i class="bi bi-diagram-3" style="font-size:1.25rem; color:var(--os-success);"></i>
                <div style="font-size:0.75rem; font-weight:600; margin-top:4px;" data-i18n="Bridge Network">Bridge Network</div>
              </div>
            </div>
          </div>

          <!-- Name -->
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Resource Name"))}</label>
            <input type="text" class="machines-form-input" id="res-name" placeholder="e.g. app-data-vol, workspace-mount" data-i18n-placeholder="e.g. app-data-vol, workspace-mount" value="resource-${Math.random().toString(36).slice(2, 7)}" />
          </div>

          <!-- Environment & Workload Scope -->
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Environment"))}</label>
              <select class="machines-form-select" id="res-env">
                ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""}>${escapeHtml(e.name)}</option>`).join("")}
              </select>
            </div>
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Workload Stack"))}</label>
              <select class="machines-form-select" id="res-workload">
                <option value="" data-i18n="(All Workloads in Env)">(All Workloads in Env)</option>
                ${filteredWorkloads.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === this.targetWorkloadId ? "selected" : ""}>${escapeHtml(w.name)}</option>`).join("")}
              </select>
            </div>
          </div>

          <!-- Dynamic Type Config -->
          <div id="res-type-fields">
            ${this.renderTypeFields()}
          </div>
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.t("Create Resource"))}</span>
          </button>
        </div>
      </div>
    `;

    this.attachEventListeners();
  }

  renderTypeFields() {
    if (this.selectedType === "mount") {
      return `
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Host Directory Path"))}</label>
            <input type="text" class="machines-form-input" id="mount-host" placeholder="/home/user/my-project" value="" />
          </div>
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Container / VM Path"))}</label>
            <input type="text" class="machines-form-input" id="mount-container" placeholder="/workspace" value="" />
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px; margin-top:8px;">
          <input type="checkbox" id="mount-ro" style="accent-color:var(--os-accent, #6366f1);" />
          <label for="mount-ro" style="font-size:0.8125rem; color:var(--os-text-primary); cursor:pointer;">${escapeHtml(this.t("Mount as Read-Only"))}</label>
        </div>
      `;
    }

    if (this.selectedType === "network") {
      return `
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Subnet CIDR"))}</label>
            <input type="text" class="machines-form-input" id="net-subnet" placeholder="10.0.5.0/24" value="10.0.5.0/24" />
          </div>
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Bridge Device Name"))}</label>
            <input type="text" class="machines-form-input" id="net-bridge" placeholder="ambr0" data-i18n-placeholder="ambr0" value="ambr0" />
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px; margin-top:8px;">
          <input type="checkbox" id="net-nat" checked style="accent-color:var(--os-accent, #6366f1);" />
          <label for="net-nat" style="font-size:0.8125rem; color:var(--os-text-primary); cursor:pointer;">${escapeHtml(this.t("Enable Outbound NAT / Internet Gateway"))}</label>
        </div>
      `;
    }

    // Default: volume
    return `
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
        <div class="machines-form-group">
          <label class="machines-form-label">${escapeHtml(this.t("Initial Size (GB)"))}</label>
          <input type="number" class="machines-form-input" id="vol-size" min="1" max="500" value="10" />
        </div>
        <div class="machines-form-group">
          <label class="machines-form-label">${escapeHtml(this.t("Filesystem Type"))}</label>
          <select class="machines-form-select" id="vol-fs">
            <option value="ext4" selected data-i18n="ext4">ext4</option>
            <option value="btrfs" data-i18n="btrfs">btrfs</option>
            <option value="xfs" data-i18n="xfs">xfs</option>
          </select>
        </div>
      </div>
    `;
  }

  attachEventListeners() {
    this.container.querySelectorAll("[data-action='close']").forEach(btn => {
      btn.addEventListener("click", () => this.close());
    });

    this.container.querySelectorAll(".type-card").forEach(card => {
      card.addEventListener("click", () => {
        this.selectedType = card.dataset.type;
        this.render();
      });
    });

    const envSelect = this.container.querySelector("#res-env");
    envSelect?.addEventListener("change", () => {
      this.targetEnvId = envSelect.value;
      const wlSelect = this.container.querySelector("#res-workload");
      if (wlSelect) {
        const filtered = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);
        wlSelect.innerHTML = `<option value="" data-i18n="(All Workloads in Env)">(All Workloads in Env)</option>` +
          filtered.map(w => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`).join("");
      }
    });

    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#res-name")?.value?.trim();
      if (!name) return;

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Creating..."))}`;

      let config = {};
      if (this.selectedType === "mount") {
        config = {
          hostPath: this.container.querySelector("#mount-host")?.value?.trim(),
          containerPath: this.container.querySelector("#mount-container")?.value?.trim(),
          readOnly: Boolean(this.container.querySelector("#mount-ro")?.checked)
        };
      } else if (this.selectedType === "network") {
        config = {
          subnet: this.container.querySelector("#net-subnet")?.value?.trim(),
          bridgeName: this.container.querySelector("#net-bridge")?.value?.trim(),
          nat: Boolean(this.container.querySelector("#net-nat")?.checked)
        };
      } else {
        config = {
          sizeGb: parseInt(this.container.querySelector("#vol-size")?.value, 10) || 10,
          fsType: this.container.querySelector("#vol-fs")?.value || "ext4"
        };
      }

      try {
        await this.app?.createResource({
          environmentId: this.targetEnvId,
          workloadId: this.container.querySelector("#res-workload")?.value || undefined,
          name,
          type: this.selectedType,
          config
        });
        this.close();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-exclamation-circle"></i> ${escapeHtml(this.t("Failed"))}`;
      }
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
