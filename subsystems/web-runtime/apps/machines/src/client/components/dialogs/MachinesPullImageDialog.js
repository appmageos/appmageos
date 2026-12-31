import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { EnteredFields } from "./EnteredFields.js";
import { sayInDialog, workInDialog } from "./DialogWork.js";


/**
 * MachinesPullImageDialog — choose an image and download it
 * Downloads images for app containers, system containers and VMs. A VM starts from an ISO file through New Virtual Machine.
 */
export class MachinesPullImageDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config.appClient || config.app?.appClient, config);
    this.app = config.app;
    this.container = config.container || null;
    this.entered = new EnteredFields();
    this.imageType = "container"; // "container" | "system-container" | "vm"
    this.sourceMode = "registry"; // "registry" | "custom"
    this.selectedPreset = "docker.io/library/alpine:latest";
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const presets = {
      container: [
        { id: "docker.io/library/alpine:latest", name: "Alpine Linux (Latest)", desc: "Ultra-lightweight busybox container (~5MB)", tag: "DockerHub" },
        { id: "docker.io/library/ubuntu:24.04", name: "Ubuntu 24.04 LTS (Noble)", desc: "Canonical enterprise LTS rootfs (~78MB)", tag: "DockerHub" },
        { id: "docker.io/library/debian:bookworm-slim", name: "Debian 12 Bookworm", desc: "Minimal Debian stable container (~75MB)", tag: "DockerHub" },
        { id: "docker.io/library/node:22-alpine", name: "Node.js 22 (Alpine)", desc: "V8 JavaScript runtime with npm/yarn (~50MB)", tag: "DockerHub" },
        { id: "docker.io/library/nginx:alpine", name: "Nginx HTTP Server", desc: "High-performance reverse proxy & web server (~23MB)", tag: "DockerHub" },
        { id: "docker.io/library/postgres:16-alpine", name: "PostgreSQL 16", desc: "Relational ACID database engine (~90MB)", tag: "DockerHub" },
        { id: "docker.io/library/redis:alpine", name: "Redis 7 In-Memory Store", desc: "Key-value cache & pubsub broker (~35MB)", tag: "DockerHub" }
      ],
      "system-container": [
        { id: "images:ubuntu/24.04", name: "Ubuntu 24.04 LTS (Noble)", desc: "Full init/systemd userspace OS container", tag: "System Container" },
        { id: "images:debian/12", name: "Debian 12 Bookworm", desc: "Complete systemd-based Debian OS container", tag: "System Container" },
        { id: "images:archlinux", name: "Arch Linux (Rolling)", desc: "Bleeding-edge Pacman system OS container", tag: "System Container" },
        { id: "images:alpine/3.24", name: "Alpine Linux 3.24", desc: "OpenRC system container with musl libc", tag: "System Container" },
        { id: "images:fedora/44", name: "Fedora 44", desc: "RPM-based workstation system OS container", tag: "System Container" }
      ],
      vm: [
        { id: "images:ubuntu/24.04/cloud", name: "Ubuntu 24.04 Cloud VM", desc: "KVM-ready Cloud-Init virtual machine image", tag: "Virtual Machine" },
        { id: "images:debian/12/cloud", name: "Debian 12 Cloud VM", desc: "Cloud-Init virtual machine image with ext4 root", tag: "Virtual Machine" },
        { id: "images:archlinux/cloud", name: "Arch Linux Cloud VM", desc: "Rolling release KVM virtual machine template", tag: "Virtual Machine" }
      ]
    };

    const currentPresets = presets[this.imageType] || [];

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(880px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display:flex; flex-direction:column;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-cloud-arrow-down" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("Pull Image"))}</span>
          </div>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div class="machines-modal-body" style="flex:1; overflow-y:auto; padding:18px 24px;">
          <!-- 1. Image Target Type Switcher -->
          <div style="margin-bottom:16px;">
            <label class="machines-form-label" style="margin-bottom:8px; display:block;" data-i18n="Target Runtime Type">Target Runtime Type</label>
            <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:8px;">
              <button type="button" class="machines-type-card img-type-btn ${this.imageType === "container" ? "active" : ""}" data-type="container" style="padding:10px 8px; text-align:center; border:1px solid ${this.imageType === "container" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; background:${this.imageType === "container" ? "var(--os-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; border-radius:var(--os-radius-sm); cursor:pointer;">
                <i class="bi bi-box-seam" style="font-size:1.25rem; color:${this.imageType === "container" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; display:block; margin-bottom:4px;"></i>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);" data-i18n="App Container">App Container</div>
              </button>

              <button type="button" class="machines-type-card img-type-btn ${this.imageType === "system-container" ? "active" : ""}" data-type="system-container" style="padding:10px 8px; text-align:center; border:1px solid ${this.imageType === "system-container" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; background:${this.imageType === "system-container" ? "var(--os-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; border-radius:var(--os-radius-sm); cursor:pointer;">
                <i class="bi bi-hdd-stack" style="font-size:1.25rem; color:${this.imageType === "system-container" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; display:block; margin-bottom:4px;"></i>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);" data-i18n="System Container">System Container</div>
              </button>

              <button type="button" class="machines-type-card img-type-btn ${this.imageType === "vm" ? "active" : ""}" data-type="vm" style="padding:10px 8px; text-align:center; border:1px solid ${this.imageType === "vm" ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; background:${this.imageType === "vm" ? "var(--os-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"}; border-radius:var(--os-radius-sm); cursor:pointer;">
                <i class="bi bi-display" style="font-size:1.25rem; color:${this.imageType === "vm" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; display:block; margin-bottom:4px;"></i>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);" data-i18n="Virtual Machine">Virtual Machine</div>
              </button>
            </div>
          </div>

          <!-- 2. Source Channel Tabs -->
          <div style="display:flex; border-bottom:1px solid var(--machines-border); margin-bottom:14px;">
            <button type="button" class="source-tab-btn ${this.sourceMode === "registry" ? "active" : ""}" data-mode="registry" style="padding:8px 12px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.sourceMode === "registry" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.sourceMode === "registry" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
              <i class="bi bi-stars me-1"></i> ${escapeHtml(this.t("Official Presets"))}
            </button>
            <button type="button" class="source-tab-btn ${this.sourceMode === "custom" ? "active" : ""}" data-mode="custom" style="padding:8px 12px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.sourceMode === "custom" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.sourceMode === "custom" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
              <i class="bi bi-link-45deg me-1"></i> ${escapeHtml(this.t("Custom URI / Registry"))}
            </button>
          </div>

          <!-- 3. Source Channel Content -->
          ${this.sourceMode === "registry" ? `
            <div style="display:flex; flex-direction:column; gap:6px; max-height:220px; overflow-y:auto; padding-inline-end:4px;">
              ${currentPresets.map(p => `
                <div class="preset-card ${this.selectedPreset === p.id ? "selected" : ""}" data-id="${escapeHtml(p.id)}" style="display:flex; align-items:center; justify-content:space-between; padding:10px 12px; border-radius:var(--os-radius-sm); border:1px solid ${this.selectedPreset === p.id ? "var(--os-accent, #6366f1)" : "var(--machines-border)"}; background:${this.selectedPreset === p.id ? "var(--os-accent-surface, rgba(99,102,241,0.06))" : "var(--os-surface-1)"}; cursor:pointer;">
                  <div>
                    <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(p.name)}</div>
                    <div style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(this.t(p.desc))}</div>
                  </div>
                  <span style="font-size:0.6875rem; background:var(--os-surface-2); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted);">${escapeHtml(p.tag)}</span>
                </div>
              `).join("")}
            </div>
          ` : this.sourceMode === "custom" ? `
            <div class="machines-form-group">
              <label class="machines-form-label" data-i18n="Registry URI / Image Reference">Registry URI / Image Reference</label>
              <input type="text" class="machines-form-input" id="custom-image-ref" placeholder="${this.imageType === "container" ? "quay.io/keycloak/keycloak:latest" : "images:ubuntu/24.04"}" value="${escapeHtml(this.selectedPreset)}" />
              <div style="font-size:0.75rem; color:var(--machines-muted); margin-top:4px;">
                ${escapeHtml(this.t(this.imageType === "container" ? "The full name of an image with its registry, for example quay.io/keycloak/keycloak." : "The name of an image on images.linuxcontainers.org, for example debian/12."))}
              </div>
            </div>
          ` : ""}
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit-pull">
            <i class="bi bi-cloud-arrow-down"></i> <span>${escapeHtml(this.t("Pull Image"))}</span>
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

    // Image Type switch
    this.container.querySelectorAll(".img-type-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.imageType = btn.dataset.type;
        if (this.imageType === "container") this.selectedPreset = "docker.io/library/alpine:latest";
        else if (this.imageType === "system-container") this.selectedPreset = "images:ubuntu/24.04";
        else this.selectedPreset = "images:ubuntu/24.04/cloud";
        this.entered.redraw(this);
      });
    });

    // Source Mode switch
    this.container.querySelectorAll(".source-tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.sourceMode = btn.dataset.mode;
        this.entered.redraw(this);
      });
    });

    // Preset selection
    this.container.querySelectorAll(".preset-card").forEach(card => {
      card.addEventListener("click", () => {
        this.selectedPreset = card.dataset.id;
        this.entered.redraw(this);
      });
    });

    // Submit Pull
    const submitBtn = this.container.querySelector(".action-submit-pull");
    submitBtn?.addEventListener("click", async () => {
      const ref = this.sourceMode === "registry" ? this.selectedPreset : this.container.querySelector("#custom-image-ref")?.value?.trim();
      if (!ref) return void sayInDialog(this, this.t("Enter the image to download."), this.container.querySelector("#custom-image-ref"));


      await workInDialog(this, submitBtn, this.t("Processing..."), async () => {
        await this.app?.pullImage?.({
          reference: ref,
          type: this.imageType
        });
      });
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
