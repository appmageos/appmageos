import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesCreateWorkloadDialog — Modal for Creating a New Composed Workload
 */
export class MachinesCreateWorkloadDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.environments = config.environments || [];
    this.defaultEnvId = config.defaultEnvId || this.environments[0]?.id || "";
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(620px, calc(100% - 40px));">
        <div class="machines-modal-header" style="padding:14px 24px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-stack" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New Workload Stack"))}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div class="machines-modal-body" style="padding:20px 24px;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Workload Name"))}</label>
            <input type="text" class="machines-form-input" id="workload-name" placeholder="e.g. Backend Services, AI Sandbox" data-i18n-placeholder="e.g. Backend Services, AI Sandbox" autofocus />
          </div>

          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
            <select class="machines-form-select" id="workload-env">
              ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.defaultEnvId ? "selected" : ""}>${escapeHtml(e.name)}</option>`).join("")}
            </select>
          </div>

          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Description (Optional)"))}</label>
            <input type="text" class="machines-form-input" id="workload-desc" placeholder="Brief summary of components in this stack" data-i18n-placeholder="Brief summary of components in this stack" />
          </div>
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.t("Create Workload"))}</span>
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

    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#workload-name")?.value?.trim();
      const envId = this.container.querySelector("#workload-env")?.value;
      const desc = this.container.querySelector("#workload-desc")?.value?.trim() || "";
      if (!name || !envId) return;

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Creating..."))}`;

      try {
        await this.app?.createWorkload(envId, name, desc);
        this.close();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-exclamation-circle"></i> ${escapeHtml(this.t("Create Failed"))}`;
      }
    });

    const input = this.container.querySelector("#workload-name");
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitBtn?.click();
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
