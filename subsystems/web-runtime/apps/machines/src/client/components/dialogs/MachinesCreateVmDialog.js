import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * Built-in VM Catalog Presets (fallback & initial baseline)
 * Dynamically refreshed via MachinesComponentRpc.getCatalog
 */
const DEFAULT_VM_CATALOG = [
  // GUI Desktops
  {
    id: "appmageos",
    variantKey: "virtual-machine",
    name: "AppMageOS",
    baseName: "AppMageOS",
    description: "Web-native, immutable AI-first Linux desktop",
    icon: "bi-hdd-network",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "appmage-artifact", reference: "appmageos-dev", alias: "appmageos-dev" },
    hardware: { cpu: { cores: 4 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "20GiB" }, gpu: { type: "virgl" } }
  },
  {
    id: "ubuntu",
    variantKey: "virtual-machine",
    name: "Ubuntu 24.04 Desktop",
    baseName: "Ubuntu",
    description: "Canonical enterprise Linux LTS release (Noble Numbat)",
    icon: "bi-ubuntu",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "incus-remote", reference: "images:ubuntu/24.04", alias: "ubuntu/24.04" },
    hardware: { cpu: { cores: 4 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "25GiB" }, gpu: { type: "virgl" } }
  },
  {
    id: "fedora",
    variantKey: "virtual-machine",
    name: "Fedora 40 Workstation",
    baseName: "Fedora",
    description: "Leading-edge RPM workstation environment",
    icon: "bi-record-circle",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "incus-remote", reference: "images:fedora/40", alias: "fedora/40" },
    hardware: { cpu: { cores: 4 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "25GiB" }, gpu: { type: "virgl" } }
  },
  {
    id: "archlinux",
    variantKey: "virtual-machine",
    name: "Arch Linux Desktop",
    baseName: "Arch Linux",
    description: "Rolling-release bleeding-edge Pacman desktop",
    icon: "bi-triangle",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "incus-remote", reference: "images:archlinux", alias: "archlinux" },
    hardware: { cpu: { cores: 4 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "25GiB" }, gpu: { type: "virgl" } }
  },
  {
    id: "opensuse",
    variantKey: "virtual-machine",
    name: "openSUSE Tumbleweed Desktop",
    baseName: "openSUSE",
    description: "Rolling-release openSUSE workstation",
    icon: "bi-gem",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "incus-remote", reference: "images:opensuse/tumbleweed", alias: "opensuse/tumbleweed" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "20GiB" }, gpu: { type: "virgl" } }
  },
  {
    id: "windows",
    variantKey: "virtual-machine",
    name: "Windows 11 (ISO)",
    baseName: "Windows 11",
    description: "Windows 11 with UEFI SecureBoot and vTPM 2.0",
    icon: "bi-windows",
    profile: "gui",
    badge: "Installer ISO",
    requiresIso: true,
    source: { type: "iso", reference: "custom-iso", alias: "windows-11" },
    hardware: { cpu: { cores: 4 }, memory: { sizeString: "8GiB" }, disk: { sizeString: "64GiB" }, gpu: { type: "virgl" } },
    security: { secureboot: true, tpm: true }
  },

  // Headless Console Servers
  {
    id: "ubuntu",
    variantKey: "virtual-machine-console",
    name: "Ubuntu 24.04 Server",
    baseName: "Ubuntu",
    description: "Cloud-init minimal server",
    icon: "bi-ubuntu",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:ubuntu/24.04/cloud", alias: "ubuntu/24.04/cloud" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "10GiB" }, gpu: { type: "none" } }
  },
  {
    id: "debian",
    variantKey: "virtual-machine-console",
    name: "Debian 12 Minimal",
    baseName: "Debian",
    description: "Stable, lightweight Debian server",
    icon: "bi-terminal",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:debian/12/cloud", alias: "debian/12/cloud" },
    hardware: { cpu: { cores: 1 }, memory: { sizeString: "1GiB" }, disk: { sizeString: "10GiB" }, gpu: { type: "none" } }
  },
  {
    id: "fedora",
    variantKey: "virtual-machine-console",
    name: "Fedora 40 Cloud",
    baseName: "Fedora",
    description: "RPM cloud image with systemd-oomd",
    icon: "bi-record-circle",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:fedora/40/cloud", alias: "fedora/40/cloud" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "15GiB" }, gpu: { type: "none" } }
  },
  {
    id: "archlinux",
    variantKey: "virtual-machine-console",
    name: "Arch Linux Minimal",
    baseName: "Arch Linux",
    description: "Rolling lightweight base userspace",
    icon: "bi-triangle",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:archlinux/cloud", alias: "archlinux/cloud" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "10GiB" }, gpu: { type: "none" } }
  },
  {
    id: "alpine",
    variantKey: "virtual-machine",
    name: "Alpine Linux 3.24",
    baseName: "Alpine",
    description: "Ultra-lean musl/busybox server",
    icon: "bi-box",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:alpine/3.24", alias: "alpine/3.24" },
    hardware: { cpu: { cores: 1 }, memory: { sizeString: "512MiB" }, disk: { sizeString: "5GiB" }, gpu: { type: "none" } }
  },
  {
    id: "rockylinux",
    variantKey: "virtual-machine",
    name: "Rocky Linux 9",
    baseName: "Rocky Linux",
    description: "100% bug-for-bug compatible RHEL server",
    icon: "bi-shield-check",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:rockylinux/9", alias: "rockylinux/9" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "15GiB" }, gpu: { type: "none" } }
  },
  {
    id: "almalinux",
    variantKey: "virtual-machine",
    name: "AlmaLinux 9",
    baseName: "AlmaLinux",
    description: "Enterprise Linux production server",
    icon: "bi-shield-shaded",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:almalinux/9", alias: "almalinux/9" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "15GiB" }, gpu: { type: "none" } }
  }
];

