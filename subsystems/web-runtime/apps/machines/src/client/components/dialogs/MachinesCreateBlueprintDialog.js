import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { sayInDialog, workInDialog } from "./DialogWork.js";


/**
 * MachinesCreateBlueprintDialog — Wizard to Compose and Save a Reusable Blueprint
 */
export class MachinesCreateBlueprintDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.components = [];
  }

  render() {
    if (!this.container) return;
    this.container.className = "machines-modal-overlay";

    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(760px, calc(100% - 40px)); max-height: min(660px, calc(100% - 36px)); display:flex; flex-direction:column;">
        <div class="machines-modal-header" style="padding:14px 24px; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:10px;">
            <i class="bi bi-boxes" style="color:var(--os-accent, #6366f1); font-size:1.25rem;"></i>
            <span style="font-size:1.0625rem; font-weight:700;">${escapeHtml(this.t("New Blueprint Stack"))}</span>
          </div>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="machines-mini-btn" data-action="close" style="width:26px; height:26px;">
            <i class="bi bi-x-lg" style="font-size:0.8125rem;"></i>
          </button>
        </div>

        <div class="machines-modal-body" style="padding:18px 24px; flex:1; overflow-y:auto;">
          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Blueprint Name"))}</label>
            <input type="text" class="machines-form-input" id="bp-name" placeholder="e.g. Full Stack AI Workbench" data-i18n-placeholder="e.g. Full Stack AI Workbench" autofocus />
          </div>

          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Description"))}</label>
            <input type="text" class="machines-form-input" id="bp-desc" placeholder="Brief description of this blueprint stack" data-i18n-placeholder="Brief description of this blueprint stack" />
          </div>

          <div class="machines-form-group">
            <label class="machines-form-label">${escapeHtml(this.t("Category"))}</label>
            <select class="machines-form-select" id="bp-category">
              <option value="development" data-i18n="Developer Workbench">Developer Workbench</option>
              <option value="ai-ml" data-i18n="AI / Machine Learning">AI / Machine Learning</option>
              <option value="web-database" data-i18n="Web & Database">Web & Database</option>
              <option value="os-systems" data-i18n="Operating System Engineering">Operating System Engineering</option>
            </select>
          </div>

          <!-- Component Stack Templates -->
          <div class="machines-form-group" style="margin-top:4px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <label class="machines-form-label" style="margin:0;">${escapeHtml(this.t("Stack Components"))}</label>
              <button type="button" class="machines-btn machines-btn-ghost action-add-stack-comp" style="padding:2px 8px; font-size:0.75rem;">
                <i class="bi bi-plus"></i> ${escapeHtml(this.t("Add Component"))}
              </button>
            </div>
            <div id="bp-components-list" style="display:flex; flex-direction:column; gap:6px; max-height:220px; overflow-y:auto; padding:2px;"></div>
          </div>
        </div>

        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${escapeHtml(this.t("Cancel"))}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">
            <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.t("Save Blueprint"))}</span>
          </button>
        </div>
      </div>
    `;

    this.attachEventListeners();
  }

  /** One machine of the blueprint: its name, its kind and the image it is made from. */
  addRow() {
    const row = document.createElement("div");
    row.className = "stack-item";
    row.style.cssText = "display:flex; gap:8px; align-items:center; flex-wrap:wrap;";
    row.innerHTML = `
      <input type="text" class="machines-form-input item-name" aria-label="${escapeHtml(this.t("Component Name"))}" placeholder="Component Name" data-i18n-placeholder="Component Name" style="flex:1 1 140px;" />
      <select class="machines-form-select item-type" aria-label="${escapeHtml(this.t("Runtime Type"))}" style="width:150px;">
        <option value="podman-container" data-i18n="App Container">App Container</option>
        <option value="incus-container" data-i18n="System Container">System Container</option>
        <option value="incus-vm" data-i18n="Virtual Machine">Virtual Machine</option>
      </select>
      <input type="text" class="machines-form-input item-image" aria-label="${escapeHtml(this.t("Image"))}" style="flex:2 1 200px;" />
      <button type="button" class="machines-mini-btn action-remove-item" title="${escapeHtml(this.t("Remove"))}" style="width:28px; height:28px;">
        <i class="bi bi-trash" style="font-size:0.75rem;" aria-hidden="true"></i>
      </button>
    `;
    const kind = row.querySelector(".item-type"), image = row.querySelector(".item-image");
    const example = () => image.setAttribute("placeholder", kind.value === "podman-container" ? "docker.io/library/nginx" : "ubuntu/24.04");
    kind.addEventListener("change", example);
    example();
    row.querySelector(".action-remove-item").addEventListener("click", () => row.remove());
    this.container.querySelector("#bp-components-list").appendChild(row);
    return row;
  }

  attachEventListeners() {
    this.container.querySelectorAll("[data-action='close']").forEach(btn => {
      btn.addEventListener("click", () => this.close());
    });

    this.container.querySelector(".action-add-stack-comp")?.addEventListener("click", () => this.addRow().querySelector(".item-name")?.focus());
    this.addRow();

    const submitBtn = this.container.querySelector(".action-submit");
    submitBtn?.addEventListener("click", async () => {
      const name = this.container.querySelector("#bp-name")?.value?.trim();
      if (!name) return void sayInDialog(this, this.t("Enter a name."), this.container.querySelector("#bp-name"));

      const desc = this.container.querySelector("#bp-desc")?.value?.trim() || "";
      const category = this.container.querySelector("#bp-category")?.value || "development";

      const rows = [...this.container.querySelectorAll(".stack-item")].map(row => ({ row, name: row.querySelector(".item-name").value.trim(), runtimeType: row.querySelector(".item-type").value, image: row.querySelector(".item-image").value.trim() }))
        .filter(item => item.name || item.image);
      const wrong = rows.find(item => !item.name || !item.image);
      if (!rows.length || wrong) return void sayInDialog(this, this.t("Each machine needs a name and the image it is made from."), (wrong?.row || this.container).querySelector(wrong?.name ? ".item-image" : ".item-name"));
      const stackItems = rows.map(({ name: item, runtimeType, image }) => ({ name: item, runtimeType,
        source: runtimeType === "podman-container" ? { type: "oci", reference: image } : { type: "incus-remote", reference: image.includes(":") ? image : `images:${image}` } }));

      const bpPayload = {
        id: `bp-${name.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${Date.now().toString(36)}`,
        metadata: {
          name,
          description: desc,
          category
        },
        components: stackItems
      };

      await workInDialog(this, submitBtn, this.t("Saving..."), async () => {
        await this.app?.createBlueprint(bpPayload);
      });
    });
  }

  close() {
    if (this.container) this.container.remove();
    this.destroy();
  }
}
