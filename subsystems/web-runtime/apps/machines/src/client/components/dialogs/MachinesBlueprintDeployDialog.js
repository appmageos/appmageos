import { blueprintParameters, blueprintWords } from "../../BlueprintWords.js";
import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { EnteredFields } from "./EnteredFields.js";
import { formatRuntimeType } from "../views/MachinesEnvironmentView.js";
import { sayInDialog, workInDialog } from "./DialogWork.js";


/**
 * MachinesBlueprintDeployDialog — Streamlined Blueprint Deployment Wizard
 */
export class MachinesBlueprintDeployDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config.appClient || config.app?.appClient, config);
    this.app = config.app;
    this.container = config.container || null;
    this.entered = new EnteredFields();
    this.blueprint = config.blueprint;
    this.environments = config.environments || [];
    this.targetEnvId = config.defaultEnvId || this.environments[0]?.id || "";
    this.activeTab = config.activeTab || "deploy"; // "deploy" | "inspect"
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    const { title, description, skipTitle, skipDescription } = blueprintWords(this.blueprint, (text) => this.t(text));
    const desc = description || "";
    const components = this.blueprint?.components || [];
    const parameters = blueprintParameters(this.blueprint);

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(820px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display:flex; flex-direction:column;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-boxes" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;" ${skipTitle ? "data-i18n-skip" : ""}>${escapeHtml(title)}</span>
          </div>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div style="display:flex; border-bottom:1px solid var(--machines-border); padding:0 24px; background:var(--os-surface-1); flex-shrink:0;">
          <button type="button" class="machines-tab-btn bp-tab-deploy ${this.activeTab === "deploy" ? "active" : ""}" style="padding:10px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "deploy" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "deploy" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-rocket-takeoff me-1"></i> ${escapeHtml(this.t("Deploy Stack"))}
          </button>
          <button type="button" class="machines-tab-btn bp-tab-inspect ${this.activeTab === "inspect" ? "active" : ""}" style="padding:10px 14px; font-size:0.8125rem; font-weight:600; border:none; background:none; color:${this.activeTab === "inspect" ? "var(--os-accent, #6366f1)" : "var(--machines-muted)"}; border-bottom:${this.activeTab === "inspect" ? "2px solid var(--os-accent, #6366f1)" : "2px solid transparent"}; cursor:pointer;">
            <i class="bi bi-code-slash me-1"></i> ${escapeHtml(this.t("Inspect Specification"))}
          </button>
        </div>

        <div class="machines-modal-body" style="flex:1; overflow-y:auto; padding:16px;">
          ${this.activeTab === "deploy" ? `
            <div style="background:var(--os-surface-2, #f1f5f9); padding:12px; border-radius:var(--os-radius-sm); border:1px solid var(--machines-border); margin-bottom:14px;">
              <div style="font-size:0.9375rem; font-weight:700; color:var(--os-text-primary); margin-bottom:4px;" ${skipTitle ? "data-i18n-skip" : ""}>
                ${escapeHtml(title)}
              </div>
              <div style="font-size:0.8125rem; color:var(--machines-muted); line-height:1.4;" ${skipDescription ? "data-i18n-skip" : ""}>
                ${escapeHtml(desc)}
              </div>
            </div>

            <div class="machines-form-group" style="margin-bottom:14px;">
              <label class="machines-form-label">${escapeHtml(this.t("Target Environment"))}</label>
              <select class="machines-form-select" id="deploy-env">
                ${this.environments.map(e => `<option value="${escapeHtml(e.id)}" ${e.id === this.targetEnvId ? "selected" : ""} data-i18n-skip>${escapeHtml(e.name)}</option>`).join("")}
              </select>
            </div>

            ${parameters.map((row, index) => `
            <div class="machines-form-group">
              <label class="machines-form-label" for="bp-param-${index}" data-i18n-skip>${escapeHtml(row.name)}</label>
              <input type="text" class="machines-form-input" id="bp-param-${index}" value="${escapeHtml(row.defaultValue ?? "")}" />
              ${row.description ? `<div style="font-size:0.75rem; color:var(--machines-muted); margin-top:4px;" data-i18n-skip>${escapeHtml(row.description)}</div>` : ""}
            </div>`).join("")}

            <div class="machines-form-group">
              <label class="machines-form-label">${escapeHtml(this.t("Components to be Deployed"))} (${components.length})</label>
              <div style="background:var(--os-surface-1, #ffffff); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); max-height:180px; overflow-y:auto; padding:6px;">
                ${components.length === 0 ? `
                  <div style="font-size:0.75rem; color:var(--machines-muted); padding:8px;" data-i18n="No machines">No machines</div>
                ` : components.map(c => `
                  <div style="display:flex; align-items:center; justify-content:space-between; padding:8px; border-bottom:1px solid var(--machines-border); font-size:0.8125rem;">
                    <div style="display:flex; align-items:center; gap:8px;">
                      <i class="bi bi-layers" style="color:var(--os-accent, #6366f1);"></i>
                      <span style="font-weight:600; color:var(--os-text-primary);" data-i18n-skip>${escapeHtml(c.name)}</span>
                    </div>
                    <span style="font-size:0.6875rem; background:var(--os-surface-2); padding:2px 8px; border-radius:var(--os-radius-pill); color:var(--machines-muted);">${escapeHtml(this.t(formatRuntimeType(c.runtimeType)))}</span>
                  </div>
                `).join("")}
              </div>
              <div style="font-size:0.75rem; color:var(--machines-muted); margin-top:6px;">${escapeHtml(this.t("The machines are made, not started. Start the workload when you need it."))}</div>
            </div>
          ` : `
            <div style="margin-bottom:10px; font-size:0.8125rem; color:var(--machines-muted);">
              ${escapeHtml(this.t("Everything this blueprint says about its machines:"))}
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
      this.entered.redraw(this);
    });
    this.container.querySelector(".bp-tab-inspect")?.addEventListener("click", () => {
      this.activeTab = "inspect";
      this.entered.redraw(this);
    });

    this.container.querySelectorAll("[data-action='close']").forEach(btn => {
      btn.addEventListener("click", () => this.close());
    });

    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const envId = this.container.querySelector("#deploy-env")?.value || this.entered.values.get("deploy-env"); // chosen on the other tab
      if (!envId) return;
      const parameters = blueprintParameters(this.blueprint).map((row, index) => ({ ...row, id: `bp-param-${index}` }))
        .map(row => ({ ...row, value: this.container.querySelector(`#${row.id}`)?.value ?? this.entered.values.get(row.id) ?? "" })).filter(row => row.value || row.required);
      const missing = parameters.find(row => !row.value.trim());
      if (missing) return void sayInDialog(this, this.t("Enter a value for {name}.", { name: missing.name }), this.container.querySelector(`#${missing.id}`));


      await workInDialog(this, submitBtn, this.t("Deploying..."), async () => {
        await this.app.deployBlueprint(this.blueprint.id, envId, parameters.map(({ name, value }) => ({ name, value })));
      });
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
