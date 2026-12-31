
import { escapeHtml } from "@appmage/app-sdk";
import { storageGb } from "../dialogs/MachinesGrowStorageDialog.js";
/**
 * MachinesImagesView — Cached Images Catalog with Launch and Delete
 */
export class MachinesImagesView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.images = [];
    this.unread = []; // "container", "vm", "system-container": kinds whose engine didn't answer
    this.storage = null; // the last answer of MachinesResourceRpc.getStorage, or { refused: sentence }
    this.filterCategory = "all"; // "all" | "vm" | "system-container" | "container"
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-env-view";
    this.container.style.cssText = "padding:24px 32px; overflow-y:auto; flex:1;";
    parentEl.appendChild(this.container);
    this.render();
  }

  setImages(images, unread = []) {
    this.images = images || [];
    this.unread = unread;
    this.render();
    this.loadStorage();
  }

  async loadStorage() {
    try { this.storage = await this.host.rpc("MachinesResourceRpc.getStorage"); }
    catch (error) {
      this.host.log?.warn("The storage could not be read", { error: error.message });
      this.storage = { refused: this.host.refusal(error, "The storage for machines could not be read.") };
    }
    this.renderStorage();
  }

  /** The space virtual machines and system containers share. Drawn by itself, so the list and its scroll position stay. */
  renderStorage() {
    const el = this.container?.querySelector(".machines-storage");
    if (!el) return;
    const t = (text, values) => escapeHtml(this.host.t(text, values));
    const s = this.storage;
    el.hidden = !s;
    if (!s) return;
    if (s.refused) { el.innerHTML = `<p role="status">${escapeHtml(s.refused)}</p>`; return; }
    const why = { "not-growable": "It was set up on its own disk, so Machines can't make it larger.", "disk-full": "This computer's disk has no space left to make it larger." }[s.reason];
    el.innerHTML = `
      <div class="machines-storage-row">
        <div class="machines-storage-text"><strong>${t("Storage for virtual machines and system containers")}</strong>
          <p>${escapeHtml(this.host.t("{used} of {size} used, {free} free", { used: storageGb(s.usedBytes), size: storageGb(s.sizeBytes), free: storageGb(s.freeBytes) }))}</p></div>
        ${s.canGrow ? `<button type="button" class="machines-btn machines-btn-secondary action-grow-storage">${t("Make larger…")}</button>` : ""}
      </div>
      <progress max="100" value="${Math.min(100, Math.round(100 * s.usedBytes / s.sizeBytes))}" aria-label="${t("Storage for virtual machines and system containers")}"></progress>
      ${why ? `<p role="note">${t(why)}</p>` : ""}`;
    el.querySelector(".action-grow-storage")?.addEventListener("click", () => this.host.showGrowStorageDialog(this.storage));
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const header = document.createElement("div");
    header.className = "machines-env-header";
    header.style.cssText = "display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; padding-bottom:16px; border-bottom:1px solid var(--machines-border);";
    header.innerHTML = `
      <div class="machines-env-info">
        <h2 class="machines-env-title" style="font-size:1.375rem; font-weight:700; color:var(--os-text-primary); margin:0;">
          ${escapeHtml(this.host.t("Images Catalog"))}
        </h2>
        <p class="machines-env-desc" style="font-size:0.875rem; color:var(--machines-muted); margin:4px 0 0 0;">
          ${escapeHtml(this.host.t("Cached base images shared system-wide across all user accounts. Instances use instant Copy-on-Write snapshots with zero disk duplication."))}</p>
      </div>
      <button type="button" class="machines-btn machines-btn-primary action-pull-img">
        <i class="bi bi-cloud-arrow-down me-1"></i> <span>${escapeHtml(this.host.t("Pull Image"))}</span>
      </button>
    `;
    this.container.appendChild(header);

    header.querySelector(".action-pull-img")?.addEventListener("click", () => {
      this.host.showPullImageDialog?.();
    });

    const storage = document.createElement("section");
    storage.className = "machines-storage";
    storage.hidden = true;
    this.container.appendChild(storage);
    this.renderStorage();

    // Filter pills
    const filterRow = document.createElement("div");
    filterRow.style.cssText = "display:flex; gap:6px; margin-bottom:20px;";
    const filterOptions = [
      { id: "all", label: "All Images" },
      { id: "vm", label: "Virtual Machines" },
      { id: "system-container", label: "System Containers" },
      { id: "container", label: "App Containers" }
    ];
    for (const opt of filterOptions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `machines-btn ${this.filterCategory === opt.id ? "machines-btn-primary" : "machines-btn-ghost"}`;
      btn.style.cssText = "font-size:0.75rem; padding:4px 10px; border-radius:var(--os-radius-pill);";
      btn.textContent = this.host.t(opt.label);
      btn.addEventListener("click", () => {
        this.filterCategory = opt.id;
        this.render();
      });
      filterRow.appendChild(btn);
    }
    this.container.appendChild(filterRow);

    const displayImages = this.images || [];

    const filtered = this.filterCategory === "all"
      ? displayImages
      : displayImages.filter(img => {
          if (this.filterCategory === "vm") return img.type === "vm" || img.runtimeType === "incus-vm";
          if (this.filterCategory === "system-container") return img.type === "system-container" || img.runtimeType === "incus-container";
          if (this.filterCategory === "container") return img.type === "container" || img.runtimeType === "podman";
          return (img.type || img.category) === this.filterCategory;
        });

    const missing = this.unread.filter(kind => this.filterCategory === "all" || kind === this.filterCategory);
    if (missing.length) {
      const note = document.createElement("p");
      note.className = "machines-images-unread";
      note.setAttribute("role", "status");
      note.style.cssText = "margin:0 0 16px; font-size:0.875rem;";
      note.textContent = [missing.includes("container") && "The images of app containers could not be read, so they are missing here.",
        missing.some(kind => kind !== "container") && "The images of virtual machines and system containers could not be read, so they are missing here."]
        .filter(Boolean).map(text => this.host.t(text)).join(" ");
      this.container.appendChild(note);
    }

    const grid = document.createElement("div");
    grid.className = "machines-card-grid";
    grid.style.cssText = "display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:16px;";

    if (filtered.length === 0 && missing.length) {
      grid.hidden = true;
    } else if (filtered.length === 0) {
      grid.innerHTML = `
        <div style="grid-column:1 / -1; padding:48px 24px; text-align:center; color:var(--machines-muted); font-size:0.875rem;">
          <i class="bi bi-inbox" style="font-size:2rem; display:block; margin-bottom:8px; opacity:0.6;"></i>
          ${escapeHtml(this.host.t("No images found for the selected category."))}
        </div>
      `;
    } else {
      for (const img of filtered) {
        const card = document.createElement("div");
        card.className = "machines-card";
        card.style.cssText = "background:var(--machines-card-bg, var(--os-surface-1)); border:1px solid var(--machines-border); border-radius:var(--os-radius-sm); padding:18px; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 2px 8px color-mix(in srgb, var(--os-shadow-color) 4%, transparent);";

        const isVm = img.type === "vm" || img.runtimeType === "incus-vm";
        const isSysContainer = img.type === "system-container" || img.runtimeType === "incus-container";
        const icon = isVm ? "bi-display" : (isSysContainer ? "bi-box-seam" : "bi-box");
        const typeLabel = isVm ? "Virtual Machine" : (isSysContainer ? "System Container" : "App Container");
        const isCached = img.isCached ?? (img.status === "cached");
        const needsIso = img.source?.type === "iso";   // starts from the person's own file: nothing to download

        const statusBadge = isCached
          ? `<span style="font-size:0.6875rem; background:color-mix(in srgb, var(--os-success) 16%, transparent); color:var(--os-success); border:1px solid color-mix(in srgb, var(--os-success) 30%, transparent); padding:2px 8px; border-radius:var(--os-radius-pill); font-weight:600; display:inline-flex; align-items:center; gap:4px;">
              <i class="bi bi-check2-circle"></i> ${escapeHtml(this.host.t("Locally Cached"))}
            </span>`
          : needsIso ? `<span class="machines-env-badge" style="font-size:0.6875rem;">${escapeHtml(this.host.t("ISO file needed"))}</span>`
          : `<span style="font-size:0.6875rem; background:var(--machines-accent-surface, rgba(99,102,241,0.12)); color:var(--machines-primary, var(--os-accent)); border:1px solid var(--machines-accent-border, rgba(99,102,241,0.25)); padding:2px 8px; border-radius:var(--os-radius-pill); font-weight:600; display:inline-flex; align-items:center; gap:4px;">
              <i class="bi bi-cloud-arrow-down"></i> ${escapeHtml(this.host.t("Catalog (On-demand)"))}
            </span>`;

        card.innerHTML = `
          <div>
            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
              <div style="display:flex; align-items:center; gap:10px;">
                <div style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:var(--machines-accent-surface, rgba(99, 102, 241, 0.12)); color:var(--machines-primary, var(--os-accent, #6366f1)); display:flex; align-items:center; justify-content:center; font-size:1.125rem;">
                  <i class="bi ${icon}"></i>
                </div>
                <div>
                  <div style="font-size:0.875rem; font-weight:700; color:var(--os-text-primary); line-height:1.2; font-family:var(--os-font-mono, monospace);" data-i18n-skip>
                    ${escapeHtml(img.name || img.id)}
                  </div>
                  <div style="font-size:0.6875rem; color:var(--machines-muted); margin-top:2px;">
                    ${escapeHtml(this.host.t(typeLabel))} • ${escapeHtml(img.tag || "latest")}
                  </div>
                </div>
              </div>
              ${statusBadge}
            </div>

            <p style="font-size:0.75rem; color:var(--machines-muted); margin:6px 0 10px 0; line-height:1.4;" data-i18n-skip>
              ${escapeHtml(img.description || "")}
            </p>

            <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.6875rem; color:var(--machines-muted); margin-top:6px;">
              <span>${escapeHtml(this.host.t("Footprint:"))} <strong style="color:var(--os-text-primary);">${escapeHtml(img.sizeString || "—")}</strong></span>
              <span style="color:var(--machines-primary, var(--os-accent)); font-weight:500;">
                <i class="bi bi-layers me-1"></i>${isCached ? escapeHtml(this.host.t("CoW Ready")) : escapeHtml(this.host.t("Lazy Pulled"))}
              </span>
            </div>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center; padding-top:12px; border-top:1px solid var(--machines-border); margin-top:12px;">
            ${isCached
              ? `<button type="button" class="machines-btn machines-btn-ghost action-delete" style="font-size:0.75rem; padding:4px 8px; color:var(--bs-danger, #ef4444);">
                  <i class="bi bi-trash me-1"></i> ${escapeHtml(this.host.t("Delete"))}
                </button>`
              : needsIso ? "<span></span>"
              : `<button type="button" class="machines-btn machines-btn-ghost action-pull" style="font-size:0.75rem; padding:4px 8px;">
                  <i class="bi bi-cloud-arrow-down me-1"></i> ${escapeHtml(this.host.t("Pull"))}
                </button>`
            }
            <button type="button" class="machines-btn machines-btn-primary action-launch" ${img.names?.length || img.source ? "" : "hidden"} style="font-size:0.75rem; padding:5px 12px;">
              <i class="bi bi-play-fill me-1"></i> ${escapeHtml(this.host.t("Launch Instance"))}
            </button>
          </div>
        `;

        card.querySelector(".action-launch")?.addEventListener("click", () => {
          if (isVm) this.host.showCreateVmDialog(null, null, img);
          else if (isSysContainer) this.host.showCreateSystemContainerDialog(null, null, img);
          else this.host.showCreateContainerDialog(null, null, img);
        });

        const pullBtn = card.querySelector(".action-pull");
        pullBtn?.addEventListener("click", async () => {
          pullBtn.disabled = true;   // how far it is stands at the bottom of the window
          const reference = isVm || isSysContainer ? `images:${img.names[0]}` : img.source.reference;
          if (!await this.host.runCommand("machines.image.pull", { type: img.type, reference })) pullBtn.disabled = false;
        });

        card.querySelector(".action-delete")?.addEventListener("click", async () => {
          const confirmed = await this.host.confirmDestructive(this.host.t("Delete the image {name} from this computer?", { name: img.name || img.id }), { title: "Delete Image", isDestructive: true });
          if (confirmed) {
            await this.host.deleteImage?.(img.type, img.id);
          }
        });

        grid.appendChild(card);
      }
    }

    this.container.appendChild(grid);
  }

  destroy() {
    this.container?.remove();
  }
}
