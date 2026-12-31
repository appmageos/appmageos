import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { EnteredFields } from "./EnteredFields.js";
import { workInDialog } from "./DialogWork.js";


export const DEFAULT_CONTAINER_CATALOG = [
  { id: "ubuntu", name: "Ubuntu", release: "24.04 LTS (Noble)", icon: "bi-ubuntu", desc: "Canonical enterprise LTS OS userspace", alias: "ubuntu/24.04", cpus: 2, ram: "2GiB", disk: "15GiB" },
  { id: "debian", name: "Debian", release: "12 (Bookworm)", icon: "bi-terminal", desc: "Stable upstream package baseline", alias: "debian/12", cpus: 2, ram: "1GiB", disk: "10GiB" },
  { id: "archlinux", name: "Arch Linux", release: "Rolling", icon: "bi-triangle", desc: "Bleeding edge Pacman distribution", alias: "archlinux", cpus: 2, ram: "1GiB", disk: "10GiB" },
  { id: "alpine", name: "Alpine Linux", release: "3.24 (musl)", icon: "bi-box", desc: "Lightweight OpenRC security rootfs", alias: "alpine/3.24", cpus: 1, ram: "512MiB", disk: "5GiB" },
  { id: "fedora", name: "Fedora", release: "44", icon: "bi-record-circle", desc: "Modern RPM systemd userspace", alias: "fedora/44", cpus: 2, ram: "1GiB", disk: "10GiB" },
  { id: "rockylinux", name: "Rocky Linux", release: "9 (Enterprise)", icon: "bi-shield-check", desc: "100% RHEL-compatible production container", alias: "rockylinux/9", cpus: 2, ram: "2GiB", disk: "15GiB" },
  { id: "almalinux", name: "AlmaLinux", release: "9 (Enterprise)", icon: "bi-shield-check", desc: "100% RHEL-compatible production container", alias: "almalinux/9", cpus: 2, ram: "2GiB", disk: "15GiB" },
  { id: "opensuse", name: "openSUSE", release: "Tumbleweed", icon: "bi-gem", desc: "Rolling openSUSE userspace with Zypper", alias: "opensuse/tumbleweed", cpus: 2, ram: "1GiB", disk: "10GiB" },
  { id: "kali", name: "Kali Linux", release: "Rolling", icon: "bi-bug", desc: "Security and penetration testing tools", alias: "kali", cpus: 2, ram: "2GiB", disk: "20GiB" },
  { id: "gentoo", name: "Gentoo Linux", release: "Stage3", icon: "bi-cpu", desc: "Source-based compilation environment", alias: "gentoo/openrc", cpus: 2, ram: "2GiB", disk: "15GiB" }
];

/**
 * MachinesCreateSystemContainerDialog — Dedicated Incus System OS Container Wizard
 * Tailored specifically for init/systemd userspaces, dynamic OS distributions from catalog,
 * rootfs sizing, Copy-on-Write overlays, and nested containerization.
 */
export class MachinesCreateSystemContainerDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config.appClient || config.app?.appClient, config);
    this.app = config.app;
    this.container = config.container || null;
    this.entered = new EnteredFields();
    this.environments = config.environments || [];
    this.workloads = config.workloads || [];

    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.targetWorkloadId = config.defaultWorkloadId || "";
    this.activeTab = "distribution"; // "distribution" | "hardware" | "storage" | "features"

    this.catalogDistros = [...DEFAULT_CONTAINER_CATALOG];
    this.chosenImage = config.image?.names?.[0] || null;
    const initialDistro = this.withChosenImage();
    this.selectedDistro = initialDistro.id;
    this.selectedRelease = initialDistro.release;
    this.selectedAlias = initialDistro.alias;
    this.selectedCpus = initialDistro.cpus || 2;
    this.selectedRam = initialDistro.ram || "2GiB";
    this.selectedDisk = initialDistro.disk || "15GiB";
    this.enableNesting = false;

    if (!this.targetWorkloadId) {
      const envWls = this.workloads.filter(w => w.environmentId === this.targetEnvId);
      this.targetWorkloadId = envWls[0]?.id || "";
    }

    this._fetchCatalog();
  }

  /** The distribution to start with: the image the dialog was opened for, also when no catalog entry stands for it. */
  withChosenImage() {
    if (!this.chosenImage) return this.catalogDistros[0];
    let found = this.catalogDistros.find(item => item.alias === this.chosenImage);
    if (!found) this.catalogDistros.unshift(found = { id: "chosen-image", name: this.chosenImage, release: "", icon: "bi-hdd-stack", desc: "On this computer", alias: this.chosenImage, cpus: 2, ram: "2GiB", disk: "20GiB" });
    return found;
  }

  async _fetchCatalog() {
    try {
      const rpcFn = this.appClient?.callRpc || this.app?.appClient?.callRpc || window.appClient?.callRpc;
      if (rpcFn) {
        const client = this.appClient || this.app?.appClient || window.appClient;
        const items = await rpcFn.call(client, "MachinesComponentRpc.getCatalog", { runtimeType: "incus-container" });
        if (Array.isArray(items) && items.length > 0) {
          this.catalogDistros = items.map(item => ({
            id: item.id,
            name: item.baseName || item.name,
            release: item.release || "Latest",
            icon: item.icon || "bi-hdd-stack",
            desc: item.description || "System container userspace",
            alias: item.source?.alias || item.id,
            cpus: item.hardware?.cpu?.cores || 2,
            ram: item.hardware?.memory?.sizeString || "2GiB",
            disk: item.hardware?.disk?.sizeString || "15GiB"
          }));
          if (this.chosenImage && this.selectedAlias === this.chosenImage) this.selectedDistro = this.withChosenImage().id;
          this.entered.redraw(this);
        }
      }
    } catch (err) {
      this.log?.debug?.(`Failed to fetch dynamic container catalog: ${err.message}`);
    }
  }

  getDefaultName() {
    return `sys-${this.selectedDistro === "chosen-image" ? this.chosenImage.toLowerCase().replace(/[^a-z0-9]+/gu, "-") : this.selectedDistro}-${Math.random().toString(36).slice(2, 6)}`;
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const filteredWorkloads = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);

    this.container.innerHTML = `
      <div class="machines-modal" style="width: 900px; height: 620px; max-width: calc(100% - 40px); max-height: calc(100% - 36px); display:flex; flex-direction:column; overflow:hidden;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-hdd-stack" style="color:var(--machines-primary, var(--os-accent, #6366f1)); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New System Container"))}</span>
          </div>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <!-- Scope Row (3-column layout) -->
        <div style="padding:14px 24px 0 24px; display:grid; grid-template-columns:1.2fr 1fr 1fr; gap:12px; flex-shrink:0;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Container Instance Name"))}</label>
            <input type="text" class="machines-form-input" id="sys-container-name" value="${escapeHtml(this.suggestedName ||= this.getDefaultName())}" />
          </div>
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
            <select class="machines-form-select" id="sys-env-select">
              ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""} data-i18n-skip>${escapeHtml(e.name)}</option>`).join("")}
            </select>
          </div>
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Workload Group"))}</label>
            <select class="machines-form-select" id="sys-workload-select">
              ${filteredWorkloads.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === this.targetWorkloadId ? "selected" : ""} data-i18n-skip>${escapeHtml(w.name)}</option>`).join("")}
              <option value="__new__" ${filteredWorkloads.length === 0 ? "selected" : ""} data-i18n="+ Create New Workload...">+ Create New Workload...</option>
            </select>
          </div>
        </div>

        <!-- Sub Tabs -->
        <div style="display:flex; border-bottom:1px solid var(--machines-border); padding:0 24px; margin-top:10px; gap:8px; flex-shrink:0;">
          <button type="button" class="tab-btn sys-tab-distro ${this.activeTab === "distribution" ? "active" : ""}" data-tab="distribution" style="padding:8px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "distribution" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "distribution" ? "2px solid var(--machines-primary, var(--os-accent, #6366f1))" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-layers me-1"></i> ${escapeHtml(this.t("Distribution"))}
          </button>
          <button type="button" class="tab-btn sys-tab-hw ${this.activeTab === "hardware" ? "active" : ""}" data-tab="hardware" style="padding:8px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "hardware" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "hardware" ? "2px solid var(--machines-primary, var(--os-accent, #6366f1))" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-cpu me-1"></i> ${escapeHtml(this.t("Compute & RAM"))}
          </button>
          <button type="button" class="tab-btn sys-tab-storage ${this.activeTab === "storage" ? "active" : ""}" data-tab="storage" style="padding:8px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "storage" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "storage" ? "2px solid var(--machines-primary, var(--os-accent, #6366f1))" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-hdd me-1"></i> ${escapeHtml(this.t("Rootfs Disk"))}
          </button>
          <button type="button" class="tab-btn sys-tab-feat ${this.activeTab === "features" ? "active" : ""}" data-tab="features" style="padding:8px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "features" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "features" ? "2px solid var(--machines-primary, var(--os-accent, #6366f1))" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-shield-check me-1"></i> ${escapeHtml(this.t("Security & Nesting"))}
          </button>
        </div>

        <!-- Body -->
        <div class="machines-modal-body" data-scroll="body" style="padding:18px 24px; flex: 1 1 0; min-height: 0; overflow-y:auto;">
          ${this.activeTab === "distribution" ? `
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
              <label class="machines-form-label" style="margin:0; font-size:0.8125rem;" data-i18n="Select Base Linux OS Distribution">Select Base Linux OS Distribution</label>
              <span style="font-size:0.75rem; color:var(--machines-muted);">
                <i class="bi bi-lightning-charge text-warning me-1"></i>${escapeHtml(this.t("Instant CoW Clones (Zero Disk Duplication)"))}
              </span>
            </div>
            <div data-scroll="catalog" style="display:grid; grid-template-columns:1fr 1fr; gap:10px; max-height:340px; overflow-y:auto; padding-inline-end:4px;">
              ${this.catalogDistros.map(d => `
                <div class="distro-card ${this.selectedDistro === d.id ? "selected" : ""}" data-distro="${escapeHtml(d.id)}" data-release="${escapeHtml(d.release)}" data-alias="${escapeHtml(d.alias)}" style="display:flex; align-items:center; justify-content:space-between; padding:10px 14px; border-radius:var(--os-radius-sm); border:1px solid ${this.selectedDistro === d.id ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedDistro === d.id ? "var(--machines-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; cursor:pointer; transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
                  <div style="display:flex; align-items:center; gap:10px;">
                    <i class="bi ${escapeHtml(d.icon)}" style="font-size:1.375rem; color:${this.selectedDistro === d.id ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"};"></i>
                    <div>
                      <div style="font-size:0.875rem; font-weight:600; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(d.name)}</div>
                      <div style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(this.t(d.desc))}</div>
                    </div>
                  </div>
                  <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
                    <span style="font-size:0.625rem; color:var(--machines-muted);"><i class="bi bi-people me-1"></i>${escapeHtml(this.t("Shared Base"))}</span>
                    <span style="font-size:0.6875rem; background:var(--os-surface-2); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted);">${escapeHtml(d.release)}</span>
                  </div>
                </div>
              `).join("")}
            </div>
          ` : this.activeTab === "hardware" ? `
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
              <div class="machines-form-group">
                <label class="machines-form-label" data-i18n="CPU Cores">CPU Cores</label>
                <select class="machines-form-select" id="sys-cpus">
                  <option value="1" ${this.selectedCpus === 1 ? "selected" : ""} data-i18n="1 vCPU">1 vCPU</option>
                  <option value="2" ${this.selectedCpus === 2 ? "selected" : ""} data-i18n="2 vCPUs (Standard)">2 vCPUs (Standard)</option>
                  <option value="4" ${this.selectedCpus === 4 ? "selected" : ""} data-i18n="4 vCPUs (Performance)">4 vCPUs (Performance)</option>
                  <option value="8" ${this.selectedCpus === 8 ? "selected" : ""} data-i18n="8 vCPUs (Heavy Workload)">8 vCPUs (Heavy Workload)</option>
                </select>
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label" data-i18n="Memory Limit">Memory Limit</label>
                <select class="machines-form-select" id="sys-ram">
                  <option value="512MiB" ${this.selectedRam === "512MiB" ? "selected" : ""} data-i18n="512 MiB (Minimal)">512 MiB (Minimal)</option>
                  <option value="1GiB" ${this.selectedRam === "1GiB" ? "selected" : ""} data-i18n="1 GiB">1 GiB</option>
                  <option value="2GiB" ${this.selectedRam === "2GiB" ? "selected" : ""} data-i18n="2 GiB (Recommended)">2 GiB (Recommended)</option>
                  <option value="4GiB" ${this.selectedRam === "4GiB" ? "selected" : ""} data-i18n="4 GiB">4 GiB</option>
                  <option value="8GiB" ${this.selectedRam === "8GiB" ? "selected" : ""} data-i18n="8 GiB">8 GiB</option>
                </select>
              </div>
            </div>
          ` : this.activeTab === "storage" ? `
            <div class="machines-form-group">
              <label class="machines-form-label" data-i18n="Rootfs Storage Allocation">Rootfs Storage Allocation</label>
              <select class="machines-form-select" id="sys-disk">
                <option value="5GiB" ${this.selectedDisk === "5GiB" ? "selected" : ""} data-i18n="5 GiB (Minimal)">5 GiB (Minimal)</option>
                <option value="10GiB" ${this.selectedDisk === "10GiB" ? "selected" : ""} data-i18n="10 GiB (Standard)">10 GiB (Standard)</option>
                <option value="20GiB" ${this.selectedDisk === "20GiB" ? "selected" : ""} data-i18n="20 GiB (Recommended)">20 GiB (Recommended)</option>
                <option value="50GiB" ${this.selectedDisk === "50GiB" ? "selected" : ""} data-i18n="50 GiB (Development)">50 GiB (Development)</option>
                <option value="100GiB" ${this.selectedDisk === "100GiB" ? "selected" : ""} data-i18n="100 GiB">100 GiB</option>
              </select>
              <div style="font-size:0.6875rem; color:var(--machines-primary, var(--os-accent, #6366f1)); background:var(--machines-accent-surface, rgba(99,102,241,0.08)); padding:8px 10px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-accent-border, rgba(99,102,241,0.2)); margin-top:8px;">
                <i class="bi bi-info-circle me-1"></i> <span data-i18n="This is the most the container may use. It takes only the space it really fills.">This is the most the container may use. It takes only the space it really fills.</span>
              </div>
            </div>
          ` : `
            <div style="display:flex; flex-direction:column; gap:12px;">
              <label style="display:flex; align-items:center; gap:10px; cursor:pointer;">
                <input type="checkbox" id="sys-nesting" ${this.enableNesting ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <div>
                  <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);" data-i18n="Enable Nested Containers">Enable Nested Containers</div>
                  <div style="font-size:0.75rem; color:var(--machines-muted);" data-i18n="Allows running containers and systemd services inside this OS container.">Allows running containers and systemd services inside this OS container.</div>
                </div>
              </label>
            </div>
          `}
        </div>

        <div class="machines-modal-footer" style="padding:12px 20px; border-top:1px solid var(--machines-border); display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="machines-btn machines-btn-ghost" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit-sys">
            <i class="bi bi-plus-lg me-1"></i> <span>${escapeHtml(this.t("Create OS Container"))}</span>
          </button>
        </div>
      </div>
    `;

    this.attachEventListeners();
  }

  attachEventListeners() {
    this.container.querySelectorAll("[data-action='close']").forEach(btn => {
      btn.addEventListener("click", () => this.close());
    });

    // Env change updates workload
    this.container.querySelector("#sys-env-select")?.addEventListener("change", (e) => {
      this.targetEnvId = e.target.value;
      const envWls = this.workloads.filter(w => w.environmentId === this.targetEnvId);
      this.targetWorkloadId = envWls[0]?.id || "";
      this.entered.redraw(this, { forget: ["sys-workload-select"] });
    });

    // Tab buttons
    this.container.querySelectorAll(".tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab;
        this.entered.redraw(this, { sameTab: false });
      });
    });

    // Distro card selection
    this.container.querySelectorAll(".distro-card").forEach(card => {
      card.addEventListener("click", () => {
        this.selectedDistro = card.dataset.distro;
        this.selectedRelease = card.dataset.release;
        this.selectedAlias = card.dataset.alias;

        const found = this.catalogDistros.find(d => d.id === this.selectedDistro);
        if (found) {
          if (found.cpus) this.selectedCpus = found.cpus;
          if (found.ram) this.selectedRam = found.ram;
          if (found.disk) this.selectedDisk = found.disk;
        }

        const nameInput = this.container.querySelector("#sys-container-name");
        const suggested = this.suggestedName;
        this.suggestedName = this.getDefaultName();
        if (nameInput?.value === suggested) nameInput.value = this.suggestedName;
        // The sizes come from the distribution just chosen; everything typed stays.
        this.entered.redraw(this, { forget: ["sys-cpus", "sys-ram", "sys-disk"] });
      });
    });

    // Hardware and Storage select changes
    this.container.querySelector("#sys-cpus")?.addEventListener("change", (e) => {
      this.selectedCpus = parseInt(e.target.value, 10);
    });
    this.container.querySelector("#sys-ram")?.addEventListener("change", (e) => {
      this.selectedRam = e.target.value;
    });
    this.container.querySelector("#sys-disk")?.addEventListener("change", (e) => {
      this.selectedDisk = e.target.value;
    });
    this.container.querySelector("#sys-nesting")?.addEventListener("change", (e) => {
      this.enableNesting = e.target.checked;
    });

    // Submit Create
    const submitBtn = this.container.querySelector(".action-submit-sys");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#sys-container-name")?.value?.trim() || this.getDefaultName();
      const envId = this.container.querySelector("#sys-env-select")?.value;
      let wlId = this.container.querySelector("#sys-workload-select")?.value;

      if (!envId) {
        await (window.AppMageDialog?.alert?.(this.t("Please ensure an Environment is selected"), { title: this.t("Missing Required Field") }));
        return;
      }


      await workInDialog(this, submitBtn, this.t("Creating..."), async () => {
        // No workload chosen: the create command makes "<name>-stack" and removes it again if creation fails.
        if (wlId === "__new__") wlId = undefined;

        const alias = this.selectedAlias || (this.selectedRelease ? `${this.selectedDistro}/${this.selectedRelease.split(" ")[0]}` : this.selectedDistro);

        await this.app?.createComponent?.({
          environmentId: envId,
          workloadId: wlId,
          name,
          runtimeType: "incus-container",
          source: {
            type: "incus-remote",
            reference: `images:${alias}`,
            alias
          },
          hardware: {
            cpu: { cores: Number(this.selectedCpus) || 2 },
            memory: { sizeString: this.selectedRam || "2GiB" },
            disk: { sizeString: this.selectedDisk || "10GiB" }
          },
          security: {
            nesting: this.enableNesting
          },
          asyncProvisioning: true
        });
      });
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
