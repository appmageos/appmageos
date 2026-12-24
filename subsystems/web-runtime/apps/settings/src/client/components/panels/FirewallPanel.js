import { escapeHtml } from "@appmage/app-sdk";
export default class FirewallPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("FirewallPanel") : (window.Logger ? new window.Logger("FirewallPanel") : console));
  }

  static id = "firewall";
  static label = "Firewall";
  static icon = "bi bi-shield-shaded";
  static position = 125;
  static adminOnly = true;
  static immediate = false;

  constructor() {
    this.policy = null;
    this.shell = null;
    this.customRules = [];
    this.isCustomWorkloads = false;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    if (!this.policy) {
      try {
        this.policy = await shell.rpc("FirewallRpc.getPolicy") || {};
      } catch (err) {
        this.log.warn("Failed to fetch firewall policy:", err);
        this.policy = { enabled: true, workloads: [], supernet: {}, customRules: [] };
      }
      this.customRules = Array.isArray(this.policy.customRules) ? [...this.policy.customRules] : [];
    }

    if (!this.remoteLogin) {
      try {
        this.remoteLogin = await shell.rpc("FirewallRpc.getRemoteLogin") || { available: false };
      } catch (err) {
        this.log.warn("Failed to read remote login state:", err);
        this.remoteLogin = { available: false };
      }
    }
    const remote = this.remoteLogin;

    const pol = this.policy;
    const isEnabled = pol.enabled !== false;
    const workloads = pol.workloads || [];

    // Determine if workload isolation has custom non-default rules
    const hasCustomWorkloadRules = workloads.some(w => w.hostAccess === false || w.lanAccess === false || w.internetAccess === false);
    if (hasCustomWorkloadRules) {
      this.isCustomWorkloads = true;
    }

    const defaultZones = [
      { zone: "container", name: "Container Workloads", desc: "Isolated app containers and microservices", icon: "bi-box-seam", interfaces: ["podman0", "cni0"] },
      { zone: "incus", name: "System Containers", desc: "Lightweight isolated operating system environments", icon: "bi-hdd-network", interfaces: ["incusbr0"] },
      { zone: "virtual-machine", name: "Virtual Machines", desc: "Isolated virtualized guest operating systems", icon: "bi-display", interfaces: ["virbr0"] },
      { zone: "android", name: "Android Box", desc: "Mobile apps and Android environment", icon: "bi-android2", interfaces: ["waydroid0"] }
    ];

    container.innerHTML = `
      <style>
        .fw-toggle-group {
          display: inline-flex;
          background: var(--os-surface-3, var(--bs-tertiary-bg));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-sm);
          padding: 2px;
          gap: 2px;
        }
        .fw-toggle-btn {
          border: 0;
          background: transparent;
          color: var(--os-text-secondary, var(--bs-secondary-color));
          font-size: var(--os-text-xs, 12px);
          font-weight: var(--os-button-weight);
          padding: 4px 10px;
          border-radius: var(--os-button-radius);
          cursor: pointer;
          transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .fw-toggle-btn:hover {
          color: var(--os-text-primary, var(--bs-body-color));
        }
        .fw-toggle-btn.active.allow {
          background: var(--bs-success, #198754);
          color: var(--os-on-color);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
        .fw-toggle-btn.active.block {
          background: var(--bs-danger, #dc3545);
          color: var(--os-on-color);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
        .fw-toggle-btn.active.primary {
          background: var(--os-accent, var(--bs-primary));
          color: var(--bs-primary-contrast, #ffffff);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
      </style>

      <section class="settings-device-panel" data-testid="firewall-settings-panel">
        <!-- Header with Master Toggle matching Antivirus UI -->
        <header class="settings-device-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div>
            <h2 data-i18n="Firewall & Network Protection" style="margin:0; font-size:var(--os-text-xl, 20px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${shell.t("Firewall & Network Protection")}
            </h2>
            <p data-i18n="Protect your device with network traffic filtering, custom port access rules, and secure mesh networking." style="margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              ${shell.t("Protect your device with network traffic filtering, custom port access rules, and secure mesh networking.")}
            </p>
          </div>
          <div style="display:flex; align-items:center; gap:12px;">
            <span class="badge ${isEnabled ? "bg-success" : "bg-secondary"}" id="fw-status-badge" style="font-size:var(--os-text-xs, 12px); padding:6px 10px;" data-i18n="${isEnabled ? "Active" : "Disabled"}">
              ${isEnabled ? shell.t("Active") : shell.t("Disabled")}
            </span>
            <div class="fw-toggle-group" id="fw-master-toggle-group">
              <button type="button" class="fw-toggle-btn ${isEnabled ? "active primary" : ""}" data-val="true" data-i18n="Active">${shell.t("Active")}</button>
              <button type="button" class="fw-toggle-btn ${!isEnabled ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>
        </header>

        <!-- Remote login (OpenSSH server): off by default on release images -->
        ${remote.available ? `
        <div class="settings-group glass" data-testid="firewall-remote-login" style="padding:22px; border-radius:var(--os-radius-md); margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:16px;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-terminal-fill text-warning"></i> <span data-i18n="Remote Login (SSH)">${shell.t("Remote Login (SSH)")}</span>
                <span class="badge ${remote.active ? "bg-warning text-dark" : "bg-secondary"}" style="font-size:var(--os-text-xs, 11px);" data-i18n="${remote.active ? "Listening" : "Off"}">${remote.active ? shell.t("Listening") : shell.t("Off")}</span>
              </h3>
              <p data-i18n="Let accounts on this computer sign in from another device on the network with SSH. Leave this off unless you need it." style="margin:4px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
                ${shell.t("Let accounts on this computer sign in from another device on the network with SSH. Leave this off unless you need it.")}
              </p>
            </div>
            <div class="fw-toggle-group" id="fw-remote-login-toggle-group">
              <button type="button" class="fw-toggle-btn ${remote.enabled ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="fw-toggle-btn ${!remote.enabled ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>
        </div>` : ""}

        <!-- 1. Custom Port & Application Rules (First) -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-filter-circle-fill text-warning"></i> <span data-i18n="Custom Port & Application Rules">${shell.t("Custom Port & Application Rules")}</span>
              </h3>
              <span data-i18n="Other devices on the network can't connect to a port unless a rule here allows it. You can also stop an app from using the Internet." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:4px;">
                ${shell.t("Other devices on the network can't connect to a port unless a rule here allows it. You can also stop an app from using the Internet.")}
              </span>
            </div>

            <button type="button" class="settings-btn settings-btn-primary" id="btn-add-custom-rule" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-sm, 13px); height:34px; padding:0 14px;">
              <i class="bi bi-plus-lg"></i> <span data-i18n="Add Filter Rule">${shell.t("Add Filter Rule")}</span>
            </button>
          </div>

          <div id="fw-custom-rules-container" style="display:flex; flex-direction:column; gap:10px;"></div>
        </div>

        <!-- 3. Workload Zone Isolation Matrix (In the end - Simple Enabled default with Customize expand) -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-shield-lock-fill text-primary"></i> <span data-i18n="Workload Zone Isolation">${shell.t("Workload Zone Isolation")}</span>
              </h3>
              <span data-i18n="Control network access permissions between system workloads, local network devices, and the Internet." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:4px;">
                ${shell.t("Control network access permissions between system workloads, local network devices, and the Internet.")}
              </span>
            </div>

            <!-- Mode Selector: Enabled (Default) vs Customize -->
            <div class="fw-toggle-group" id="fw-workloads-mode-toggle">
              <button type="button" class="fw-toggle-btn ${!this.isCustomWorkloads ? "active allow" : ""}" id="btn-workloads-mode-default" data-val="default" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="fw-toggle-btn ${this.isCustomWorkloads ? "active primary" : ""}" id="btn-workloads-mode-custom" data-val="custom" data-i18n="Customize">${shell.t("Customize")}</button>
            </div>
          </div>

          <!-- Dynamic Container: Clean summary if Enabled / Expanded matrix if Customize -->
          <div id="fw-workload-content-area">
            ${this.renderWorkloadContent(shell, defaultZones, workloads)}
          </div>
        </div>
      </section>
    `;

    this.renderRulesList(shell, container);
  }

  renderWorkloadContent(shell, defaultZones, workloads) {
    if (!this.isCustomWorkloads) {
      return `
        <div style="padding:16px 18px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="width:42px; height:42px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(25,135,84,0.12)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.571); color:var(--bs-success, #198754);">
              <i class="bi bi-shield-check"></i>
            </div>
            <div>
              <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Standard Workload Isolation Active">
                ${shell.t("Standard Workload Isolation Active")}
              </strong>
              <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px); display:block; margin-top:2px;" data-i18n="Containers, virtual machines and the Android subsystem operate with standard secure intercommunication.">
                ${shell.t("Containers, virtual machines and the Android subsystem operate with standard secure intercommunication.")}
              </small>
            </div>
          </div>

          <button type="button" class="settings-btn" id="btn-workloads-customize-link" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs, 12px); padding:6px 12px; height:32px;">
            <i class="bi bi-sliders"></i> <span data-i18n="Customize Isolation Matrix">${shell.t("Customize Isolation Matrix")}</span>
          </button>
        </div>
      `;
    }

    return `
      <div style="display:flex; flex-direction:column; gap:10px;">
        <div style="display:grid; grid-template-columns:2.5fr 1fr 1fr 1fr; gap:12px; padding:8px 14px; font-size:var(--os-text-xs, 12px); font-weight:700; text-transform:uppercase; color:var(--os-text-secondary, var(--bs-secondary-color)); border-bottom:1px solid var(--os-border-color, var(--bs-border-color));">
          <span data-i18n="Zone / Subsystem">${shell.t("Zone / Subsystem")}</span>
          <span style="text-align:center;" data-i18n="Host Access">${shell.t("Host Access")}</span>
          <span style="text-align:center;" data-i18n="LAN Access">${shell.t("LAN Access")}</span>
          <span style="text-align:center;" data-i18n="Internet Access">${shell.t("Internet Access")}</span>
        </div>

        ${defaultZones.map(def => {
          const rule = workloads.find(w => w.zone === def.zone) || { hostAccess: true, lanAccess: true, internetAccess: true };
          const hostOk = rule.hostAccess !== false;
          const lanOk = rule.lanAccess !== false;
          const inetOk = rule.internetAccess !== false;

          return `
            <div style="display:grid; grid-template-columns:2.5fr 1fr 1fr 1fr; gap:12px; align-items:center; padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color, transparent);">
              <div style="display:flex; align-items:center; gap:12px;">
                <div style="width:40px; height:40px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.06)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.429); color:var(--os-accent, var(--bs-primary));">
                  <i class="bi ${def.icon}"></i>
                </div>
                <div>
                  <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="${def.name}">${shell.t(def.name)}</strong>
                  <small style="display:block; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px); margin-top:2px;" data-i18n="${def.desc}">
                    ${shell.t(def.desc)}
                  </small>
                </div>
              </div>

              <!-- Host Access -->
              <div style="display:flex; justify-content:center;">
                <div class="fw-toggle-group fw-zone-toggle-group" data-zone="${def.zone}" data-field="hostAccess">
                  <button type="button" class="fw-toggle-btn ${hostOk ? "active allow" : ""}" data-val="true" data-i18n="Allow">
                    <i class="bi bi-check-lg"></i> <span data-i18n="Allow">${shell.t("Allow")}</span>
                  </button>
                  <button type="button" class="fw-toggle-btn ${!hostOk ? "active block" : ""}" data-val="false" data-i18n="Block">
                    <i class="bi bi-x-lg"></i> <span data-i18n="Block">${shell.t("Block")}</span>
                  </button>
                </div>
              </div>

              <!-- LAN Access -->
              <div style="display:flex; justify-content:center;">
                <div class="fw-toggle-group fw-zone-toggle-group" data-zone="${def.zone}" data-field="lanAccess">
                  <button type="button" class="fw-toggle-btn ${lanOk ? "active allow" : ""}" data-val="true" data-i18n="Allow">
                    <i class="bi bi-check-lg"></i> <span data-i18n="Allow">${shell.t("Allow")}</span>
                  </button>
                  <button type="button" class="fw-toggle-btn ${!lanOk ? "active block" : ""}" data-val="false" data-i18n="Block">
                    <i class="bi bi-x-lg"></i> <span data-i18n="Block">${shell.t("Block")}</span>
                  </button>
                </div>
              </div>

              <!-- Internet Access -->
              <div style="display:flex; justify-content:center;">
                <div class="fw-toggle-group fw-zone-toggle-group" data-zone="${def.zone}" data-field="internetAccess">
                  <button type="button" class="fw-toggle-btn ${inetOk ? "active allow" : ""}" data-val="true" data-i18n="Allow">
                    <i class="bi bi-check-lg"></i> <span data-i18n="Allow">${shell.t("Allow")}</span>
                  </button>
                  <button type="button" class="fw-toggle-btn ${!inetOk ? "active block" : ""}" data-val="false" data-i18n="Block">
                    <i class="bi bi-x-lg"></i> <span data-i18n="Block">${shell.t("Block")}</span>
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join("")}

        <div style="display:flex; justify-content:flex-end; padding-top:6px;">
          <button type="button" class="settings-btn" id="btn-workloads-reset-default" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs, 12px); padding:6px 12px; height:32px;">
            <i class="bi bi-arrow-counterclockwise"></i> <span data-i18n="Reset to Standard">${shell.t("Reset to Standard")}</span>
          </button>
        </div>
      </div>
    `;
  }

  renderRulesList(shell, container) {
    const listEl = container?.querySelector("#fw-custom-rules-container");
    if (!listEl) return;

    if (!this.customRules || this.customRules.length === 0) {
      listEl.innerHTML = `
        <div style="padding:24px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-sm, 13px);">
          <i class="bi bi-slash-circle" style="font-size:calc(var(--os-text-base) * 2); display:block; margin-bottom:8px; opacity:0.6;"></i>
          <span data-i18n="No custom port or process block rules configured. Click 'Add Filter Rule' to create one.">${this.t("No custom port or process block rules configured. Click 'Add Filter Rule' to create one.")}</span>
        </div>
      `;
      return;
    }

    listEl.innerHTML = this.customRules.map((rule, idx) => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 16px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color, transparent);">
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.06)); display:grid; place-items:center; font-size:var(--os-text-lg); color:${rule.action === "drop" ? "var(--bs-danger)" : "var(--bs-success)"};">
            <i class="${rule.type === "process" ? "bi bi-app" : "bi bi-ethernet"}"></i>
          </div>
          <div>
            <strong style="font-size:var(--os-text-base, 14px); color:var(--os-text-primary, var(--bs-heading-color));">${shell.escapeHtml(rule.name)}</strong>
            <div style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); margin-top:2px;">
              ${rule.type === "port" ? `
                <span>${rule.direction === "inbound" ? shell.t("Inbound") : shell.t("Outbound")} ${shell.t("Port")}: <strong>${escapeHtml(rule.port)}</strong> (${escapeHtml((rule.protocol || "tcp").toUpperCase())})</span>
              ` : `
                <span>${shell.t("Application / Process")}: <strong>${shell.escapeHtml(rule.process)}</strong> (${shell.t("Internet Block")})</span>
              `}
            </div>
          </div>
        </div>

        <div style="display:flex; align-items:center; gap:10px;">
          <span class="badge ${rule.action === "drop" ? "bg-danger" : "bg-success"}" style="font-size:var(--os-text-xs, 11px); text-transform:uppercase;">
            ${rule.action === "drop" ? shell.t("Block") : shell.t("Allow")}
          </span>

          <div class="fw-toggle-group fw-custom-rule-toggle-group" data-idx="${idx}">
            <button type="button" class="fw-toggle-btn ${rule.enabled !== false ? "active allow" : ""}" data-val="true" data-i18n="Active">${this.t("Active")}</button>
            <button type="button" class="fw-toggle-btn ${rule.enabled === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${this.t("Disabled")}</button>
          </div>

          <button type="button" class="settings-btn text-danger btn-delete-custom-rule" data-idx="${idx}" style="padding:4px 8px; font-size:var(--os-text-xs, 12px); height:30px;">
            <i class="bi bi-trash3"></i>
          </button>
        </div>
      </div>
    `).join("");

    this.bindRuleEvents(shell, container);
  }

  bindRuleEvents(shell, container) {
    container.querySelectorAll(".fw-custom-rule-toggle-group").forEach(group => {
      const idx = parseInt(group.dataset.idx, 10);
      const btns = group.querySelectorAll(".fw-toggle-btn");
      btns.forEach(btn => {
        btn.addEventListener("click", () => {
          btns.forEach(b => b.className = "fw-toggle-btn");
          const isEnabled = btn.dataset.val === "true";
          btn.className = `fw-toggle-btn active ${isEnabled ? "allow" : "block"}`;
          if (this.customRules[idx]) {
            this.customRules[idx].enabled = isEnabled;
          }
          shell.changed?.(); // Saved at once
        });
      });
    });

    container.querySelectorAll(".btn-delete-custom-rule").forEach(btn => {
      btn.addEventListener("click", () => {
        const idx = parseInt(btn.dataset.idx, 10);
        this.customRules.splice(idx, 1);
        this.renderRulesList(shell, container);
        shell.changed?.(); // Saved at once
      });
    });
  }

  async bindEvents(shell, container) {
    const setupToggleGroup = (group, isAllowBlock = false) => {
      if (!group) return;
      const btns = group.querySelectorAll(".fw-toggle-btn");
      btns.forEach(btn => {
        btn.addEventListener("click", () => {
          btns.forEach(b => b.className = "fw-toggle-btn");
          const isTrue = btn.dataset.val === "true";
          if (isAllowBlock) {
            btn.className = `fw-toggle-btn active ${isTrue ? "allow" : "block"}`;
          } else {
            btn.className = `fw-toggle-btn active ${isTrue ? "primary" : "block"}`;
          }
          shell.changed?.(); // Saved at once
        });
      });
    };

    const masterGroup = container.querySelector("#fw-master-toggle-group");
    if (masterGroup) setupToggleGroup(masterGroup);

    const remoteGroup = container.querySelector("#fw-remote-login-toggle-group");
    if (remoteGroup) setupToggleGroup(remoteGroup, true);

    container.querySelectorAll(".fw-zone-toggle-group").forEach(g => setupToggleGroup(g, true));

    // Workload mode toggle handler
    const defaultZones = [
      { zone: "container", name: "Container Workloads", desc: "Isolated app containers and microservices", icon: "bi-box-seam", interfaces: ["podman0", "cni0"] },
      { zone: "incus", name: "System Containers", desc: "Lightweight isolated operating system environments", icon: "bi-hdd-network", interfaces: ["incusbr0"] },
      { zone: "virtual-machine", name: "Virtual Machines", desc: "Isolated virtualized guest operating systems", icon: "bi-display", interfaces: ["virbr0"] },
      { zone: "android", name: "Android Box", desc: "Mobile apps and Android environment", icon: "bi-android2", interfaces: ["waydroid0"] }
    ];

    const updateWorkloadView = () => {
      const area = container.querySelector("#fw-workload-content-area");
      if (area) {
        area.innerHTML = this.renderWorkloadContent(shell, defaultZones, this.policy?.workloads || []);
        container.querySelectorAll(".fw-zone-toggle-group").forEach(g => setupToggleGroup(g, true));
        bindWorkloadActions();
      }
      const defaultBtn = container.querySelector("#btn-workloads-mode-default");
      const customBtn = container.querySelector("#btn-workloads-mode-custom");
      if (defaultBtn && customBtn) {
        defaultBtn.className = `fw-toggle-btn ${!this.isCustomWorkloads ? "active allow" : ""}`;
        customBtn.className = `fw-toggle-btn ${this.isCustomWorkloads ? "active primary" : ""}`;
      }
    };

    const bindWorkloadActions = () => {
      container.querySelector("#btn-workloads-customize-link")?.addEventListener("click", () => {
        this.isCustomWorkloads = true;
        updateWorkloadView();
        shell.changed?.(); // Saved at once
      });
      container.querySelector("#btn-workloads-reset-default")?.addEventListener("click", () => {
        this.isCustomWorkloads = false;
        if (this.policy) {
          this.policy.workloads = [];
        }
        updateWorkloadView();
        shell.changed?.(); // Saved at once
      });
    };

    container.querySelector("#btn-workloads-mode-default")?.addEventListener("click", () => {
      this.isCustomWorkloads = false;
      updateWorkloadView();
      shell.changed?.(); // Saved at once
    });

    container.querySelector("#btn-workloads-mode-custom")?.addEventListener("click", () => {
      this.isCustomWorkloads = true;
      updateWorkloadView();
      shell.changed?.(); // Saved at once
    });

    bindWorkloadActions();

    // Custom rule toggle groups and delete handlers
    this.bindRuleEvents(shell, container);

    // Add custom rule modal
    container.querySelector("#btn-add-custom-rule")?.addEventListener("click", () => this.showAddRuleModal(shell, container));
  }

  showAddRuleModal(shell, container) {
    document.querySelector(".firewall-rule-modal")?.remove();
    const modal = document.createElement("div");
    modal.className = "firewall-rule-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(500px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-shield-plus text-primary"></i> <span data-i18n="Add Custom Filter Rule">${this.t("Add Custom Filter Rule")}</span>
          </h3>
          <button type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <form id="form-add-fw-rule" style="display:flex; flex-direction:column; gap:16px;">
          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Rule Type">${this.t("Rule Type")}</label>
            <select name="type" id="fw-rule-type" class="settings-select" style="width:100%;">
              <option value="port" selected>${this.t("Port Filter (Inbound / Outbound Port Block)")}</option>
              <option value="process">${this.t("Application / Process Internet Block")}</option>
            </select>
          </div>

          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Rule Name / Description">${this.t("Rule Name / Description")}</label>
            <input type="text" name="name" required placeholder="${this.t("e.g. Block Inbound 8080")}" class="settings-input" style="width:100%;">
          </div>

          <div id="fw-port-fields" style="display:flex; flex-direction:column; gap:14px;">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
              <div>
                <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Direction">${this.t("Direction")}</label>
                <select name="direction" class="settings-select" style="width:100%;">
                  <option value="inbound" selected>${this.t("Inbound")}</option>
                  <option value="outbound">${this.t("Outbound")}</option>
                </select>
              </div>
              <div>
                <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Protocol">${this.t("Protocol")}</label>
                <select name="protocol" class="settings-select" style="width:100%;">
                  <option value="tcp" selected>${this.t("TCP")}</option>
                  <option value="udp">${this.t("UDP")}</option>
                  <option value="both">${this.t("Both (TCP & UDP)")}</option>
                </select>
              </div>
            </div>

            <div>
              <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Port Number (1 - 65535)">${this.t("Port Number (1 - 65535)")}</label>
              <input type="number" name="port" min="1" max="65535" placeholder="8080" class="settings-input" style="width:100%;">
            </div>
          </div>

          <div id="fw-process-fields" style="display:none; flex-direction:column; gap:14px;">
            <div>
              <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Application / Executable Name">${this.t("Application / Executable Name")}</label>
              <input type="text" name="process" placeholder="${this.t("e.g. wine, curl, bad_app")}" class="settings-input" style="width:100%;">
            </div>
          </div>

          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Filter Action">${this.t("Filter Action")}</label>
            <select name="action" class="settings-select" style="width:100%;">
              <option value="drop" selected>${this.t("Block")}</option>
              <option value="accept">${this.t("Allow")}</option>
            </select>
          </div>

          <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:14px;">
            <button type="button" class="settings-btn btn-close-modal" data-i18n="Cancel">${this.t("Cancel")}</button>
            <button type="submit" class="settings-btn settings-btn-primary" data-i18n="Add Rule">${this.t("Add Rule")}</button>
          </div>
        </form>
      </div>
    `;

    const typeSelect = modal.querySelector("#fw-rule-type");
    const portFields = modal.querySelector("#fw-port-fields");
    const processFields = modal.querySelector("#fw-process-fields");

    typeSelect.addEventListener("change", (e) => {
      const isProcess = e.target.value === "process";
      portFields.style.display = isProcess ? "none" : "flex";
      processFields.style.display = isProcess ? "flex" : "none";
    });

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));

    modal.querySelector("#form-add-fw-rule").addEventListener("submit", (e) => {
      e.preventDefault();
      const formData = new FormData(e.target);
      const type = formData.get("type");
      const rule = {
        id: `rule-${Date.now()}`,
        name: formData.get("name"),
        type,
        direction: formData.get("direction") || "inbound",
        protocol: formData.get("protocol") || "tcp",
        port: type === "port" ? parseInt(formData.get("port"), 10) : null,
        process: type === "process" ? formData.get("process") : "",
        action: formData.get("action") || "drop",
        enabled: true
      };

      this.customRules.push(rule);
      modal.remove();
      this.renderRulesList(shell, container);
      shell.changed?.(); // Saved at once
    });

    document.body.appendChild(modal);
  }

  async save(shell) {
    const container = document.querySelector('[data-testid="firewall-settings-panel"]');
    if (!container) return { success: true };

    const isEnabled = container.querySelector("#fw-master-toggle-group .fw-toggle-btn.active")?.dataset.val === "true";

    const defaultIfaces = {
      container: ["podman0", "cni0"],
      incus: ["incusbr0"],
      "virtual-machine": ["virbr0"],
      android: ["waydroid0"]
    };

    let workloadsPayload = [];

    if (this.isCustomWorkloads) {
      const zoneGroups = container.querySelectorAll(".fw-zone-toggle-group");
      const zoneMap = new Map();
      zoneGroups.forEach(group => {
        const zone = group.dataset.zone;
        const field = group.dataset.field;
        const val = group.querySelector(".fw-toggle-btn.active")?.dataset.val === "true";
        if (!zoneMap.has(zone)) {
          zoneMap.set(zone, {
            zone,
            interfaces: defaultIfaces[zone] || [zone],
            hostAccess: true,
            lanAccess: true,
            internetAccess: true
          });
        }
        zoneMap.get(zone)[field] = val;
      });
      workloadsPayload = Array.from(zoneMap.values());
    } else {
      // Default standard permissive rules for all workload zones
      workloadsPayload = Object.keys(defaultIfaces).map(zone => ({
        zone,
        interfaces: defaultIfaces[zone],
        hostAccess: true,
        lanAccess: true,
        internetAccess: true
      }));
    }

    const payload = {
      enabled: isEnabled,
      workloads: workloadsPayload,
      // 0.3rc1 has no gateway toggles (mesh spec P4-AC12); mesh.routes brings them back in rc2.
      supernet: { shareLan: false, exitGateway: false, ingressInterface: null, egressInterface: null, peerSubnets: [], lanSubnets: [] },
      customRules: this.customRules || []
    };

    await shell.rpc("FirewallRpc.configure", payload, { elevationToken: shell.elevationToken });
    this.policy = payload;

    const remoteChoice = container.querySelector("#fw-remote-login-toggle-group .fw-toggle-btn.active")?.dataset.val;
    if (remoteChoice !== undefined && this.remoteLogin?.available && (remoteChoice === "true") !== Boolean(this.remoteLogin.enabled)) {
      this.remoteLogin = await shell.rpc("FirewallRpc.setRemoteLogin", { enabled: remoteChoice === "true" }, { elevationToken: shell.elevationToken });
    }

    const badge = container.querySelector("#fw-status-badge");
    if (badge) {
      badge.className = `badge ${isEnabled ? "bg-success" : "bg-secondary"}`;
      badge.textContent = isEnabled ? shell.t("Active") : shell.t("Disabled");
      badge.setAttribute("data-i18n", isEnabled ? "Active" : "Disabled");
    }

    return { success: true };
  }
}
