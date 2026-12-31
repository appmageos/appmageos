import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";

const GIB = 1024 ** 3;

/** "12.4 GB", counted like the disk sizes everywhere in Machines (1 GB = 1024 MB). */
export function storageGb(bytes) {
  return new Intl.NumberFormat(globalThis.document?.documentElement?.lang || undefined, { style: "unit", unit: "gigabyte", unitDisplay: "short", maximumFractionDigits: 1 }).format(bytes / GIB);
}

/**
 * MachinesGrowStorageDialog — make the storage that virtual machines and system containers share larger (docs/usage.md, "Storage")
 */
export class MachinesGrowStorageDialog extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.app = config.app;
    this.container = config.container || null;
    this.storage = config.storage;
    this.least = Math.floor(this.storage.sizeBytes / GIB) + 1;
    this.most = Math.floor(this.storage.maxSizeBytes / GIB);
  }

  render() {
    if (!this.container) return;
    const t = (text, values) => escapeHtml(this.t(text, values));
    this.container.className = "machines-modal-overlay";
    this.container.innerHTML = `
      <div class="machines-modal" style="width: min(480px, calc(100% - 40px));">
        <div class="machines-modal-header" style="padding:14px 24px;">
          <span style="font-size:1.0625rem; font-weight:700;">${t("Make the storage larger")}</span>
          <button type="button" class="machines-mini-btn" data-action="close" aria-label="${t("Close")}" style="width:26px; height:26px;"><i class="bi bi-x-lg" style="font-size:0.8125rem;" aria-hidden="true"></i></button>
        </div>
        <div class="machines-modal-body" style="padding:18px 24px;">
          <div class="machines-form-group">
            <label class="machines-form-label" for="storage-size">${t("New size (GB)")}</label>
            <input type="number" class="machines-form-input" id="storage-size" min="${this.least}" max="${this.most}" step="1" value="${Math.min(this.most, this.least * 2)}" />
          </div>
          <p class="vm-switch-why">${t("From {least} to {most} GB. It takes space on this computer's disk only as it fills. It can't be made smaller again.", { least: this.least, most: this.most })}</p>
          <p class="storage-said" role="alert" style="color:var(--os-danger); font-size:0.8125rem;"></p>
        </div>
        <div class="machines-modal-footer">
          <button type="button" class="machines-btn machines-btn-secondary" data-action="close">${t("Cancel")}</button>
          <button type="button" class="machines-btn machines-btn-primary action-submit">${t("Make larger")}</button>
        </div>
      </div>`;
    this.container.querySelectorAll("[data-action='close']").forEach(button => button.addEventListener("click", () => this.close()));
    this.container.querySelector(".action-submit").addEventListener("click", () => this.submit());
  }

  say(text) { this.container.querySelector(".storage-said").textContent = text; }

  async submit() {
    const sizeGb = Number(this.container.querySelector("#storage-size").value);
    if (!Number.isInteger(sizeGb) || sizeGb < this.least || sizeGb > this.most) {
      this.say(this.t("Enter a whole number from {least} to {most}.", { least: this.least, most: this.most }));
      return;
    }
    const button = this.container.querySelector(".action-submit");
    button.disabled = true;
    this.say("");
    try {
      await this.app.executeCommand("machines.storage.grow", { sizeGb });
      this.app.loadImages();
      this.close();
    } catch (error) {
      this.log.warn("The storage was not made larger", { code: error.code, message: error.message });
      button.disabled = false;
      this.say(this.app.refusal(error));
    }
  }

  close() {
    this.container?.remove();
    this.destroy();
  }
}
