import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesCreateEnvironmentDialog — Clean Modal for New Compute Environment
 */
export class MachinesCreateEnvironmentDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(620px, calc(100% - 40px));">
        <div class="machines-modal-header" style="padding:14px 24px;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-folder-plus" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New Compute Environment"))}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div class="machines-modal-body" style="padding:20px 24px;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Environment Name"))}</label>
            <input type="text" class="machines-form-input" id="env-name" placeholder="e.g. Staging, Production, AI-Sandbox" data-i18n-placeholder="e.g. Staging, Production, AI-Sandbox" autofocus />
          </div>

          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Description (Optional)"))}</label>
            <input type="text" class="machines-form-input" id="env-desc" placeholder="Purpose and team ownership of this environment" data-i18n-placeholder="Purpose and team ownership of this environment" />
          </div>

          <div id="env-error" style="display:none; padding:8px 12px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-danger) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-danger) 25%, transparent); color:var(--os-danger); font-size:0.8125rem; margin-top:10px;"></div>
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.t("Create Environment"))}</span>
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
      const name = this.container.querySelector("#env-name")?.value?.trim();
      const desc = this.container.querySelector("#env-desc")?.value?.trim() || "";
      if (!name) return;

      const errEl = this.container.querySelector("#env-error");
      if (errEl) errEl.style.display = "none";

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Creating..."))}`;

      try {
        await this.app?.createEnvironment(name, desc);
        this.close();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.t("Create Environment"))}</span>`;
        if (errEl) {
          errEl.textContent = err.message || this.t("Failed to create environment");
          errEl.style.display = "block";
        }
      }
    });

    const input = this.container.querySelector("#env-name");
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitBtn?.click();
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
