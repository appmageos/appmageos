import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesEnvironmentPolicyDialog — Governance & Resource Quotas Dialog
 */
export class MachinesEnvironmentPolicyDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.environment = config.environment;
    this.container = config.container || null;
    this.activeTab = "lifecycle"; // "lifecycle" | "quotas"
  }

  render() {
    if (!this.container || !this.environment) return;
    this.container.className = "machines-modal-overlay";

    const policies = this.environment.policies || {};
    const lc = policies.lifecycle || {};
    const quotas = policies.quotas || {};

    const maxCpu = quotas.maxCpuCores ?? 0;
    const maxMemGb = quotas.maxMemoryBytes ? Math.round(quotas.maxMemoryBytes / (1024 * 1024 * 1024)) : 0;
    const maxDiskGb = quotas.maxDiskBytes ? Math.round(quotas.maxDiskBytes / (1024 * 1024 * 1024)) : 0;

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(800px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display: flex; flex-direction: column;">
        <div class="machines-modal-header" style="flex-shrink: 0; padding: 14px 24px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-shield-check" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.environment.name)} — ${escapeHtml(this.t("Governance & Policies"))}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div style="display: flex; border-bottom: 1px solid var(--machines-border); background: var(--os-surface-2, rgba(255,255,255,0.02)); flex-shrink: 0; padding: 0 24px;">
          <button type="button" class="policy-tab-btn ${this.activeTab === "lifecycle" ? "active" : ""}" data-tab="lifecycle" style="padding: 10px 14px; font-size: 0.8125rem; font-weight: 600; background: none; border: none; border-bottom: 2px solid ${this.activeTab === "lifecycle" ? "var(--os-accent, #6366f1)" : "transparent"}; color: ${this.activeTab === "lifecycle" ? "var(--os-text-primary)" : "var(--machines-muted)"}; cursor: pointer; display: flex; align-items: center; gap: 6px;">
            <i class="bi bi-arrow-repeat"></i> ${escapeHtml(this.t("Lifecycle Governance"))}
          </button>
          <button type="button" class="policy-tab-btn ${this.activeTab === "quotas" ? "active" : ""}" data-tab="quotas" style="padding: 10px 14px; font-size: 0.8125rem; font-weight: 600; background: none; border: none; border-bottom: 2px solid ${this.activeTab === "quotas" ? "var(--os-accent, #6366f1)" : "transparent"}; color: ${this.activeTab === "quotas" ? "var(--os-text-primary)" : "var(--machines-muted)"}; cursor: pointer; display: flex; align-items: center; gap: 6px;">
            <i class="bi bi-pie-chart"></i> ${escapeHtml(this.t("Resource Quotas"))}
          </button>
        </div>

        <div class="machines-modal-body" style="overflow-y: auto; flex: 1; padding: 18px 20px;">
          <div id="tab-content-lifecycle" style="display: ${this.activeTab === "lifecycle" ? "block" : "none"};">
            <div style="font-size:0.8125rem; color:var(--machines-muted); margin-bottom:14px;">
              ${escapeHtml(this.t("Set default lifecycle policies inherited by all workloads and components in this environment."))}
            </div>

            <div class="machines-form-group" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:14px; background:var(--os-surface-2, rgba(255,255,255,0.02)); padding:10px 12px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.t("Auto-Start on Host Boot"))}</div>
                <div style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(this.t("Automatically start workloads when AppMageOS boots"))}</div>
              </div>
              <input type="checkbox" id="pol-autostart" ${lc.autoStart ? "checked" : ""} style="cursor:pointer; width:18px; height:18px;" />
            </div>

            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:14px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Boot Priority (0 - 100)"))}</label>
                <input type="number" class="machines-form-input" id="pol-boot-priority" value="${lc.bootPriority ?? 0}" min="0" max="100" />
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Boot Delay (Seconds)"))}</label>
                <input type="number" class="machines-form-input" id="pol-boot-delay" value="${lc.bootDelaySeconds ?? 0}" min="0" max="300" />
              </div>
            </div>

            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:14px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Restart Policy on Crash"))}</label>
                <select class="machines-form-input" id="pol-restart-policy">
                  <option value="no" ${lc.restartPolicy === "no" ? "selected" : ""} data-i18n="Never Restart (no)">Never Restart (no)</option>
                  <option value="on-failure" ${(!lc.restartPolicy || lc.restartPolicy === "on-failure") ? "selected" : ""} data-i18n="On Failure (on-failure)">On Failure (on-failure)</option>
                  <option value="always" ${lc.restartPolicy === "always" ? "selected" : ""} data-i18n="Always Restart (always)">Always Restart (always)</option>
                </select>
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Max Crash Retries"))}</label>
                <input type="number" class="machines-form-input" id="pol-max-restarts" value="${lc.maxRestartsOnCrash ?? 5}" min="1" max="50" />
              </div>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Host Graceful Shutdown Timeout (Seconds)"))}</label>
              <input type="number" class="machines-form-input" id="pol-shutdown-timeout" value="${lc.shutdownTimeoutSeconds ?? 30}" min="5" max="300" />
            </div>
          </div>

          <div id="tab-content-quotas" style="display: ${this.activeTab === "quotas" ? "block" : "none"};">
            <div style="font-size:0.8125rem; color:var(--machines-muted); margin-bottom:14px;">
              ${escapeHtml(this.t("Define hardware limits and quotas for aggregate resource pooling (set 0 for unlimited)."))}
            </div>

            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-bottom:14px;">
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Max CPU Cores (0 = Unlimited)"))}</label>
                <input type="number" class="machines-form-input" id="quota-cpu" value="${maxCpu}" min="0" max="128" />
              </div>
              <div class="machines-form-group">
                <label class="machines-form-label">${escapeHtml(this.t("Max RAM Quota (GB, 0 = Unlimited)"))}</label>
                <input type="number" class="machines-form-input" id="quota-mem" value="${maxMemGb}" min="0" max="512" />
              </div>
            </div>

            <div class="machines-form-group" style="margin-bottom:14px;">
              <label class="machines-form-label">${escapeHtml(this.t("Max Storage Allocation (GB, 0 = Unlimited)"))}</label>
              <input type="number" class="machines-form-input" id="quota-disk" value="${maxDiskGb}" min="0" max="4096" />
            </div>

            <div class="machines-form-group" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; background:var(--os-surface-2, rgba(255,255,255,0.02)); padding:10px 12px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.t("Allow Resource Overcommit"))}</div>
                <div style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(this.t("Permit shared virtual core and memory oversubscription across workloads"))}</div>
              </div>
              <input type="checkbox" id="quota-overcommit" ${quotas.allowOvercommit !== false ? "checked" : ""} style="cursor:pointer; width:18px; height:18px;" />
            </div>

            <div class="machines-form-group" style="display:flex; align-items:center; justify-content:space-between; background:var(--os-surface-2, rgba(255,255,255,0.02)); padding:10px 12px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border);">
              <div>
                <div style="font-size:0.8125rem; font-weight:600; color:var(--os-text-primary);">${escapeHtml(this.t("Allow GPU / 3D Acceleration Passthrough"))}</div>
                <div style="font-size:0.75rem; color:var(--machines-muted);">${escapeHtml(this.t("Allow containers and virtual machines to access host GPU nodes"))}</div>
              </div>
              <input type="checkbox" id="quota-gpu" ${quotas.allowGpuPassthrough !== false ? "checked" : ""} style="cursor:pointer; width:18px; height:18px;" />
            </div>
          </div>
        </div>

        <div class="machines-modal-footer" style="flex-shrink: 0;">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-save-policies">
            <i class="bi bi-check2"></i> <span>${escapeHtml(this.t("Save Policies"))}</span>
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

    this.container.querySelectorAll(".policy-tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.tab;
        this.container.querySelectorAll(".policy-tab-btn").forEach(b => {
          const isActive = b.dataset.tab === this.activeTab;
          b.classList.toggle("active", isActive);
          b.style.borderBottomColor = isActive ? "var(--os-accent, #6366f1)" : "transparent";
          b.style.color = isActive ? "var(--os-text-primary)" : "var(--machines-muted)";
        });
        const lcTab = this.container.querySelector("#tab-content-lifecycle");
        const qtTab = this.container.querySelector("#tab-content-quotas");
        if (lcTab) lcTab.style.display = this.activeTab === "lifecycle" ? "block" : "none";
        if (qtTab) qtTab.style.display = this.activeTab === "quotas" ? "block" : "none";
      });
    });

    const saveBtn = this.container.querySelector(".action-save-policies");
    saveBtn?.addEventListener("click", async () => {
      saveBtn.disabled = true;
      saveBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Saving..."))}`;

      const autoStart = this.container.querySelector("#pol-autostart")?.checked ?? false;
      const bootPriority = parseInt(this.container.querySelector("#pol-boot-priority")?.value, 10) || 0;
      const bootDelaySeconds = parseInt(this.container.querySelector("#pol-boot-delay")?.value, 10) || 0;
      const restartPolicy = this.container.querySelector("#pol-restart-policy")?.value || "on-failure";
      const maxRestartsOnCrash = parseInt(this.container.querySelector("#pol-max-restarts")?.value, 10) || 5;
      const shutdownTimeoutSeconds = parseInt(this.container.querySelector("#pol-shutdown-timeout")?.value, 10) || 30;

      const maxCpuCores = parseInt(this.container.querySelector("#quota-cpu")?.value, 10) || 0;
      const maxMemGb = parseInt(this.container.querySelector("#quota-mem")?.value, 10) || 0;
      const maxDiskGb = parseInt(this.container.querySelector("#quota-disk")?.value, 10) || 0;
      const allowOvercommit = this.container.querySelector("#quota-overcommit")?.checked ?? true;
      const allowGpuPassthrough = this.container.querySelector("#quota-gpu")?.checked ?? true;

      const updatedPolicies = {
        lifecycle: {
          autoStart,
          bootPriority,
          bootDelaySeconds,
          restartPolicy,
          maxRestartsOnCrash,
          shutdownTimeoutSeconds
        },
        quotas: {
          maxCpuCores,
          maxMemoryBytes: maxMemGb * 1024 * 1024 * 1024,
          maxDiskBytes: maxDiskGb * 1024 * 1024 * 1024,
          allowOvercommit,
          allowGpuPassthrough
        }
      };

      try {
        // The shared command saves and then re-reads the environment from the owning service.
        await this.app.updateEnvironmentPolicies(this.environment.id, updatedPolicies);
        this.close();
      } catch (err) {
        saveBtn.disabled = false;
        saveBtn.innerHTML = `<i class="bi bi-exclamation-circle"></i> ${escapeHtml(this.t("Save Failed"))}`;
      }
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
