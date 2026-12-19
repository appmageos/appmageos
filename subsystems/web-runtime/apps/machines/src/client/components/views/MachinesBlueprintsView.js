function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/**
 * MachinesBlueprintsView — Reusable environments catalog with Deploy, Edit, and Delete
 */
export class MachinesBlueprintsView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.blueprints = [];
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-env-view";
    this.container.style.cssText = "padding:24px 32px; overflow-y:auto; flex:1;";
    parentEl.appendChild(this.container);
    this.render();
  }

  setBlueprints(bps) {
    this.blueprints = bps || [];
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const header = document.createElement("div");
    header.className = "machines-env-header";
    header.style.cssText = "display:flex; justify-content:space-between; align-items:center; margin-bottom:24px; padding-bottom:16px; border-bottom:1px solid var(--machines-border);";
    header.innerHTML = `
      <div class="machines-env-info">
        <h2 class="machines-env-title" style="font-size:1.375rem; font-weight:700; color:var(--os-text-primary); margin:0;">
          ${escapeHtml(this.host.t("Blueprints"))}
        </h2>
        <p class="machines-env-desc" style="font-size:0.875rem; color:var(--machines-muted); margin:4px 0 0 0;">
          ${escapeHtml(this.host.t("Pre-configured environments and workloads you can deploy in one click."))}
        </p>
      </div>
      <button type="button" class="machines-btn machines-btn-primary action-new-bp">
        <i class="bi bi-plus-lg"></i> <span>${escapeHtml(this.host.t("New Blueprint"))}</span>
      </button>
    `;
    this.container.appendChild(header);

    header.querySelector(".action-new-bp")?.addEventListener("click", () => {
      this.host.showCreateBlueprintDialog?.();
    });

    const grid = document.createElement("div");
    grid.className = "machines-card-grid";
    grid.style.cssText = "display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:16px;";

    const builtIns = [
      {
        id: "bp-appmage-dev",
        metadata: {
          name: "AppMageOS Development",
          description: "Full OS build and runtime environment with mkosi, QEMU, and Wayfire tooling.",
          category: "OS Engineering"
        },
        components: ["AppMageOS VM (8GB RAM)", "Arch Builder Container", "Sysroot Volume"]
      },
      {
        id: "bp-web-stack",
        metadata: {
          name: "Web Application Stack",
          description: "Modern web stack with Node.js, PostgreSQL, and Redis containers.",
          category: "Web & Database"
        },
        components: ["Node.js 22 Runtime", "PostgreSQL 16", "Redis 7"]
      },
      {
        id: "bp-ai-sandbox",
        metadata: {
          name: "AI / ML Sandbox",
          description: "GPU-accelerated Python environment with PyTorch and Ollama.",
          category: "AI / Machine Learning"
        },
        components: ["PyTorch CUDA Container", "Ollama LLM Runner"]
      }
    ];

    const allBps = [...builtIns, ...this.blueprints.filter(b => !builtIns.some(bi => bi.id === b.id))];

    for (const bp of allBps) {
      const card = document.createElement("div");
      card.className = "machines-card";
      card.style.cssText = "background:var(--machines-card-bg, var(--os-surface-1)); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); padding:18px; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 2px 8px color-mix(in srgb, var(--os-shadow-color) 4%, transparent);";

      const title = bp.metadata?.name || bp.name || "Blueprint";
      const desc = bp.metadata?.description || bp.description || "";
      const cat = bp.metadata?.category || "Custom Stack";

      const compList = Array.isArray(bp.components) ? bp.components : [];

      card.innerHTML = `
        <div>
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <div style="width:34px; height:34px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 12%, transparent); color:var(--os-accent, #6366f1); display:flex; align-items:center; justify-content:center; font-size:1.125rem;">
                <i class="bi bi-boxes"></i>
              </div>
              <div>
                <div style="font-size:0.9375rem; font-weight:700; color:var(--os-text-primary); line-height:1.2;">
                  ${escapeHtml(title)}
                </div>
                <div style="font-size:0.6875rem; color:var(--os-accent, #6366f1); font-weight:600; margin-top:2px;">
                  ${escapeHtml(cat)}
                </div>
              </div>
            </div>
            ${bp.id.startsWith("bp-") && !bp.id.includes("-") ? "" : `
              <button type="button" class="machines-mini-btn action-del-bp" title="Delete Blueprint" data-i18n-title="Delete Blueprint" style="width:28px; height:28px; color:var(--machines-muted);">
                <i class="bi bi-trash" style="font-size:0.75rem;"></i>
              </button>
            `}
          </div>

          <div style="font-size:0.8125rem; color:var(--machines-muted); margin-bottom:14px; line-height:1.4; min-height:36px;">
            ${escapeHtml(desc)}
          </div>

          <!-- Stack Components -->
          <div style="margin-bottom:16px;">
            <div style="font-size:0.6875rem; font-weight:700; color:var(--machines-muted); text-transform:uppercase; letter-spacing:0.5px; margin-bottom:6px;">
              ${escapeHtml(this.host.t("Stack Components"))} (${compList.length})
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:4px;">
              ${compList.length === 0 ? `
                <span style="font-size:0.75rem; color:var(--machines-muted);" data-i18n="Standard stack">Standard stack</span>
              ` : compList.map(c => `
                <span style="font-size:0.6875rem; background:var(--os-surface-2, #f1f5f9); color:var(--os-text-primary); padding:2px 8px; border-radius:var(--os-radius-pill); border:1px solid var(--machines-border); font-weight:500;">
                  <i class="bi bi-layers me-1" style="color:var(--os-accent, #6366f1);"></i> ${escapeHtml(typeof c === "string" ? c : c.name)}
                </span>
              `).join("")}
            </div>
          </div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; padding-top:12px; border-top:1px solid var(--machines-border);">
          <button type="button" class="machines-btn machines-btn-ghost action-edit-bp" style="font-size:0.75rem; padding:4px 8px;">
            <i class="bi bi-pencil me-1"></i> ${escapeHtml(this.host.t("Inspect"))}
          </button>
          <button type="button" class="machines-btn machines-btn-primary action-deploy">
            <i class="bi bi-rocket-takeoff me-1"></i> ${escapeHtml(this.host.t("Deploy Blueprint"))}
          </button>
        </div>
      `;

      card.querySelector(".action-deploy")?.addEventListener("click", () => {
        this.host.showDeployBlueprintDialog(bp.id);
      });

      card.querySelector(".action-edit-bp")?.addEventListener("click", () => {
        this.host.showDeployBlueprintDialog(bp.id);
      });

      card.querySelector(".action-del-bp")?.addEventListener("click", async () => {
        const confirmed = await this.host.confirmDestructive(`Are you sure you want to delete blueprint "${title}"?`, { title: "Delete Blueprint", isDestructive: true });
        if (confirmed) {
          await this.host.deleteBlueprint?.(bp.id);
        }
      });

      grid.appendChild(card);
    }

    this.container.appendChild(grid);
  }

  destroy() {
    this.container?.remove();
  }
}
