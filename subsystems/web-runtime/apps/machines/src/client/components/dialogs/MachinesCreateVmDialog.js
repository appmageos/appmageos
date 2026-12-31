import { hostUsbDevices } from "../hostUsb.js";
import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { EnteredFields } from "./EnteredFields.js";
import { sayInDialog, workInDialog } from "./DialogWork.js";


/** What the dialog shows until MachinesComponentRpc.getCatalog answers: the same systems and images (tested). */
export const DEFAULT_VM_CATALOG = [
  {
    id: "ubuntu",
    variantKey: "virtual-machine",
    name: "Ubuntu 24.04 Desktop",
    baseName: "Ubuntu",
    description: "Canonical enterprise Linux LTS release (Noble Numbat)",
    icon: "bi-ubuntu",
    profile: "gui",
    badge: "GUI Desktop",
    source: { type: "incus-remote", reference: "images:ubuntu/24.04/desktop", alias: "ubuntu/24.04/desktop" },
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
    source: { type: "incus-remote", reference: "images:opensuse/tumbleweed/desktop-kde", alias: "opensuse/tumbleweed/desktop-kde" },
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
    variantKey: "virtual-machine",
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
    variantKey: "virtual-machine",
    name: "Fedora 44 Cloud",
    baseName: "Fedora",
    description: "RPM cloud image with systemd-oomd",
    icon: "bi-record-circle",
    profile: "console",
    badge: "Headless Server",
    source: { type: "incus-remote", reference: "images:fedora/44/cloud", alias: "fedora/44/cloud" },
    hardware: { cpu: { cores: 2 }, memory: { sizeString: "2GiB" }, disk: { sizeString: "15GiB" }, gpu: { type: "none" } }
  },
  {
    id: "archlinux",
    variantKey: "virtual-machine",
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
const mibOf = size => { const [, number, unit] = /^(\d+)(MiB|GiB)$/u.exec(size) || []; return Number(number) * (unit === "GiB" ? 1024 : 1); };

/** The sizes to choose from. The chosen system's own size is always among them, so the dialog shows what the VM will get. */
export function sizesWith(sizes, chosen) {
  return sizes.includes(chosen) || !chosen ? sizes : [...sizes, chosen].sort((a, b) => (typeof a === "number" ? a - b : mibOf(a) - mibOf(b)));
}

/** "046D:C52B, 1050:0407" → ["046d:c52b", "1050:0407"] */
const usbIds = text => String(text || "").toLowerCase().split(/[\s,]+/u).filter(Boolean);

/** The switches of this dialog, and what the availability resolver calls the parts of the system they need. */
const SWITCH_NEEDS = { tpm: ["feature:machineTpm"], secureboot: ["feature:machineSecureBoot"], usb: ["feature:machineUsb"], graphics: ["feature:machineGraphics", "feature:machineScreen"] };
const SWITCH_FIELDS = { tpm: "vm-tpm", secureboot: "vm-secureboot", usb: "vm-usb", graphics: "vm-3d" };

export class MachinesCreateVmDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.entered = new EnteredFields();
    this.environments = config.environments || [];
    this.workloads = config.workloads || [];

    this.activeTab = "general"; // "general" | "compute" | "overlays" | "peripherals"
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.targetWorkloadId = config.defaultWorkloadId || "";

    this.catalogItems = [...DEFAULT_VM_CATALOG];
    this.catalogFilter = "all"; // "all" | "gui" | "console" | "iso"

    this.chosenImage = config.image || null;
    const initialItem = this.withChosenImage();
    this.selectedCatalogId = initialItem?.id || "ubuntu";
    this.selectedVariantKey = initialItem?.variantKey || "virtual-machine";
    this.bootSource = initialItem?.requiresIso ? "iso" : "image";

    this.selectedCpus = initialItem?.hardware?.cpu?.cores || 4;
    this.selectedRam = initialItem?.hardware?.memory?.sizeString || "4GiB";
    this.selectedDisk = initialItem?.hardware?.disk?.sizeString || "20GiB";
    this.enable3d = initialItem?.hardware?.gpu?.type === "virgl";
    this.isThrowaway = false; // a new VM keeps its disk unless the person chooses otherwise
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
    this._fetchLimits();
  }

  /** Read what this computer can't give a VM. What can't be read is not refused here: the service checks it again. */
  async _fetchLimits() {
    const client = this.appClient || this.app?.appClient || window.appClient;
    try {
      const reply = await client?.callRpc?.("AvailabilityRpc.checkMany", { ids: Object.values(SWITCH_NEEDS).flat() });
      this.answers = reply?.answers || {};
    } catch (error) { this.log?.warn?.("What this computer can give a VM could not be read", { code: error.code, error: error.message }); }
    const off = Object.entries(SWITCH_FIELDS).filter(([name]) => this.why(name)).map(([, field]) => field);
    if (this.container && off.length) this.entered.redraw(this, { forget: off });
  }

  /** Why a switch can't work here, in the resolver's words, or "" when it can. */
  why(name) {
    return SWITCH_NEEDS[name].map(id => this.answers?.[id]).find(answer => answer?.available === false)?.words || "";
  }

  /** What the chosen system can't do without and this computer can't give, or "". */
  missingFor(item) {
    return ["tpm", "secureboot"].filter(name => item?.security?.[name]).map(name => this.why(name)).find(Boolean) || "";
  }

  whyHtml(words) {
    return words ? `<div class="vm-switch-why" role="note"><i class="bi bi-info-circle" aria-hidden="true"></i> ${escapeHtml(this.t(words))}</div>` : "";
  }

  /** The system to start with: the image the dialog was opened for, also when no catalog entry stands for it. */
  withChosenImage() {
    const image = this.chosenImage, alias = image?.source?.alias || image?.names?.[0];
    if (!alias) return this.catalogItems[0];
    let found = this.catalogItems.find(item => item.id === image.catalogId && item.variantKey === image.variantKey) || this.catalogItems.find(item => item.source?.alias === alias);
    if (!found) this.catalogItems.unshift(found = { id: alias, variantKey: "image", name: alias, baseName: alias, description: image.description || "", icon: "bi-display", source: { type: "incus-remote", reference: `images:${alias}`, alias } });
    return found;
  }

  async _fetchCatalog() {
    try {
      const rpcFn = this.appClient?.callRpc || this.app?.appClient?.callRpc || window.appClient?.callRpc;
      if (rpcFn) {
        const client = this.appClient || this.app?.appClient || window.appClient;
        const items = await rpcFn.call(client, "MachinesComponentRpc.getCatalog", { runtimeType: "incus-vm" });
        if (Array.isArray(items) && items.length > 0) {
          this.catalogItems = [...items];
          this.withChosenImage();
          const currentSelected = this.getSelectedCatalogItem();
          if (!currentSelected) {
            this.selectCatalogItem(this.catalogItems[0]);
          }
          this.entered.redraw(this);
        }
      }
    } catch (err) {
      this.log?.debug?.(`Failed to fetch dynamic catalog: ${err.message}`);
    }
  }

  /** List what is plugged in, for the person to choose from. Nothing is ever filled in for them. */
  async findUsbDevices() {
    this.usb = { looking: true };
    this.entered.redraw(this);
    try {
      const client = this.appClient || this.app?.appClient || window.appClient;
      const ask = this.app?.rpc ? (...call) => this.app.rpc(...call) : (...call) => client.callRpc(...call);
      this.usb = { devices: await hostUsbDevices(ask) };
    } catch (error) {
      this.log?.warn?.("The USB devices could not be read", { code: error.code, error: error.message });
      this.usb = { failed: true };
    }
    if (this.container) this.entered.redraw(this);
  }

  usbHtml(chosen) {
    const { looking, failed, wrong, devices } = this.usb || {};
    const say = text => `<div class="vm-usb-found" role="status">${escapeHtml(this.t(text))}</div>`;
    if (looking) return say("Looking for USB devices…");
    if (failed) return say("The USB devices could not be read. Try again.");
    if (wrong) return say("A USB device is written as 046d:c52b. Correct it or leave it empty.");
    if (!devices) return "";
    if (!devices.length) return say("No USB device found. Plug it in, then look again.");
    return `<div class="vm-usb-found" role="group" aria-label="${escapeHtml(this.t("USB devices on this computer"))}">${devices.map(({ id, name }) => {
      const on = chosen.includes(id);
      return `<button type="button" class="machines-btn ${on ? "machines-btn-primary" : "machines-btn-secondary"} usb-pill" data-usb="${escapeHtml(id)}" aria-pressed="${on}"><span data-i18n-skip>${escapeHtml(name)}</span> <small>${escapeHtml(id)}</small></button>`;
    }).join("")}</div>`;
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

    // The suggested name follows the choice until the person types their own.
    const nameInput = this.container?.querySelector("#vm-name");
    const suggested = this.suggestedName;
    this.suggestedName = this.getDefaultVmName();
    if (nameInput?.value === suggested) nameInput.value = this.suggestedName;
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
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <!-- Wizard Tabs Header -->
        <div style="display:flex; background:var(--os-surface-2, #f1f5f9); padding:6px 20px; gap:6px; border-bottom:1px solid var(--machines-border); flex-shrink:0;">
          <button type="button" class="tab-btn ${this.activeTab === "general" ? "active" : ""}" data-tab="general" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "general" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "general" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-disc"></i> ${escapeHtml(this.t("1. OS & Catalog"))}
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "compute" ? "active" : ""}" data-tab="compute" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "compute" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "compute" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-cpu"></i> ${escapeHtml(this.t("2. Compute & Disks"))}
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "overlays" ? "active" : ""}" data-tab="overlays" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "overlays" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "overlays" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-hdd-network"></i> ${escapeHtml(this.t("3. Storage & Mounts"))}
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "peripherals" ? "active" : ""}" data-tab="peripherals" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "peripherals" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "peripherals" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <i class="bi bi-usb-symbol"></i> ${escapeHtml(this.t("4. USB & Security"))}
          </button>
        </div>

        <div class="machines-modal-body" data-scroll="body" style="padding:18px 24px; flex: 1 1 0; min-height: 0; overflow-y:auto;">
          <!-- TAB 1: GENERAL & OS CATALOG -->
          <div class="tab-content" style="display:${this.activeTab === "general" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div style="display:grid; grid-template-columns:1.2fr 1fr 1fr; gap:12px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Virtual Machine Name"))}</label>
                <input type="text" class="machines-form-input" id="vm-name" value="${escapeHtml(this.suggestedName ||= this.getDefaultVmName())}" />
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
                <select class="machines-form-select" id="vm-env">
                  ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""} data-i18n-skip>${escapeHtml(e.name)}</option>`).join("")}
                </select>
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Workload Stack"))}</label>
                <select class="machines-form-select" id="vm-workload">
                  ${filteredWorkloads.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === this.targetWorkloadId ? "selected" : ""} data-i18n-skip>${escapeHtml(w.name)}</option>`).join("")}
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
              <div data-scroll="catalog" style="max-height:280px; overflow-y:auto; padding:4px 2px; display:grid; grid-template-columns:repeat(2, 1fr); gap:10px;">
                ${displayedCatalog.map(item => {
                  const isSelected = item.id === this.selectedCatalogId && item.variantKey === this.selectedVariantKey;
                  const isGui = item.profile === "gui";
                  return `
                    <div class="os-catalog-card ${isSelected ? "active" : ""}" data-id="${escapeHtml(item.id)}" data-variant="${escapeHtml(item.variantKey)}" style="padding:10px; border:1px solid ${isSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:${isSelected ? "var(--machines-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; cursor:pointer; display:flex; flex-direction:column; justify-content:space-between; transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
                      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
                        <div style="display:flex; align-items:center; gap:8px;">
                          <i class="bi ${escapeHtml(item.icon || "bi-hdd-network")}" style="font-size:1.25rem; color:${isSelected ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"};"></i>
                          <div>
                            <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary); line-height:1.2;" data-i18n-skip>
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
                        <span><i class="bi bi-people me-1"></i>${escapeHtml(this.t("Shared Base"))}</span>
                        <span>${escapeHtml(this.t(item.requiresIso ? "ISO Boot" : "Instant CoW"))}</span>
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>

              <!-- Download note -->
              <div style="font-size:0.6875rem; color:var(--machines-muted); display:flex; align-items:center; gap:6px; margin-top:6px;">
                <i class="bi bi-lightning-charge" style="color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
                <span>${escapeHtml(this.t("An image that is not on this computer yet is downloaded first. That can be more than 1 GB for a system with a desktop."))}</span>
              </div>
            </div>

            <!-- Boot Source -->
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Boot Media Source"))}</label>
              <div style="display:flex; gap:12px;">
                <label style="font-size:0.8125rem; display:flex; align-items:center; gap:6px; cursor:pointer;">
                  <input type="radio" name="boot-src" value="image" ${this.bootSource === "image" ? "checked" : ""} ${selectedItem?.requiresIso ? "disabled" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                  ${escapeHtml(this.t("Pre-baked Cloud / OS Image"))}
                </label>
                <label style="font-size:0.8125rem; display:flex; align-items:center; gap:6px; cursor:pointer;">
                  <input type="radio" name="boot-src" value="iso" ${this.bootSource === "iso" ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                  ${escapeHtml(this.t("Custom Installer ISO Media"))}
                </label>
              </div>
              ${selectedItem?.requiresIso ? `
                <div style="font-size:0.75rem; color:var(--machines-primary, var(--os-accent, #6366f1)); background:var(--machines-accent-surface, rgba(99,102,241,0.08)); padding:8px 10px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-accent-border, rgba(99,102,241,0.2)); margin-top:6px;">
                  <i class="bi bi-info-circle me-1"></i> ${escapeHtml(this.t("{name} needs its installer image (ISO file), a virtual TPM 2.0 and Secure Boot.", { name: selectedItem.name }))}
                </div>
                ${this.whyHtml(this.missingFor(selectedItem))}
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
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(84px, 1fr)); gap:8px;">
                ${sizesWith([2, 4, 8, 16], this.selectedCpus).map(c => `
                  <button type="button" class="pill-btn cpu-pill ${this.selectedCpus === c ? "active" : ""}" aria-pressed="${this.selectedCpus === c}" data-cpus="${escapeHtml(c)}" style="padding:8px; border:1px solid ${this.selectedCpus === c ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedCpus === c ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.8125rem; cursor:pointer;">
                    ${escapeHtml(c === 1 ? this.t("1 core") : this.t("{count} cores", { count: c }))}
                  </button>
                `).join("")}
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Virtual RAM Memory"))}</label>
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(84px, 1fr)); gap:6px;">
                ${sizesWith(["1GiB", "2GiB", "4GiB", "8GiB", "16GiB"], this.selectedRam).map(r => `
                  <button type="button" class="pill-btn ram-pill ${this.selectedRam === r ? "active" : ""}" aria-pressed="${this.selectedRam === r}" data-ram="${escapeHtml(r)}" style="padding:8px 4px; border:1px solid ${this.selectedRam === r ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedRam === r ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.75rem; cursor:pointer;">
                    ${escapeHtml(r.replace("GiB", " GB").replace("MiB", " MB"))}
                  </button>
                `).join("")}
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Virtual Root NVMe Disk"))}</label>
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(84px, 1fr)); gap:8px;">
                ${sizesWith(["10GiB", "20GiB", "40GiB", "80GiB"], this.selectedDisk).map(d => `
                  <button type="button" class="pill-btn disk-pill ${this.selectedDisk === d ? "active" : ""}" aria-pressed="${this.selectedDisk === d}" data-disk="${escapeHtml(d)}" style="padding:8px; border:1px solid ${this.selectedDisk === d ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; background:${this.selectedDisk === d ? "var(--machines-accent-surface, var(--os-surface-2))" : "var(--os-surface-1)"}; color:var(--os-text-primary); border-radius:var(--os-radius-sm); font-weight:600; font-size:0.8125rem; cursor:pointer;">
                    ${escapeHtml(d.replace("GiB", " GB"))}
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
                ${this.whyHtml(this.why("graphics"))}
              </div>
              <input type="checkbox" id="vm-3d" ${this.why("graphics") ? "disabled" : this.enable3d ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); transform:scale(1.2);" />
            </div>
          </div>

          <!-- TAB 3: STORAGE & MOUNTS -->
          <div class="tab-content" style="display:${this.activeTab === "overlays" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <!-- What happens to the disk when the VM stops -->
            <div style="padding:12px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary); margin-bottom:6px;">
                ${escapeHtml(this.t("When the VM stops"))}
              </div>
              <div style="display:flex; flex-direction:column; gap:8px;">
                <label style="font-size:0.8125rem; display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
                  <input type="radio" name="vm-persist" value="persistent" ${!this.isThrowaway ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); margin-top:2px;" />
                  <div>
                    <strong>${escapeHtml(this.t("Keep its disk"))}</strong>
                    <div style="font-size:0.6875rem; color:var(--machines-muted);">${escapeHtml(this.t("Everything in the VM stays when it stops or this computer restarts."))}</div>
                  </div>
                </label>
                <label style="font-size:0.8125rem; display:flex; align-items:flex-start; gap:8px; cursor:pointer;">
                  <input type="radio" name="vm-persist" value="throwaway" ${this.isThrowaway ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1)); margin-top:2px;" />
                  <div>
                    <strong>${escapeHtml(this.t("Throwaway VM: delete it when it stops"))}</strong>
                    <div style="font-size:0.6875rem; color:var(--os-danger);">${escapeHtml(this.t("Stop, a shutdown inside the VM or a restart of this computer deletes the VM and everything in it. This can't be undone."))}</div>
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
              <label style="display:flex; align-items:center; gap:6px; margin-top:6px; font-size:0.75rem;"><input type="checkbox" id="vm-mount-read-only" checked /> ${escapeHtml(this.t("The machine can read the folder but not change it"))}</label>
              <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:4px;" data-i18n="Mounts a host folder into the guest with near-native virtio-fs file performance.">Mounts a host folder into the guest with near-native virtio-fs file performance.</div>
            </div>
          </div>

          <!-- TAB 4: PERIPHERALS, USB & SECURITY -->
          <div class="tab-content" style="display:${this.activeTab === "peripherals" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Host USB Passthrough (Vendor:Product ID)"))}</label>
                <button type="button" class="machines-btn machines-btn-ghost action-detect-usb" ${this.usb?.looking || this.why("usb") ? "disabled" : ""} style="padding:2px 8px; font-size:0.75rem; display:flex; align-items:center; gap:4px;">
                  <i class="bi bi-usb-plug"></i> <span data-i18n="Detect Host USB">Detect Host USB</span>
                </button>
              </div>
              <input type="text" class="machines-form-input" id="vm-usb" placeholder="046d:c52b" ${this.why("usb") ? "disabled" : ""} />
              ${this.whyHtml(this.why("usb"))}
              ${this.usbHtml(usbIds(this.container.querySelector("#vm-usb")?.value))}
              <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:3px;" data-i18n="Direct hardware USB passthrough into the virtual machine.">Direct hardware USB passthrough into the virtual machine.</div>
            </div>

            <!-- Its programs, from this computer -->
            <div class="machines-form-group">
              <span class="machines-form-label">${escapeHtml(this.t("Reaching its programs from this computer"))}</span>
              <small style="color:var(--machines-muted);">${escapeHtml(this.t("A virtual machine has its own network address. You see it on the machine's page once it runs, and this computer reaches its programs there."))}</small>
            </div>

            <!-- Security & Emulation -->
            <div style="display:flex; flex-direction:column; gap:10px; padding:12px; background:var(--os-surface-2, #f1f5f9); border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div style="font-size:0.8125rem; font-weight:700; color:var(--os-text-primary);">
                ${escapeHtml(this.t("Security & Emulation Capabilities"))}
              </div>
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-secureboot" ${this.why("secureboot") ? "disabled" : this.enableSecureBoot ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="UEFI SecureBoot Enabled">UEFI SecureBoot Enabled</span>
              </label>
              ${this.whyHtml(this.why("secureboot"))}
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-tpm" ${this.why("tpm") ? "disabled" : this.enableTpm ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="Virtual TPM 2.0 Emulation (vTPM / swtpm)">Virtual TPM 2.0 Emulation (vTPM / swtpm)</span>
              </label>
              ${this.whyHtml(this.why("tpm"))}
              <label style="font-size:0.8125rem; display:flex; align-items:center; gap:8px; cursor:pointer;">
                <input type="checkbox" id="vm-nesting" ${this.enableNesting ? "checked" : ""} style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" />
                <span data-i18n="Nested Virtualization (Run containers and VMs inside VM)">Nested Virtualization (Run containers and VMs inside VM)</span>
              </label>
            </div>
          </div>
        </div>

        <div class="machines-modal-footer" style="padding:12px 20px; border-top:1px solid var(--machines-border); display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="machines-btn machines-btn-ghost action-cancel">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit" ${this.missingFor(selectedItem) ? `disabled title="${escapeHtml(this.t(this.missingFor(selectedItem)))}"` : ""}>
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
        this.entered.redraw(this, { sameTab: false });
      });
    });

    // Catalog Filter Pills
    this.container.querySelectorAll(".catalog-filter-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.catalogFilter = btn.dataset.filter;
        this.entered.redraw(this);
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
          // Its hardware, boot source and security defaults are this choice's own; everything typed stays.
          this.entered.redraw(this, { forget: ["vm-3d", "vm-secureboot", "vm-tpm", "radio:boot-src"] });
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
        this.entered.redraw(this);
      });
    });
    this.container.querySelectorAll(".ram-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        this.selectedRam = pill.dataset.ram;
        this.entered.redraw(this);
      });
    });
    this.container.querySelectorAll(".disk-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        this.selectedDisk = pill.dataset.disk;
        this.entered.redraw(this);
      });
    });

    // Environment cascading
    const envSelect = this.container.querySelector("#vm-env");
    envSelect?.addEventListener("change", () => {
      this.targetEnvId = envSelect.value;
      const wlSelect = this.container.querySelector("#vm-workload");
      if (wlSelect) {
        const filtered = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);
        wlSelect.innerHTML = filtered.map(w => `<option value="${escapeHtml(w.id)}" data-i18n-skip>${escapeHtml(w.name)}</option>`).join("") +
          `<option value="__new__" data-i18n="+ Create New Workload...">+ Create New Workload...</option>`;
        this.targetWorkloadId = filtered[0]?.id || "";
      }
    });

    this.container.querySelector(".action-detect-usb")?.addEventListener("click", () => this.findUsbDevices());
    this.container.querySelectorAll(".usb-pill").forEach(pill => pill.addEventListener("click", () => {
      const input = this.container.querySelector("#vm-usb");
      const chosen = usbIds(input.value);
      input.value = (chosen.includes(pill.dataset.usb) ? chosen.filter(id => id !== pill.dataset.usb) : [...chosen, pill.dataset.usb]).join(", ");
      this.entered.redraw(this);
    }));

    // Submit Launch
    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#vm-name")?.value?.trim();
      if (!name) {
        sayInDialog(this, this.t("Enter a name."), this.container.querySelector("#vm-name"));
        return;
      }

      if (usbIds(this.container.querySelector("#vm-usb")?.value).some(id => !/^[0-9a-f]{4}:[0-9a-f]{4}$/u.test(id))) {
        this.activeTab = "peripherals";
        this.usb = { wrong: true };
        this.entered.redraw(this);
        this.container.querySelector("#vm-usb")?.focus();
        return;
      }

      const selectedItem = this.getSelectedCatalogItem();
      if (this.bootSource === "iso") {
        const isoPath = this.container.querySelector("#vm-iso-path")?.value?.trim();
        if (!isoPath) {
          sayInDialog(this, this.t("Choose the installer image (ISO file) this VM starts from."), this.container.querySelector("#vm-iso-path"));
          return;
        }
      }


      let workloadId = this.container.querySelector("#vm-workload")?.value;
      // No workload chosen: the create command makes "<name>-stack" and removes it again if creation fails.
      if (workloadId === "__new__") workloadId = undefined;

      // Collect mounts
      const mounts = [];
      const hostPath = this.container.querySelector("#vm-mount-host")?.value?.trim();
      const guestPath = this.container.querySelector("#vm-mount-guest")?.value?.trim();
      if (hostPath && guestPath) {
        mounts.push({ host: hostPath, container: guestPath, readOnly: this.container.querySelector("#vm-mount-read-only")?.checked !== false });
      }

      // Collect USB
      const usbDevices = usbIds(this.container.querySelector("#vm-usb")?.value).map(id => ({ vendorId: id.slice(0, 4), productId: id.slice(5) }));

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
        ephemeral: this.container.querySelector("input[name='vm-persist']:checked")?.value === "throwaway",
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
        start: true,
        asyncProvisioning: true
      };

      await workInDialog(this, submitBtn, this.t("Dispatching Provisioning..."), async () => {
        await this.app?.createComponent(vmSpec);
      });
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