/**
 * MachinesCreateVmDialog — Intent-First Incus Virtual Machine Creation Wizard
 * Features dynamic catalog loading, GUI vs Console profile selection, Copy-on-Write overlays,
 * ISO Boot Priority, and USB Passthrough.
 */
export class MachinesCreateVmDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.environments = config.environments || [];
    this.workloads = config.workloads || [];

    this.activeTab = "general"; // "general" | "compute" | "overlays" | "peripherals"
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.targetWorkloadId = config.defaultWorkloadId || "";

    this.catalogItems = [...DEFAULT_VM_CATALOG];
    this.catalogFilter = "all"; // "all" | "gui" | "console" | "iso"

    const initialItem = this.catalogItems[0];
    this.selectedCatalogId = initialItem?.id || "appmageos";
    this.selectedVariantKey = initialItem?.variantKey || "virtual-machine";
    this.bootSource = initialItem?.requiresIso ? "iso" : "image";

    this.selectedCpus = initialItem?.hardware?.cpu?.cores || 4;
    this.selectedRam = initialItem?.hardware?.memory?.sizeString || "4GiB";
    this.selectedDisk = initialItem?.hardware?.disk?.sizeString || "20GiB";
    this.enable3d = initialItem?.hardware?.gpu?.type === "virgl";
    this.isEphemeral = true;
    this.enableSecureBoot = Boolean(initialItem?.security?.secureboot);
    this.enableTpm = Boolean(initialItem?.security?.tpm);
    this.enableNesting = false;

    // Auto-select workload from target environment
    if (!this.targetWorkloadId) {
      const envWls = this.workloads.filter(w => w.environmentId === this.targetEnvId);
      this.targetWorkloadId = envWls[0]?.id || "";
    }

    // Refresh dynamic catalog from backend RPC
    this._fetchCatalog();
  }

  async _fetchCatalog() {
    try {
      const rpcFn = this.appClient?.callRpc || this.app?.appClient?.callRpc || window.appClient?.callRpc;
      if (rpcFn) {
        const client = this.appClient || this.app?.appClient || window.appClient;
        const items = await rpcFn.call(client, "MachinesComponentRpc.getCatalog", { runtimeType: "incus-vm" });
        if (Array.isArray(items) && items.length > 0) {
          this.catalogItems = items;
          const currentSelected = this.getSelectedCatalogItem();
          if (!currentSelected) {
            this.selectCatalogItem(this.catalogItems[0]);
          }
          this.render();
        }
      }
    } catch (err) {
      this.log?.debug?.(`Failed to fetch dynamic catalog: ${err.message}`);
    }
  }

  getSelectedCatalogItem() {
    return this.catalogItems.find(i => i.id === this.selectedCatalogId && i.variantKey === this.selectedVariantKey) || this.catalogItems[0];
  }

  selectCatalogItem(item) {
    if (!item) return;
    this.selectedCatalogId = item.id;
    this.selectedVariantKey = item.variantKey;

    if (item.requiresIso) {
      this.bootSource = "iso";
      this.enableTpm = true;
      this.enableSecureBoot = true;
    } else if (this.bootSource === "iso" && !this.container?.querySelector("#vm-iso-path")?.value) {
      this.bootSource = "image";
    }

    if (item.hardware?.cpu?.cores) this.selectedCpus = item.hardware.cpu.cores;
    if (item.hardware?.memory?.sizeString) this.selectedRam = item.hardware.memory.sizeString;
    if (item.hardware?.disk?.sizeString) this.selectedDisk = item.hardware.disk.sizeString;
    this.enable3d = item.hardware?.gpu?.type === "virgl";

    const nameInput = this.container?.querySelector("#vm-name");
    if (nameInput) nameInput.value = this.getDefaultVmName();
  }

  getDefaultVmName() {
    const item = this.getSelectedCatalogItem();
    const cleanId = (item?.baseName || item?.id || "vm").toLowerCase().replace(/[^a-z0-9]/g, "");
    return `${cleanId}-vm-${Math.random().toString(36).slice(2, 6)}`;
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const filteredWorkloads = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);
    const selectedItem = this.getSelectedCatalogItem();

    // Filter catalog items
    let displayedCatalog = this.catalogItems;
    if (this.catalogFilter === "gui") {
      displayedCatalog = this.catalogItems.filter(i => i.profile === "gui" && !i.requiresIso);
    } else if (this.catalogFilter === "console") {
      displayedCatalog = this.catalogItems.filter(i => i.profile === "console");
    } else if (this.catalogFilter === "iso") {
      displayedCatalog = this.catalogItems.filter(i => i.requiresIso || i.source?.type === "iso");
    }

    const guiCount = this.catalogItems.filter(i => i.profile === "gui" && !i.requiresIso).length;
    const consoleCount = this.catalogItems.filter(i => i.profile === "console").length;
    const isoCount = this.catalogItems.filter(i => i.requiresIso || i.source?.type === "iso").length;

    this.container.innerHTML = `
      <div class="machines-modal" style="width: 900px; height: 620px; max-width: calc(100% - 40px); max-height: calc(100% - 36px); display:flex; flex-direction:column; overflow:hidden;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-display" style="color:var(--machines-primary, var(--os-accent, #6366f1)); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New Virtual Machine"))}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <!-- Wizard Tabs Header -->
        <div style="display:flex; background:var(--os-surface-2, #f1f5f9); padding:6px 20px; gap:6px; border-bottom:1px solid var(--machines-border); flex-shrink:0;">
          <button type="button" class="tab-btn ${this.activeTab === "general" ? "active" : ""}" data-tab="general" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "general" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "general" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-disc"></i> 1. OS & Catalog
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "compute" ? "active" : ""}" data-tab="compute" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "compute" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "compute" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-cpu"></i> 2. Compute & Disks
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "overlays" ? "active" : ""}" data-tab="overlays" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "overlays" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "overlays" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-hdd-network"></i> 3. Storage & Mounts
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "peripherals" ? "active" : ""}" data-tab="peripherals" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "peripherals" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "peripherals" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-usb-symbol"></i> 4. USB & Security
          </button>
        </div>

        <div class="machines-modal-body" style="padding:18px 24px; flex: 1 1 0; min-height: 0; overflow-y:auto;">
          <!-- TAB 1: GENERAL & OS CATALOG -->
          <div class="tab-content" style="display:${this.activeTab === "general" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div style="display:grid; grid-template-columns:1.2fr 1fr 1fr; gap:12px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Virtual Machine Name"))}</label>
                <input type="text" class="machines-form-input" id="vm-name" value="${this.getDefaultVmName()}" />
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
                <select class="machines-form-select" id="vm-env">
                  ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""}>${escapeHtml(e.name)}</option>`).join("")}
                </select>
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Workload Stack"))}</label>
                <select class="machines-form-select" id="vm-workload">
                  ${filteredWorkloads.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === this.targetWorkloadId ? "selected" : ""}>${escapeHtml(w.name)}</option>`).join("")}
                  <option value="__new__" data-i18n="+ Create New Workload...">+ Create New Workload...</option>
                </select>
              </div>
            </div>

            <!-- Dynamic OS Catalog -->
            <div class="machines-form-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Operating System Catalog"))}</label>
                <!-- Filter Pills -->
                <div style="display:flex; gap:6px;">
                  <button type="button" class="catalog-filter-btn ${this.catalogFilter === "all" ? "active" : ""}" data-filter="all" style="font-size:0.75rem; padding:3px 10px; border-radius:var(--os-radius-pill); border:1px solid var(--machines-border); background:${this.catalogFilter === "all" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "transparent"}; color:${this.catalogFilter === "all" ? "var(--os-accent-text, #fff)" : "var(--machines-muted)"}; cursor:pointer; font-weight:500;">
                    All (${this.catalogItems.length})
                  </button>
                  <button type="button" class="catalog-filter-btn ${this.catalogFilter === "gui" ? "active" : ""}" data-filter="gui" style="font-size:0.75rem; padding:3px 10px; border-radius:var(--os-radius-pill); border:1px solid var(--machines-border); background:${this.catalogFilter === "gui" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "transparent"}; color:${this.catalogFilter === "gui" ? "var(--os-accent-text, #fff)" : "var(--machines-muted)"}; cursor:pointer; font-weight:500;">
                    <i class="bi bi-display me-1"></i>GUI (${guiCount})
                  </button>
                  <button type="button" class="catalog-filter-btn ${this.catalogFilter === "console" ? "active" : ""}" data-filter="console" style="font-size:0.75rem; padding:3px 10px; border-radius:var(--os-radius-pill); border:1px solid var(--machines-border); background:${this.catalogFilter === "console" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "transparent"}; color:${this.catalogFilter === "console" ? "var(--os-accent-text, #fff)" : "var(--machines-muted)"}; cursor:pointer; font-weight:500;">
                    <i class="bi bi-terminal me-1"></i>Console (${consoleCount})
                  </button>
                  <button type="button" class="catalog-filter-btn ${this.catalogFilter === "iso" ? "active" : ""}" data-filter="iso" style="font-size:0.75rem; padding:3px 10px; border-radius:var(--os-radius-pill); border:1px solid var(--machines-border); background:${this.catalogFilter === "iso" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "transparent"}; color:${this.catalogFilter === "iso" ? "var(--os-accent-text, #fff)" : "var(--machines-muted)"}; cursor:pointer; font-weight:500;">
                    <i class="bi bi-disc me-1"></i>ISO (${isoCount})
                  </button>
                </div>
              </div>

              <!-- Catalog Cards Scrollable Grid -->
              <div style="max-height:280px; overflow-y:auto; padding:4px 2px; display:grid; grid-template-columns:repeat(2, 1fr); gap:10px;">
                ${displayedCatalog.map(item => {
                  const isSelected = item.id === this.selectedCatalogId && item.variantKey === this.selectedVariantKey;
                  const isGui = item.profile === "gui";
                  return `
                    <div class="os-catalog-card ${isSelected ? "active" : ""}" data-id="${escapeHtml(item.id)}" data-variant="${escapeHtml(item.variantKey)}" style="padding:10px; border:1px solid ${isSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:${isSelected ? "var(--machines-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; cursor:pointer; display:flex; flex-direction:column; justify-content:space-between; transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
                      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                        <div style="display:flex; align-items:center; gap:8px;">
                          <i class="bi ${escapeHtml(item.icon || "bi-hdd-network")}" style="font-size:1.25rem; color:${isSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"};"></i>
                          <div>
                            <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary); line-height:1.2;">
                              ${escapeHtml(item.name)}
                            </div>
                            <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:2px;">
                              ${escapeHtml(item.hardware?.cpu?.cores || 2)} vCPU • ${escapeHtml(item.hardware?.memory?.sizeString || "2GiB")}
                            </div>
                          </div>
                        </div>
                        <span style="font-size:0.625rem; font-weight:700; padding:2px 6px; border-radius:var(--os-radius-xs); background:${isGui ? "var(--machines-accent-surface, rgba(99,102,241,0.15))" : "rgba(56,189,248,0.15)"}; color:${isGui ? "var(--machines-primary, var(--os-accent, #818cf8))" : "#38bdf8"};">
                          ${isGui ? `<i class="bi bi-display me-1"></i>GUI` : `<i class="bi bi-terminal me-1"></i>Console`}
                        </span>
                      </div>
                      <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.625rem; color:var(--machines-muted); border-top:1px dashed var(--machines-border); padding-top:4px;">
                        <span><i class="bi bi-people me-1"></i>Shared Base</span>
                        <span>${item.requiresIso ? "ISO Boot" : "Instant CoW"}</span>
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>

              <!-- Lazy-Pull Note -->
              <div style="font-size:0.6875rem; color:var(--machines-muted); display:flex; align-items:center; gap:6px; margin-top:6px;">
                <i class="bi bi-lightning-charge" style="color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
                <span data-i18n="Images are shared system-wide and lazily downloaded on-demand in the background via TaskRunner.">Images are shared system-wide and lazily downloaded on-demand in the background via TaskRunner.</span>
              </div>
            </div>

            <!-- Boot Source -->
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Boot Media Source"))}</label>
              <div style="display:flex; gap:12px;">
                <label style="font-size:0.8125rem; display:flex; align-items:center; gap:6px; cursor:pointer;">
                  <input type="radio" name="boot-src" value="image" ${this.bootSource === "image" ? "checked" : ""} ${selectedItem?.requiresIso ? "disabled" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                  Pre-baked Cloud / OS Image
                </label>
                <label style="font-size:0.8125rem; display:flex; align-items:center; gap:6px; cursor:pointer;">
                  <input type="radio" name="boot-src" value="iso" ${this.bootSource === "iso" ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                  Custom Installer ISO Media
                </label>
              </div>
              ${selectedItem?.requiresIso ? `
                <div style="font-size:0.75rem; color:var(--machines-primary, var(--os-accent, #6366f1)); background:var(--machines-accent-surface, rgba(99,102,241,0.08)); padding:8px 10px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-accent-border, rgba(99,102,241,0.2)); margin-top:6px;">
                  <i class="bi bi-info-circle me-1"></i> ${escapeHtml(selectedItem.name)} requires a custom installer ISO media, vTPM 2.0 emulation, and UEFI SecureBoot.
                </div>
              ` : ""}
              <div id="iso-input-wrap" style="display:${this.bootSource === "iso" ? "block" : "none"}; margin-top:8px;">
                <div style="display:flex; gap:8px;">
                  <input type="text" class="machines-form-input" id="vm-iso-path" placeholder="/home/user/Downloads/installer.iso" style="flex:1;" />
                  <button type="button" class="machines-btn machines-btn-secondary action-browse-iso" style="padding:4px 12px; font-size:0.8125rem; display:flex; align-items:center; gap:6px;">
                    <i class="bi bi-folder2-open"></i> <span>${escapeHtml(this.t("Browse..."))}</span>
                  </button>
                </div>
                <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:3px;" data-i18n="ISO will be attached as virtual CD-ROM with primary boot priority (10).">ISO will be attached as virtual CD-ROM with primary boot priority (10).</div>
              </div>
            </div>
          </div>

          <!-- TAB 2: COMPUTE & DISKS -->
          <div class="tab-content" style="display:${this.activeTab === "compute" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Virtual CPU Cores"))}</label>
              <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:8px;">
                ${[2, 4, 8, 16].map(c => `
                  <button type="button" class="pill-btn cpu-pill ${this.selectedCpus === c ? "active" : ""}" data-cpus="${c}" style="padding:8px; border:1px solid ${this.selectedCpus === c ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedCpus === c ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.8125rem; cursor:pointer;">
                    ${c} Cores
                  </button>
                `).join("")}
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Virtual RAM Memory"))}</label>
              <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:6px;">
                ${["1GiB", "2GiB", "4GiB", "8GiB", "16GiB"].map(r => `
                  <button type="button" class="pill-btn ram-pill ${this.selectedRam === r ? "active" : ""}" data-ram="${r}" style="padding:8px 4px; border:1px solid ${this.selectedRam === r ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedRam === r ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.75rem; cursor:pointer;">
                    ${r.replace("GiB", " GB")}
                  </button>
                `).join("")}
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Virtual Root NVMe Disk"))}</label>
              <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:8px;">
                ${["10GiB", "20GiB", "40GiB", "80GiB"].map(d => `
                  <button type="button" class="pill-btn disk-pill ${this.selectedDisk === d ? "active" : ""}" data-disk="${d}" style="padding:8px; border:1px solid ${this.selectedDisk === d ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedDisk === d ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.8125rem; cursor:pointer;">
                    ${d.replace("GiB", " GB")}
                  </button>
                `).join("")}
              </div>
              <div style="font-size:0.6875rem; color:var(--machines-primary, var(--os-accent, #6366f1)); background:var(--machines-accent-surface, rgba(99,102,241,0.08)); padding:8px 10px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-accent-border, rgba(99,102,241,0.2)); margin-top:8px;">
                <i class="bi bi-info-circle me-1"></i> <strong data-i18n="Thin Provisioning (Copy-on-Write):">Thin Provisioning (Copy-on-Write):</strong> The selected size is a maximum limit. Boots from the shared system base image with 0 MB initial host disk overhead; only delta writes consume physical storage.
              </div>
            </div>

            <div style="display:flex; align-items:center; justify-content:space-between; padding:10px 12px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.t("VirGL 3D Hardware Acceleration"))}</div>
                <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.t("Accelerated SPICE/Wayland graphics via host DRM render node"))}</div>
              </div>
              <input type="checkbox" id="vm-3d" ${this.enable3d ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); transform:scale(1.2);" />
            </div>
          </div>

          <!-- TAB 3: STORAGE & MOUNTS -->
          <div class="tab-content" style="display:${this.activeTab === "overlays" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <!-- Persistence vs Ephemeral CoW Overlay -->
            <div style="padding:12px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary); margin-bottom:6px;">
                ${escapeHtml(this.t("Persistence Mode"))}
              </div>
              <div style="display:flex; flex-direction:column; gap:8px;">
                <label style="font-size:0.8125rem; display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
                  <input type="radio" name="vm-persist" value="ephemeral" ${this.isEphemeral ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); margin-top:2px;" />
                  <div>
                    <strong>Ephemeral Base + Disposable CoW Overlay <span style="font-size:0.6875rem; color:var(--machines-primary, var(--os-accent, #6366f1)); font-weight:700;" data-i18n="(Recommended)">(Recommended)</span></strong>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);" data-i18n="Base image is read-only. Runtime writes are absorbed by a disposable overlay. Enables instant 1-click reset to clean baseline.">Base image is read-only. Runtime writes are absorbed by a disposable overlay. Enables instant 1-click reset to clean baseline.</div>
                  </div>
                </label>
                <label style="font-size:0.8125rem; display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
                  <input type="radio" name="vm-persist" value="persistent" ${!this.isEphemeral ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); margin-top:2px;" />
                  <div>
                    <strong data-i18n="Persistent Virtual Machine">Persistent Virtual Machine</strong>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);" data-i18n="All filesystem writes are preserved across boots in a private disk image.">All filesystem writes are preserved across boots in a private disk image.</div>
                  </div>
                </label>
              </div>
            </div>

            <!-- virtiofs Shared Folder -->
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Host Code Folder Sharing (virtiofs)"))}</label>
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
                <input type="text" class="machines-form-input" id="vm-mount-host" placeholder="Host Path (/home/user/Projects)" data-i18n-placeholder="Host Path (/home/user/Projects)" value="" />
                <input type="text" class="machines-form-input" id="vm-mount-guest" placeholder="Guest Path (/workspace)" data-i18n-placeholder="Guest Path (/workspace)" value="" />
              </div>
              <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:4px;" data-i18n="Mounts a host folder into the guest with near-native virtio-fs file performance.">Mounts a host folder into the guest with near-native virtio-fs file performance.</div>
            </div>
          </div>

          <!-- TAB 4: PERIPHERALS, USB & SECURITY -->
          <div class="tab-content" style="display:${this.activeTab === "peripherals" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Host USB Passthrough (Vendor:Product ID)"))}</label>
                <button type="button" class="machines-btn machines-btn-ghost action-detect-usb" style="padding:2px 8px; font-size:0.75rem; display:flex; align-items:center; gap:4px;">
                  <i class="bi bi-usb-plug"></i> <span data-i18n="Detect Host USB">Detect Host USB</span>
                </button>
              </div>
              <input type="text" class="machines-form-input" id="vm-usb" placeholder="e.g. 1050:0407 (YubiKey) or 046d:c52b" />
              <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:3px;" data-i18n="Direct hardware USB passthrough into the virtual machine.">Direct hardware USB passthrough into the virtual machine.</div>
            </div>

            <!-- Port Forwarding -->
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Port Forwarding (Host -> Guest)"))}</label>
              <div style="display:flex; gap:8px; align-items:center;">
                <input type="number" class="machines-form-input" id="vm-port-host" placeholder="Host Port (e.g. 8080)" data-i18n-placeholder="Host Port (e.g. 8080)" style="flex:1;" />
                <span style="color:var(--machines-muted); font-size:0.875rem;">→</span>
                <input type="number" class="machines-form-input" id="vm-port-guest" placeholder="Guest Port (e.g. 80)" data-i18n-placeholder="Guest Port (e.g. 80)" style="flex:1;" />
              </div>
            </div>

            <!-- Security & Emulation -->
            <div style="display:flex; flex-direction:column; gap:10px; padding:12px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary);">
                ${escapeHtml(this.t("Security & Emulation Capabilities"))}
              </div>
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-secureboot" ${this.enableSecureBoot ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="UEFI SecureBoot Enabled">UEFI SecureBoot Enabled</span>
              </label>
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-tpm" ${this.enableTpm ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="Virtual TPM 2.0 Emulation (vTPM / swtpm)">Virtual TPM 2.0 Emulation (vTPM / swtpm)</span>
              </label>
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-nesting" ${this.enableNesting ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="Nested Virtualization (Run containers and VMs inside VM)">Nested Virtualization (Run containers and VMs inside VM)</span>
              </label>
            </div>
          </div>
        </div>

        <div class="machines-modal-footer" style="padding:12px 20px; border-top:1px solid var(--machines-border); display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="machines-btn machines-btn-ghost action-cancel">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-play-fill me-1"></i> <span>${escapeHtml(this.t("Launch Virtual Machine"))}</span>
          </button>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("[data-action='close']")?.addEventListener("click", () => this.close());
    this.container.querySelector(".action-cancel")?.addEventListener("click", () => this.close());

    // Tab switching
    this.container.querySelectorAll(".tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab;
        this.render();
      });
    });

    // Catalog Filter Pills
    this.container.querySelectorAll(".catalog-filter-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.catalogFilter = btn.dataset.filter;
        this.render();
      });
    });

    // OS Catalog card selection
    this.container.querySelectorAll(".os-catalog-card").forEach(card => {
      card.addEventListener("click", () => {
        const id = card.dataset.id;
        const variantKey = card.dataset.variant;
        const item = this.catalogItems.find(i => i.id === id && i.variantKey === variantKey);
        if (item) {
          this.selectCatalogItem(item);
          this.render();
        }
      });
    });

    // Boot source radio
    this.container.querySelectorAll("input[name='boot-src']").forEach(radio => {
      radio.addEventListener("change", (e) => {
        this.bootSource = e.target.value;
        const isoWrap = this.container.querySelector("#iso-input-wrap");
        if (isoWrap) isoWrap.style.display = this.bootSource === "iso" ? "block" : "none";
      });
    });

    // Security checkboxes
    this.container.querySelector("#vm-nesting")?.addEventListener("change", (e) => {
      this.enableNesting = e.target.checked;
    });
    this.container.querySelector("#vm-secureboot")?.addEventListener("change", (e) => {
      this.enableSecureBoot = e.target.checked;
    });
    this.container.querySelector("#vm-tpm")?.addEventListener("change", (e) => {
      this.enableTpm = e.target.checked;
    });

    // Browse ISO file
    this.container.querySelector(".action-browse-iso")?.addEventListener("click", async () => {
      try {
        const picker = this.app?.showFileSelectorDialog || this.host?.showFileSelectorDialog;
        const picked = await picker?.call(this.app || this.host, "open-file", [".iso", ".img", ".raw", ".qcow2"]);
        if (picked) {
          const input = this.container.querySelector("#vm-iso-path");
          if (input) input.value = picked;
        }
      } catch (err) {
        this.log?.warn?.("File chooser failed", err);
      }
    });

    // Compute pills
    this.container.querySelectorAll(".cpu-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        this.selectedCpus = parseInt(pill.dataset.cpus, 10);
        this.render();
      });
    });
    this.container.querySelectorAll(".ram-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        this.selectedRam = pill.dataset.ram;
        this.render();
      });
    });
    this.container.querySelectorAll(".disk-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        this.selectedDisk = pill.dataset.disk;
        this.render();
      });
    });

    // Environment cascading
    const envSelect = this.container.querySelector("#vm-env");
    envSelect?.addEventListener("change", () => {
      this.targetEnvId = envSelect.value;
      const wlSelect = this.container.querySelector("#vm-workload");
      if (wlSelect) {
        const filtered = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);
        wlSelect.innerHTML = filtered.map(w => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`).join("") +
          `<option value="__new__" data-i18n="+ Create New Workload...">+ Create New Workload...</option>`;
        this.targetWorkloadId = filtered[0]?.id || "";
      }
    });

    // Dynamic Host USB detection
    this.container.querySelector(".action-detect-usb")?.addEventListener("click", async () => {
      const btn = this.container.querySelector(".action-detect-usb");
      const usbInput = this.container.querySelector("#vm-usb");
      try {
        if (btn) {
          btn.disabled = true;
          btn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:10px; height:10px; border-width:2px;"></span> Detecting...`;
        }
        const rpcFn = this.appClient?.callRpc || this.app?.appClient?.callRpc || window.appClient?.callRpc;
        let detected = [];
        if (rpcFn) {
          const inv = await rpcFn.call(this.appClient || this.app?.appClient || window.appClient, "SystemRpc.getHardwareInventory", {});
          const usbList = inv?.usb || [];
          for (const item of usbList) {
            const match = item.description?.match(/ID\s+([0-9a-fA-F]{4}:[0-9a-fA-F]{4})\s*(.*)/i);
            if (match) {
              const name = match[2]?.trim() || match[1];
              if (!name.toLowerCase().includes("root hub")) {
                detected.push({ vidPid: match[1], name });
              }
            }
          }
        }
        if (detected.length > 0) {
          if (usbInput) usbInput.value = detected[0].vidPid;
        } else {
          if (usbInput && !usbInput.value) usbInput.value = "1050:0407";
        }
      } catch {
        if (usbInput && !usbInput.value) usbInput.value = "1050:0407";
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `<i class="bi bi-usb-plug"></i> Detect Host USB`;
        }
      }
    });

    // Submit Launch
    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#vm-name")?.value?.trim();
      if (!name) {
        const nameInput = this.container.querySelector("#vm-name");
        if (nameInput) {
          nameInput.focus();
          nameInput.style.borderColor = "var(--bs-danger, #ef4444)";
        }
        return;
      }

      const selectedItem = this.getSelectedCatalogItem();
      if (this.bootSource === "iso") {
        const isoPath = this.container.querySelector("#vm-iso-path")?.value?.trim();
        if (!isoPath) {
          const isoInput = this.container.querySelector("#vm-iso-path");
          if (isoInput) {
            isoInput.focus();
            isoInput.style.borderColor = "var(--bs-danger, #ef4444)";
          }
          await (window.AppMageDialog?.alert?.("Please specify an installer ISO image path to boot Windows / Custom OS.", { title: "ISO Path Required" }) ?? this.host?.alertDialog?.("Please specify an installer ISO image path.", { title: "ISO Path Required" }));
          return;
        }
      }

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Dispatching Provisioning..."))}`;

      const persistVal = this.container.querySelector("input[name='vm-persist']:checked")?.value;
      const isEphemeral = persistVal === "ephemeral";

      let workloadId = this.container.querySelector("#vm-workload")?.value;
      // No workload chosen: the create command makes "<name>-stack" and removes it again if creation fails.
      if (workloadId === "__new__") workloadId = undefined;

      // Collect mounts
      const mounts = [];
      const hostPath = this.container.querySelector("#vm-mount-host")?.value?.trim();
      const guestPath = this.container.querySelector("#vm-mount-guest")?.value?.trim();
      if (hostPath && guestPath) {
        mounts.push({ host: hostPath, container: guestPath, readOnly: false });
      }

      // Collect USB
      const usbDevices = [];
      const usbVal = this.container.querySelector("#vm-usb")?.value?.trim();
      if (usbVal && usbVal.includes(":")) {
        const [v, p] = usbVal.split(":");
        usbDevices.push({ vendorId: v.trim(), productId: p.trim() });
      }

      // Collect Ports
      const ports = [];
      const hostPort = this.container.querySelector("#vm-port-host")?.value?.trim();
      const guestPort = this.container.querySelector("#vm-port-guest")?.value?.trim();
      if (hostPort && guestPort) {
        ports.push({ host: parseInt(hostPort, 10), container: parseInt(guestPort, 10) });
      }

      // OS to proper source mapping
      let sourceConfig;
      if (this.bootSource === "iso") {
        sourceConfig = {
          type: "iso",
          isoPath: this.container.querySelector("#vm-iso-path")?.value?.trim(),
          bootPriority: 10
        };
      } else if (selectedItem?.source?.type === "appmage-artifact") {
        sourceConfig = {
          type: "appmage-artifact",
          reference: selectedItem.source.reference || "appmageos-dev",
          alias: selectedItem.source.alias || "appmageos-dev"
        };
      } else {
        sourceConfig = {
          type: "incus-remote",
          reference: selectedItem?.source?.reference || selectedItem?.source?.alias || "ubuntu/24.04",
          alias: selectedItem?.source?.alias || "ubuntu/24.04"
        };
      }

      const vmSpec = {
        name,
        environmentId: this.targetEnvId,
        workloadId,
        runtimeType: "incus-vm",
        ephemeral: isEphemeral,
        source: sourceConfig,
        hardware: {
          cpu: { cores: Number(this.selectedCpus) || 2 },
          memory: { sizeString: this.selectedRam },
          disk: { sizeString: this.selectedDisk },
          gpu: { type: this.container.querySelector("#vm-3d")?.checked ? "virgl" : "none" }
        },
        security: {
          secureboot: Boolean(this.container.querySelector("#vm-secureboot")?.checked),
          tpm: Boolean(this.container.querySelector("#vm-tpm")?.checked),
          nesting: Boolean(this.container.querySelector("#vm-nesting")?.checked)
        },
        mounts,
        usbDevices,
        ports,
        asyncProvisioning: true
      };

      try {
        await this.app?.createComponent(vmSpec);
        this.close();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-exclamation-circle me-1"></i> ${escapeHtml(err.message || this.t("Launch Failed"))}`;
      }
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
