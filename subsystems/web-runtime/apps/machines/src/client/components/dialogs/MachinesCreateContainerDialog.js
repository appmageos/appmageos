import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { EnteredFields } from "./EnteredFields.js";
import { opensComputer, sayInDialog, workInDialog } from "./DialogWork.js";


/**
 * MachinesCreateContainerDialog — Application Container Wizard (Podman OCI)
 * Exclusively configures Podman OCI microservices with ports, volume mounts,
 * environment variables, and device passthrough.
 */
export class MachinesCreateContainerDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.entered = new EnteredFields();
    this.environments = config.environments || [];
    this.workloads = config.workloads || [];

    this.activeTab = "basic"; // "basic" | "ports" | "mounts" | "env"
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.targetWorkloadId = config.defaultWorkloadId || "";

    this.selectedPreset = config.image?.source?.reference || config.image?.names?.[0] || "docker.io/library/nginx:alpine";
    this.selectedCpus = 2;
    this.selectedRam = "2GiB";

    if (!this.targetWorkloadId) {
      const envWls = this.workloads.filter(w => w.environmentId === this.targetEnvId);
      this.targetWorkloadId = envWls[0]?.id || "";
    }
  }

  getDefaultName() {
    return `app-cnt-${Math.random().toString(36).slice(2, 6)}`;
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const filteredWorkloads = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);

    const presets = [
      { name: "Nginx", tag: "docker.io/library/nginx:alpine", icon: "bi-globe" },
      { name: "PostgreSQL 16", tag: "docker.io/library/postgres:16-alpine", icon: "bi-database" },
      { name: "Redis 7", tag: "docker.io/library/redis:7-alpine", icon: "bi-lightning-charge" },
      { name: "Node.js 22", tag: "docker.io/library/node:22-alpine", icon: "bi-filetype-js" },
      { name: "Python 3.12", tag: "docker.io/library/python:3.12-slim", icon: "bi-filetype-py" },
      { name: "Alpine Linux", tag: "docker.io/library/alpine:latest", icon: "bi-box" }
    ];

    this.container.innerHTML = `
      <div class="machines-modal" style="width: 900px; height: 620px; max-width: calc(100% - 40px); max-height: calc(100% - 36px); display:flex; flex-direction:column; overflow:hidden;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-box" style="color:var(--machines-primary, var(--os-accent, #6366f1)); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New App Container"))}</span>
          </div>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <!-- Wizard Tabs Header -->
        <div style="display:flex; background:var(--os-surface-2, #f1f5f9); padding:6px 20px; gap:6px; border-bottom:1px solid var(--machines-border); flex-shrink:0;">
          <button type="button" class="tab-btn ${this.activeTab === "basic" ? "active" : ""}" data-tab="basic" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "basic" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "basic" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer;">
            1. Image & Basic
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "ports" ? "active" : ""}" data-tab="ports" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "ports" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "ports" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer;">
            2. Ports & Network
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "mounts" ? "active" : ""}" data-tab="mounts" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "mounts" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "mounts" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer;">
            3. Mounts & Storage
          </button>
          <button type="button" class="tab-btn ${this.activeTab === "env" ? "active" : ""}" data-tab="env" style="flex:1; padding:8px 12px; border:none; background:${this.activeTab === "env" ? "var(--os-surface-1, #ffffff)" : "transparent"}; color:${this.activeTab === "env" ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-muted)"}; font-size:0.8125rem; font-weight:600; border-radius:var(--os-radius-sm); cursor:pointer;">
            4. Env & Command
          </button>
        </div>

        <div class="machines-modal-body" data-scroll="body" style="padding:18px 24px; flex: 1 1 0; min-height: 0; overflow-y:auto;">
          <!-- TAB 1: BASIC & IMAGE -->
          <div class="tab-content" style="display:${this.activeTab === "basic" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Container Name"))}</label>
              <input type="text" class="machines-form-input" id="cnt-name" value="${escapeHtml(this.suggestedName ||= this.getDefaultName())}" />
            </div>

            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
                <select class="machines-form-select" id="cnt-env">
                  ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""} data-i18n-skip>${escapeHtml(e.name)}</option>`).join("")}
                </select>
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Workload Stack"))}</label>
                <select class="machines-form-select" id="cnt-workload">
                  ${filteredWorkloads.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === this.targetWorkloadId ? "selected" : ""} data-i18n-skip>${escapeHtml(w.name)}</option>`).join("")}
                  <option value="__new__" data-i18n="+ Create New Workload...">+ Create New Workload...</option>
                </select>
              </div>
            </div>

            <!-- Image presets -->
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Curated OCI Image Presets"))}</label>
              <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px;">
                ${presets.map(p => `
                  <div class="img-card ${this.selectedPreset === p.tag ? "active" : ""}" data-tag="${p.tag}" style="padding:10px 8px; text-align:center; cursor:pointer; border:1px solid ${this.selectedPreset === p.tag ? "var(--machines-primary, var(--os-accent, #6366f1))" : "var(--machines-border)"}; border-radius:var(--os-radius-sm); background:${this.selectedPreset === p.tag ? "var(--machines-accent-surface, rgba(99,102,241,0.08))" : "var(--os-surface-1)"};">
                    <i class="bi ${p.icon}" style="font-size:1.25rem; color:var(--machines-primary, var(--os-accent, #6366f1));"></i>
                    <div style="font-size:0.75rem; font-weight:600; margin-top:4px;" data-i18n-skip>${p.name}</div>
                  </div>
                `).join("")}
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Custom OCI Image Reference"))}</label>
              <input type="text" class="machines-form-input" id="cnt-image" value="${escapeHtml(this.selectedPreset)}" placeholder="e.g. docker.io/library/postgres:16-alpine or nginx:alpine" />
              <small style="color:var(--machines-muted);">${escapeHtml(this.t("An image that is not on this computer yet is downloaded first."))}</small>
            </div>
          </div>

          <!-- TAB 2: PORTS & NETWORK -->
          <div class="tab-content" style="display:${this.activeTab === "ports" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Port Mappings (Host -> Container)"))}</label>
                <button type="button" class="machines-btn machines-btn-ghost action-add-port" style="padding:2px 8px; font-size:0.75rem;">
                  <i class="bi bi-plus"></i> ${escapeHtml(this.t("Add Port"))}
                </button>
              </div>
              <div id="ports-list" data-keep="ports" style="display:flex; flex-direction:column; gap:6px;">
                <div class="port-row" style="display:flex; gap:8px; align-items:center;">
                  <input type="number" class="machines-form-input port-host" placeholder="Host Port (8080)" data-i18n-placeholder="Host Port (8080)" style="flex:1;" />
                  <span style="color:var(--machines-muted); font-size:0.875rem;">→</span>
                  <input type="number" class="machines-form-input port-container" placeholder="Container Port (80)" data-i18n-placeholder="Container Port (80)" style="flex:1;" />
                  <select class="machines-form-select port-proto" style="width:80px;">
                    <option value="tcp" selected data-i18n="TCP">TCP</option>
                    <option value="udp" data-i18n="UDP">UDP</option>
                  </select>
                  ${this.openPortHtml()}
                </div>
              </div>
              <small style="color:var(--machines-muted);">${escapeHtml(this.t("Only this computer reaches a port, unless you open it to the network."))}</small>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Networking Mode"))}</label>
              <select class="machines-form-select" id="cnt-netmode">
                <option value="bridge" selected data-i18n="Isolated Bridge Network (Recommended)">Isolated Bridge Network (Recommended)</option>
                <option value="host" data-i18n="Host Network (Direct Host Binding)">Host Network (Direct Host Binding)</option>
              </select>
            </div>
          </div>

          <!-- TAB 3: MOUNTS & STORAGE -->
          <div class="tab-content" style="display:${this.activeTab === "mounts" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Volume Mounts (Host Directory -> Container)"))}</label>
                <button type="button" class="machines-btn machines-btn-ghost action-add-mount" style="padding:2px 8px; font-size:0.75rem;">
                  <i class="bi bi-plus"></i> ${escapeHtml(this.t("Add Mount"))}
                </button>
              </div>
              <div id="mounts-list" data-keep="mounts" style="display:flex; flex-direction:column; gap:6px;"></div>
            </div>
          </div>

          <!-- TAB 4: ENVIRONMENT & COMMAND -->
          <div class="tab-content" style="display:${this.activeTab === "env" ? "flex" : "none"}; flex-direction:column; gap:14px;">
            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Environment Variables (KEY=VALUE)"))}</label>
              <textarea class="machines-form-input" id="cnt-envvars" rows="3" placeholder="NODE_ENV=production&#10;PORT=8080&#10;DEBUG=true" data-i18n-placeholder="NODE_ENV=production&#10;PORT=8080&#10;DEBUG=true" style="font-family:var(--os-font-mono, monospace); font-size:0.8125rem;"></textarea>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Startup Command / Entrypoint (Optional)"))}</label>
              <input type="text" class="machines-form-input" id="cnt-cmd" placeholder="e.g. npm start or /usr/bin/supervisord" data-i18n-placeholder="e.g. npm start or /usr/bin/supervisord" />
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Device Passthrough (e.g. Serial /dev/ttyUSB0)"))}</label>
              <input type="text" class="machines-form-input" id="cnt-device" placeholder="/dev/ttyUSB0" />
            </div>
          </div>
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-play-fill"></i> <span>${escapeHtml(this.t("Launch Container"))}</span>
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

    // Tab switcher
    this.container.querySelectorAll(".tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab;
        this.entered.redraw(this, { sameTab: false });
      });
    });

    // Image preset click
    this.container.querySelectorAll(".img-card").forEach(card => {
      card.addEventListener("click", () => {
        this.selectedPreset = card.dataset.tag;
        const imgInput = this.container.querySelector("#cnt-image");
        if (imgInput) imgInput.value = this.selectedPreset;
        this.entered.redraw(this);
      });
    });

    // Environment change -> dynamic workload cascading
    const envSelect = this.container.querySelector("#cnt-env");
    envSelect?.addEventListener("change", () => {
      this.targetEnvId = envSelect.value;
      const wlSelect = this.container.querySelector("#cnt-workload");
      if (wlSelect) {
        const filtered = this.workloads.filter(w => !this.targetEnvId || w.environmentId === this.targetEnvId);
        wlSelect.innerHTML = filtered.map(w => `<option value="${escapeHtml(w.id)}" data-i18n-skip>${escapeHtml(w.name)}</option>`).join("") +
          `<option value="__new__" data-i18n="+ Create New Workload...">+ Create New Workload...</option>`;
        this.targetWorkloadId = filtered[0]?.id || "";
      }
    });

    // Add Port Row
    this.container.querySelector(".action-add-port")?.addEventListener("click", () => {
      const list = this.container.querySelector("#ports-list");
      if (!list) return;
      const row = document.createElement("div");
      row.className = "port-row";
      row.style.cssText = "display:flex; gap:8px; align-items:center;";
      row.innerHTML = `
        <input type="number" class="machines-form-input port-host" placeholder="Host Port" data-i18n-placeholder="Host Port" style="flex:1;" />
        <span style="color:var(--machines-muted); font-size:0.875rem;">→</span>
        <input type="number" class="machines-form-input port-container" placeholder="Container Port" data-i18n-placeholder="Container Port" style="flex:1;" />
        <select class="machines-form-select port-proto" style="width:80px;">
          <option value="tcp" data-i18n="TCP">TCP</option>
          <option value="udp" data-i18n="UDP">UDP</option>
        </select>
        ${this.openPortHtml()}
        <button aria-label="Delete" data-i18n-aria-label="Delete" type="button" class="machines-mini-btn action-del-row" style="width:24px; height:24px;">
          <i class="bi bi-trash" style="font-size:0.75rem;"></i>
        </button>
      `;
      row.querySelector(".action-del-row")?.addEventListener("click", () => row.remove());
      list.appendChild(row);
    });

    // Add Mount Row
    this.container.querySelector(".action-add-mount")?.addEventListener("click", () => {
      const list = this.container.querySelector("#mounts-list");
      if (!list) return;
      const row = document.createElement("div");
      row.className = "mount-row";
      row.style.cssText = "display:flex; gap:8px; align-items:center;";
      row.innerHTML = `
        <input type="text" class="machines-form-input mount-host" placeholder="Host Path" data-i18n-placeholder="Host Path" style="flex:1;" />
        <span style="color:var(--machines-muted); font-size:0.875rem;">→</span>
        <input type="text" class="machines-form-input mount-container" placeholder="Container Path" data-i18n-placeholder="Container Path" style="flex:1;" />
        <label style="display:flex; align-items:center; gap:4px; font-size:0.75rem; color:var(--machines-muted); cursor:pointer;">
          <input type="checkbox" class="mount-ro" checked style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" /> ${escapeHtml(this.t("Read Only"))}
        </label>
        <button aria-label="Delete" data-i18n-aria-label="Delete" type="button" class="machines-mini-btn action-del-row" style="width:24px; height:24px;">
          <i class="bi bi-trash" style="font-size:0.75rem;"></i>
        </button>
      `;
      row.querySelector(".action-del-row")?.addEventListener("click", () => row.remove());
      list.appendChild(row);
    });

    // Submit Launch
    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#cnt-name")?.value?.trim();
      const image = this.container.querySelector("#cnt-image")?.value?.trim();
      if (!name) return void sayInDialog(this, this.t("Enter a name."), this.container.querySelector("#cnt-name"));
      if (!image) return void sayInDialog(this, this.t("Enter the image to start, for example docker.io/library/nginx."), this.container.querySelector("#cnt-image"));


      let workloadId = this.container.querySelector("#cnt-workload")?.value;
      // No workload chosen: the create command makes "<name>-stack" and removes it again if creation fails.
      if (workloadId === "__new__") workloadId = undefined;

      // Collect ports
      const ports = [];
      this.container.querySelectorAll(".port-row").forEach(row => {
        const h = row.querySelector(".port-host")?.value?.trim();
        const c = row.querySelector(".port-container")?.value?.trim();
        const p = row.querySelector(".port-proto")?.value || "tcp";
        if (h && c) ports.push({ host: parseInt(h, 10), container: parseInt(c, 10), protocol: p, ...(row.querySelector(".port-open")?.checked === true ? { openToNetwork: true } : {}) });
      });

      // Collect mounts
      const mounts = [];
      this.container.querySelectorAll(".mount-row").forEach(row => {
        const h = row.querySelector(".mount-host")?.value?.trim();
        const c = row.querySelector(".mount-container")?.value?.trim();
        const ro = row.querySelector(".mount-ro")?.checked !== false;
        if (h && c) mounts.push({ host: h, container: c, readOnly: ro });
      });

      // Collect env vars
      const envVars = {};
      const envRaw = this.container.querySelector("#cnt-envvars")?.value || "";
      for (const line of envRaw.split("\n")) {
        const idx = line.indexOf("=");
        if (idx > 0) {
          const k = line.substring(0, idx).trim();
          const v = line.substring(idx + 1).trim();
          if (k) envVars[k] = v;
        }
      }

      // Devices
      const devices = [];
      const devPath = this.container.querySelector("#cnt-device")?.value?.trim();
      if (devPath) devices.push({ path: devPath });

      const command = this.container.querySelector("#cnt-cmd")?.value?.trim() || undefined;
      const netMode = this.container.querySelector("#cnt-netmode")?.value || "bridge";

      const spec = {
        name,
        environmentId: this.targetEnvId,
        workloadId,
        runtimeType: "podman-container",
        source: {
          type: "oci",
          reference: image
        },
        ports,
        mounts,
        devices,
        environmentVariables: envVars,
        command,
        networkMode: netMode,
        hardware: {
          cpu: { cores: this.selectedCpus },
          memory: { sizeString: this.selectedRam }
        },
        start: true,
        asyncProvisioning: true
      };

      const opens = opensComputer(spec, (text, values) => this.t(text, values));
      if (opens.length && await this.app.confirmDestructive([...opens, this.t("Go on only if you trust the image {name}.", { name: image })].join("\n\n"),
        { title: "Open this computer to the container?", confirmLabel: "Allow and launch" }) !== true) return;

      await workInDialog(this, submitBtn, this.t("Launching..."), async () => {
        await this.app?.createComponent(spec);
      });
    });
  }

  openPortHtml() {
    return `<label style="display:flex; align-items:center; gap:4px; font-size:0.75rem; color:var(--machines-muted); cursor:pointer;">
      <input type="checkbox" class="port-open" style="accent-color:var(--machines-primary, var(--os-accent, #6366f1));" /> ${escapeHtml(this.t("Open to the network"))}
    </label>`;
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
