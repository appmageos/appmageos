import { machineStatus } from "../MachineStatus.js";
import { escapeHtml } from "@appmage/app-sdk";
/**
 * MachinesLaunchpadView — Office-style startup & new-tab launcher hub.
 * Uses full UI width and height with a responsive, modern glassmorphic card grid.
 */
export class MachinesLaunchpadView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks; // { onOpenEnv, onOpenScope, onOpenComponent, onNewEnv }
    this.container = null;
    this.environments = [];
    this.workloads = [];
    this.components = [];
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-launchpad-view";
    this.container.style.cssText = `
      inline-size: 100%;
      block-size: 100%;
      overflow-y: auto;
      padding: 36px 24px;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      align-items: center;
    `;
    parentEl.appendChild(this.container);
    this.render();
  }

  setData(environments, workloads, components) {
    this.environments = Array.isArray(environments) ? environments : [];
    this.workloads = Array.isArray(workloads) ? workloads : [];
    this.components = Array.isArray(components) ? components : [];
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const inner = document.createElement("div");
    inner.className = "machines-launchpad-container";
    inner.style.cssText = "max-inline-size: 1040px; inline-size: 100%; display: flex; flex-direction: column; gap: 32px;";
    this.container.appendChild(inner);

    // 1. Hero / Header
    const hero = document.createElement("div");
    hero.className = "machines-launchpad-hero";
    hero.innerHTML = `
      <div style="display:flex; align-items:center; gap:16px; margin-bottom:4px;">
        <div style="width:46px; height:46px; border-radius:var(--os-radius-md); background:color-mix(in srgb, var(--os-accent) 15%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, #6366f1); font-size:1.6rem;">
          <i class="bi bi-cpu"></i>
        </div>
        <div>
          <h1 style="margin:0; font-size:1.5rem; font-weight:750; color:var(--os-text-primary, #fff);">${escapeHtml(this.host.t("Machines Launchpad"))}</h1>
          <p style="margin:2px 0 0 0; font-size:0.875rem; color:var(--os-text-muted, #94a3b8);">${escapeHtml(this.host.t("Select an environment to manage workloads and instances, explore catalogs, or jump directly into a running console."))}</p>
        </div>
      </div>
    `;
    inner.appendChild(hero);

    // 2. Compute Environments Section
    const envSection = document.createElement("section");
    envSection.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
        <h2 style="margin:0; font-size:1rem; font-weight:650; color:var(--os-text-primary, #fff); display:flex; align-items:center; gap:8px;">
          <i class="bi bi-folder2" style="color:var(--os-accent, #6366f1);"></i>
          ${escapeHtml(this.host.t("Compute Environments"))}
        </h2>
      </div>
      <div class="machines-env-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:16px;"></div>
    `;

    const envGrid = envSection.querySelector(".machines-env-grid");
    for (const env of this.environments) {
      const card = document.createElement("div");
      card.className = "machines-launch-card";
      card.style.cssText = `
        background: var(--os-surface-1, #0f172a);
        border: 1px solid var(--os-border-color, rgba(255,255,255,0.08));
        border-radius: var(--os-radius-md, 10px);
        padding: 16px;
        cursor: pointer;
        transition: all var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        min-height: 120px;
      `;

      const envWls = this.workloads.filter(w => w.environmentId === env.id);
      const envComps = this.components.filter(c => envWls.some(w => w.id === c.workloadId));
      const isRunning = envComps.some(c => c.live?.health === "running");

      card.innerHTML = `
        <div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="env-dot ${isRunning ? "running" : ""}"></span>
              <strong style="font-size:1rem; color:var(--os-text-primary, #fff);" data-i18n-skip>${escapeHtml(env.name)}</strong>
            </div>
            ${env.isDefault ? `<span class="machines-env-badge" style="font-size:0.6875rem;">${escapeHtml(this.host.t("Default"))}</span>` : ""}
          </div>
          <p style="margin:0 0 12px 0; font-size:0.8125rem; color:var(--os-text-muted, #94a3b8); line-height:1.4;" ${env.description ? "data-i18n-skip" : ""}>
            ${escapeHtml(env.description || this.host.t("Compute workspace"))}
          </p>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.75rem; color:var(--os-text-muted, #94a3b8); border-top:1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent); padding-top:10px;">
          <span>${envWls.length} ${escapeHtml(this.host.t("workloads"))} · ${envComps.length} ${escapeHtml(this.host.t("components"))}</span>
          <span style="color:var(--os-accent, #6366f1); font-weight:600; display:flex; align-items:center; gap:4px;">
            ${escapeHtml(this.host.t("Open"))} <i class="bi bi-arrow-right"></i>
          </span>
        </div>
      `;

      card.addEventListener("mouseenter", () => {
        card.style.borderColor = "var(--os-accent, #6366f1)";
        card.style.transform = "translateY(-2px)";
      });
      card.addEventListener("mouseleave", () => {
        card.style.borderColor = "var(--os-border-color, rgba(255,255,255,0.08))";
        card.style.transform = "none";
      });

      card.addEventListener("click", () => {
        this.callbacks.onOpenEnv?.(env.id);
      });

      envGrid.appendChild(card);
    }

    const newEnvCard = document.createElement("div");
    newEnvCard.className = "machines-env-card-new";
    newEnvCard.style.cssText = `
      background: color-mix(in srgb, var(--os-text-primary) 2%, transparent);
      border: 1px dashed var(--os-border-color, rgba(255,255,255,0.18));
      border-radius: var(--os-radius-md, 10px);
      padding: 16px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 120px;
      gap: 8px;
      transition: all var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
    `;
    newEnvCard.innerHTML = `
      <i class="bi bi-plus-circle" style="font-size: 1.5rem; color: var(--os-accent, #6366f1);"></i>
      <span style="font-size: 0.875rem; font-weight: 600; color: var(--os-text-primary, #fff);">${escapeHtml(this.host.t("Create New Environment"))}</span>
      <span style="font-size: 0.75rem; color: var(--os-text-muted, #94a3b8); text-align: center;">${escapeHtml(this.host.t("Add an isolated workspace for workloads"))}</span>
    `;
    newEnvCard.addEventListener("mouseenter", () => {
      newEnvCard.style.borderColor = "var(--os-accent, #6366f1)";
      newEnvCard.style.transform = "translateY(-2px)";
    });
    newEnvCard.addEventListener("mouseleave", () => {
      newEnvCard.style.borderColor = "var(--os-border-color, rgba(255,255,255,0.18))";
      newEnvCard.style.transform = "none";
    });
    newEnvCard.addEventListener("click", () => {
      this.callbacks.onNewEnv?.();
    });
    envGrid.appendChild(newEnvCard);

    inner.appendChild(envSection);

    // 3. Global Catalogs Section
    const catSection = document.createElement("section");
    catSection.innerHTML = `
      <div style="margin-bottom:12px;">
        <h2 style="margin:0; font-size:1rem; font-weight:650; color:var(--os-text-primary, #fff); display:flex; align-items:center; gap:8px;">
          <i class="bi bi-grid-1x2" style="color:var(--os-accent, #6366f1);"></i>
          ${escapeHtml(this.host.t("Global Catalogs & Tools"))}
        </h2>
      </div>
      <div class="machines-catalog-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:16px;"></div>
    `;

    const catGrid = catSection.querySelector(".machines-catalog-grid");
    const catalogs = [
      {
        type: "boxes",
        icon: "bi-box2",
        title: this.host.t("Boxes"),
        desc: this.host.t("Run Linux, Android and Windows apps next to your own, kept apart in a Box.")
      },
      {
        type: "blueprints",
        icon: "bi-boxes",
        title: this.host.t("Blueprints"),
        desc: this.host.t("Deploy reusable multi-tier workload blueprints and infrastructure presets.")
      },
      {
        type: "images",
        icon: "bi-disc",
        title: this.host.t("Images"),
        desc: this.host.t("Manage cached container images, Linux distributions, and virtual machine base templates.")
      }
    ];

    for (const cat of catalogs) {
      const card = document.createElement("div");
      card.className = "machines-launch-card";
      card.style.cssText = `
        background: var(--os-surface-1, #0f172a);
        border: 1px solid var(--os-border-color, rgba(255,255,255,0.08));
        border-radius: var(--os-radius-md, 10px);
        padding: 16px;
        cursor: pointer;
        transition: all var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        min-height: 120px;
      `;

      // label-ok: our own headings, translated above
      card.innerHTML = `
        <div>
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
            <i class="bi ${cat.icon}" style="color:var(--os-accent, #6366f1); font-size:1.125rem;"></i>
            <strong style="font-size:1rem; color:var(--os-text-primary, #fff);">${escapeHtml(cat.title)}</strong>
          </div>
          <p style="margin:0 0 12px 0; font-size:0.8125rem; color:var(--os-text-muted, #94a3b8); line-height:1.4;">
            ${escapeHtml(cat.desc)}
          </p>
        </div>
        <div style="display:flex; justify-content:flex-end; font-size:0.75rem; color:var(--os-accent, #6366f1); font-weight:600; border-top:1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent); padding-top:10px;">
          <span style="display:flex; align-items:center; gap:4px;">
            ${escapeHtml(this.host.t("Explore"))} <i class="bi bi-arrow-right"></i>
          </span>
        </div>
      `;

      card.addEventListener("mouseenter", () => {
        card.style.borderColor = "var(--os-accent, #6366f1)";
        card.style.transform = "translateY(-2px)";
      });
      card.addEventListener("mouseleave", () => {
        card.style.borderColor = "var(--os-border-color, rgba(255,255,255,0.08))";
        card.style.transform = "none";
      });

      card.addEventListener("click", () => {
        if (cat.type === "boxes") this.callbacks.onOpenBoxes?.();   // your Boxes, or the form for the first one
        else this.callbacks.onOpenScope?.({ type: cat.type, id: null });
      });

      catGrid.appendChild(card);
    }
    inner.appendChild(catSection);

    // 4. Quick-Connect Instances Section (Across all environments)
    const instancesSection = document.createElement("section");
    instancesSection.innerHTML = `
      <div style="margin-bottom:12px;">
        <h2 style="margin:0; font-size:1rem; font-weight:650; color:var(--os-text-primary, #fff); display:flex; align-items:center; gap:8px;">
          <i class="bi bi-motherboard" style="color:var(--os-accent, #6366f1);"></i>
          ${escapeHtml(this.host.t("Instances & Quick Connect"))}
        </h2>
      </div>
      <div class="machines-instances-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:16px;"></div>
    `;

    const instancesGrid = instancesSection.querySelector(".machines-instances-grid");
    const ordinary = this.components.filter(comp => !comp.box);
    if (ordinary.length === 0) {
      instancesGrid.innerHTML = `
        <div style="grid-column:1/-1; padding:20px; background:var(--os-surface-1, #0f172a); border-radius:var(--os-radius-sm); border:1px dashed var(--os-border-color, rgba(255,255,255,0.1)); text-align:center; color:var(--os-text-muted, #94a3b8); font-size:0.875rem;">
          ${escapeHtml(this.host.t("No machines or containers created yet. Choose an environment above to create your first instance."))}
        </div>
      `;
    } else {
      for (const comp of ordinary) {
        const card = document.createElement("div");
        card.className = "machines-launch-card";
        card.style.cssText = `
          background: var(--os-surface-1, #0f172a);
          border: 1px solid var(--os-border-color, rgba(255,255,255,0.08));
          border-radius: var(--os-radius-md, 10px);
          padding: 16px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          min-height: 120px;
        `;

        const isVm = comp.runtimeType?.includes("vm");
        const compIcon = isVm ? "bi-display" : "bi-box-seam";

        card.innerHTML = `
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <div style="display:flex; align-items:center; gap:8px;">
                <i class="bi ${compIcon}" style="color:var(--os-accent, #6366f1);"></i>
                <strong style="font-size:0.9375rem; color:var(--os-text-primary, #fff);" data-i18n-skip>${escapeHtml(comp.name)}</strong>
              </div>
              <span class="env-dot ${machineStatus(comp).dot}" title="${escapeHtml(this.host.t(machineStatus(comp).word))}"></span>
            </div>
            <div style="font-size:0.75rem; color:var(--os-text-muted, #94a3b8); margin-bottom:12px; display:flex; gap:10px;">
              <span>${escapeHtml(comp.runtimeType || "container")}</span>
              <span>${escapeHtml(comp.live?.ipv4 || this.host.t("Not available"))}</span>
            </div>
          </div>
          <div style="display:flex; gap:6px; border-top:1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent); padding-top:10px;">
            ${isVm ? `
              <button class="machines-btn machines-btn-ghost btn-conn-disp" type="button" title="${escapeHtml(this.host.t("Display"))}" style="padding:4px 8px; font-size:0.75rem;">
                <i class="bi bi-display"></i>
              </button>
            ` : ""}
            <button class="machines-btn machines-btn-ghost btn-conn-term" type="button" title="${escapeHtml(this.host.t("Terminal"))}" style="padding:4px 8px; font-size:0.75rem;">
              <i class="bi bi-terminal"></i>
            </button>
            <button class="machines-btn machines-btn-ghost btn-conn-logs" type="button" title="${escapeHtml(this.host.t("Live Logs"))}" style="padding:4px 8px; font-size:0.75rem;">
              <i class="bi bi-file-text"></i>
            </button>
            <button class="machines-btn machines-btn-ghost btn-conn-metrics" type="button" title="${escapeHtml(this.host.t("Metrics"))}" style="padding:4px 8px; font-size:0.75rem;">
              <i class="bi bi-speedometer2"></i>
            </button>
          </div>
        `;

        card.querySelector(".btn-conn-disp")?.addEventListener("click", () => {
          this.callbacks.onOpenComponent?.(comp, "display");
        });
        card.querySelector(".btn-conn-term")?.addEventListener("click", () => {
          this.callbacks.onOpenComponent?.(comp, "terminal");
        });
        card.querySelector(".btn-conn-logs")?.addEventListener("click", () => {
          this.callbacks.onOpenComponent?.(comp, "logs");
        });
        card.querySelector(".btn-conn-metrics")?.addEventListener("click", () => {
          this.callbacks.onOpenComponent?.(comp, "metrics");
        });

        instancesGrid.appendChild(card);
      }
    }
    inner.appendChild(instancesSection);
  }

  destroy() {
    this.container?.remove();
  }
}
