import { DesktopComponentBase } from "@appmage/app-sdk";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesBlueprintDeployDialog — Streamlined Blueprint Deployment Wizard
 */
export class MachinesBlueprintDeployDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config.appClient || config.app?.appClient, config);
    this.app = config.app;
    this.container = config.container || null;
    this.blueprint = config.blueprint;
    this.environments = config.environments || [];
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.activeTab = "deploy"; // "deploy" | "inspect"
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const title = this.blueprint?.metadata?.name || this.blueprint?.name || "Blueprint";
    const desc = this.blueprint?.metadata?.description || this.blueprint?.description || "Pre-configured stack specification.";
    const components = this.blueprint?.components || [];

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(820px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display:flex; flex-direction:column;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-boxes" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(title)}</span>
          </div>
          <button type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div style="display:flex; border-bottom:1px solid var(--machines-border); padding:0 24px; background:var(--os-surface-1); flex-shrink:0;">
          <button type="button" class="machines-tab-btn bp-tab-deploy ${this.activeTab === "deploy" ? "active" : ""}" style="padding:10px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "deploy" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "deploy" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-rocket-takeoff me-1"></i> Deploy Stack
          </button>
          <button type="button" class="machines-tab-btn bp-tab-inspect ${this.activeTab === "inspect" ? "active" : ""}" style="padding:10px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "inspect" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "inspect" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-code-slash me-1"></i> Inspect Specification
          </button>
        </div>

        <div class="machines-modal-body" style="flex:1; overflow-y:auto; padding:16px;">
          ${this.activeTab === "deploy" ? `
            <div style="background:var(--os-surface-2, #f1f5f9); padding:12px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); margin-bottom:14px;">
              <div style="font-size:0.9375rem; font-weight:700; color:var(--os-text-primary); margin-bottom:4px;">
                ${escapeHtml(title)}
              </div>
              <div style="font-size:0.8125rem; color:var(--machines-muted); line-height:1.4;">
                ${escapeHtml(desc)}
              </div>
            </div>

            <div class="machines-form-group" style="margin-bottom:14px;">
              <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
              <select class="machines-form-select" id="deploy-env">
                ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""}>${escapeHtml(e.name)}</option>`).join("")}
              </select>
            </div>

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Components to be Deployed"))} (${components.length})</label>
              <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); max-height:180px; overflow-y:auto; padding:6px;">
                ${components.length === 0 ? `
                  <div style="font-size:0.75rem; color:var(--machines-muted); padding:8px;" data-i18n="Standard blueprint resources">Standard blueprint resources</div>
                ` : components.map(c => `
                  <div style="display:flex; align-items:center; justify-content:space-between; padding:8px; border-bottom:1px solid var(--machines-border); font-size:0.8125rem;">
                    <div style="display:flex; align-items:center; gap:8px;">
                      <i class="bi bi-layers" style="color:var(--os-accent, #6366f1);"></i>
                      <span style="font-weight:600; color:var(--os-text-primary);">${escapeHtml(typeof c === "string" ? c : c.name)}</span>
                    </div>
                    <span style="font-size:0.6875rem; background:var(--os-surface-2); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted);">${escapeHtml(c.runtimeType || "instance")}</span>
                  </div>
                `).join("")}
              </div>
            </div>
          ` : `
            <div style="margin-bottom:10px; font-size:0.8125rem; color:var(--machines-muted);">
              Raw blueprint architecture and composition specification:
            </div>
            <pre style="background:var(--machines-bg, #0b0f19); color:var(--machines-text, #f8fafc); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); padding:12px; font-size:0.75rem; line-height:1.4; overflow:auto; max-height:300px; font-family:var(--machines-font-mono, monospace);">${escapeHtml(JSON.stringify(this.blueprint, null, 2))}</pre>
          `}
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Close"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-rocket-takeoff"></i> <span>${escapeHtml(this.t("Deploy Stack"))}</span>
          </button>
        </div>
      </div>
    `;

    this.attachEventListeners();
  }

  attachEventListeners() {
    this.container.querySelector(".bp-tab-deploy")?.addEventListener("click", () => {
      this.activeTab = "deploy";
      this.render();
    });
    this.container.querySelector(".bp-tab-inspect")?.addEventListener("click", () => {
      this.activeTab = "inspect";
      this.render();
    });

    this.container.querySelectorAll("[data-action='close']").forEach(btn => {
      btn.addEventListener("click", () => this.close());
    });

    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const envId = this.container.querySelector("#deploy-env")?.value;
      if (!envId) return;

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.t("Deploying..."))}`;

      try {
        await this.app?.deployBlueprint(this.blueprint.id, envId);
        this.close();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<i class="bi bi-exclamation-circle"></i> ${escapeHtml(this.t("Deploy Failed"))}`;
      }
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
