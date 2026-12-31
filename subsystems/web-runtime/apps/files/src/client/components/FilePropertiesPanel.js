import { DesktopComponentBase } from "@appmage/app-sdk";
import { fileReason } from "@appmage/app-sdk/tasks";

/**
 * What the Permissions section may do for an entry's raw st_mode: an entry that already has setuid, setgid or sticky is
 * shown read only, because Files neither sets nor silently erases special bits.
 */
export function permissionPanelState(rawMode) {
  const mode = Number.isInteger(rawMode) ? rawMode : 0o755;
  const special = mode & 0o7000;
  return { mode: mode & 0o777, special, editable: special === 0, octal: (mode & 0o7777).toString(8).padStart(special ? 4 : 3, "0") };
}

export class FilePropertiesPanel extends DesktopComponentBase {
  static styles = `
    .ofm-properties {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      padding: 12px;
      gap: 12px;
      user-select: text;
      overflow-y: auto;
    }
    .ofm-prop-section {
      display: flex;
      flex-direction: column;
      gap: 6px;
      border-block-end: 1px solid var(--fm-border);
      padding-block-end: 10px;
    }
    .ofm-prop-section:last-child {
      border-block-end: 0;
    }
    .ofm-prop-title {
      font-size: var(--os-text-xs);
      font-weight: 700;
      color: var(--fm-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-block-end: 4px;
    }
    .ofm-prop-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: var(--os-text-xs);
      padding-block: 3px;
    }
    .ofm-prop-label {
      color: var(--fm-text-muted);
    }
    .ofm-prop-val {
      color: var(--fm-text);
      text-align: end;
      word-break: break-all;
      max-inline-size: 70%;
    }
    .ofm-prop-octal {
      width: 64px;
      text-align: center;
      background: color-mix(in srgb, var(--os-scrim-color) 25%, transparent);
      border: 1px solid var(--fm-border);
      color: var(--fm-text);
      border-radius: var(--os-radius-xs);
      font-family: var(--app-font-terminal);
      font-size: var(--os-text-xs);
      padding: 3px;
      outline: none;
    }
    .ofm-prop-octal:focus {
      border-color: var(--fm-primary);
    }

    /* Permissions Chmod grid */
    .ofm-perm-grid {
      display: grid;
      grid-template-columns: 2fr 1fr 1fr 1fr;
      gap: 6px 4px;
      font-size: var(--os-text-xs);
      text-align: center;
      margin-block-start: 4px;
      align-items: center;
    }
    .ofm-perm-header {
      font-weight: 600;
      color: var(--fm-text-muted);
    }
    .ofm-perm-label {
      text-align: start;
      font-weight: 600;
    }
    .ofm-perm-check {
      cursor: pointer;
      width: 14px;
      height: 14px;
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.activeItem = null;
    this._isUpdating = false; // flag to prevent infinite loops during sync
    
    this.applyStyles("FilePropertiesPanel-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("div", "ofm-properties");
    this.clearProperties();
    await super.initialize();
  }

  clearProperties() {
    this.activeItem = null;
    this.container.replaceChildren();
    this.container.style.display = "none";
  }

  async showProperties(item) {
    this.activeItem = item;
    this.container.style.display = "flex";
    this.container.replaceChildren();

    // Section 1: General Info
    const generalSec = this.el("section", "ofm-prop-section");
    const genTitle = this.el("div", "ofm-prop-title", this.t("General"));
    generalSec.appendChild(genTitle);

    const typeDesc = item.isSymlink ? this.t("Symbolic Link") : (item.isDir ? this.t("Folder") : this.app.browser.getFileTypeDesc(item.name));
    generalSec.append(
      this.buildRow(this.t("Location"), item.path),
      this.buildRow(this.t("Type"), typeDesc),
      this.buildRow(this.t("Size"), item.isDir ? "--" : this.app.browser.formatBytes(item.size)),
      this.buildRow(this.t("Modified"), this.app.browser.formatDate(item.mtime))
    );
    
    if (item.isSymlink) {
      generalSec.appendChild(this.buildRow(this.t("Target"), item.symlinkTarget || "--"));
    }
    
    this.container.appendChild(generalSec);

    // Section 2: Permissions (Chmod)
    const permSec = this.el("section", "ofm-prop-section");
    const permTitle = this.el("div", "ofm-prop-title", this.t("Permissions"));
    permSec.appendChild(permTitle);

    // Grid details
    const grid = this.el("div", "ofm-perm-grid");
    grid.append(
      this.el("span", ""),
      this.el("span", "ofm-perm-header", this.t("Read")),
      this.el("span", "ofm-perm-header", this.t("Write")),
      this.el("span", "ofm-perm-header", this.t("Exec"))
    );

    // Extract mode bits (default to 0755 if undefined)
    const permissionState = permissionPanelState(item.mode);
    const modeVal = permissionState.mode;

    // Define permission rows mapping to bit positions
    const rows = [
      { name: "Owner", r: 0o400, w: 0o200, x: 0o100 },
      { name: "Group", r: 0o040, w: 0o020, x: 0o010 },
      { name: "Others", r: 0o004, w: 0o002, x: 0o001 }
    ];

    const checkboxes = {};

    rows.forEach(row => {
      const rowLabel = this.el("span", "ofm-perm-label", this.t(row.name));
      
      const rCheck = this.el("input", "ofm-perm-check");
      rCheck.type = "checkbox";
      rCheck.checked = Boolean(modeVal & row.r);
      
      const wCheck = this.el("input", "ofm-perm-check");
      wCheck.type = "checkbox";
      wCheck.checked = Boolean(modeVal & row.w);
      
      const xCheck = this.el("input", "ofm-perm-check");
      xCheck.type = "checkbox";
      xCheck.checked = Boolean(modeVal & row.x);

      for (const [check, right] of [[rCheck, "Read"], [wCheck, "Write"], [xCheck, "Exec"]]) {
        check.disabled = !permissionState.editable;
        check.setAttribute("aria-label", `${this.t(row.name)}: ${this.t(right)}`);
      }
      checkboxes[row.name] = { r: rCheck, w: wCheck, x: xCheck, masks: row };

      const onCheckboxChange = () => {
        if (this._isUpdating) return;
        this._isUpdating = true;
        
        // Recalculate octal
        let nextMode = 0;
        rows.forEach(r => {
          const cb = checkboxes[r.name];
          if (cb.r.checked) nextMode |= cb.masks.r;
          if (cb.w.checked) nextMode |= cb.masks.w;
          if (cb.x.checked) nextMode |= cb.masks.x;
        });

        const octalString = nextMode.toString(8).padStart(3, "0");
        octalInput.value = octalString;
        
        this._isUpdating = false;
        this.applyPermissions(item.path, octalString);
      };

      rCheck.addEventListener("change", onCheckboxChange);
      wCheck.addEventListener("change", onCheckboxChange);
      xCheck.addEventListener("change", onCheckboxChange);

      grid.append(rowLabel, rCheck, wCheck, xCheck);
    });
    
    permSec.appendChild(grid);

    // Octal representation row
    const octalRow = this.el("div", "ofm-prop-row");
    const octalLabel = this.el("span", "ofm-prop-label", this.t("Octal Notation"));
    
    const octalInput = this.el("input", "ofm-prop-octal");
    octalInput.type = "text";
    octalInput.maxLength = 3;   // exactly three octal digits: what is shown is what is applied
    octalInput.title = permissionState.editable ? this.t("Three octal digits, for example 644") : this.t("This entry has setuid, setgid or sticky bits; its permissions are shown, not editable");
    octalInput.value = permissionState.octal;
    octalInput.disabled = !permissionState.editable;
    
    octalInput.addEventListener("change", () => {
      if (this._isUpdating) return;
      
      const val = octalInput.value.trim();
      if (!/^[0-7]{3}$/.test(val)) {
        // Reset to previous value on invalid entry
        let currentMode = 0;
        rows.forEach(r => {
          const cb = checkboxes[r.name];
          if (cb.r.checked) currentMode |= cb.masks.r;
          if (cb.w.checked) currentMode |= cb.masks.w;
          if (cb.x.checked) currentMode |= cb.masks.x;
        });
        octalInput.value = currentMode.toString(8).padStart(3, "0");
        return;
      }

      this._isUpdating = true;
      const parsedMode = parseInt(val, 8);
      
      // Sync checkboxes
      rows.forEach(r => {
        const cb = checkboxes[r.name];
        cb.r.checked = Boolean(parsedMode & cb.masks.r);
        cb.w.checked = Boolean(parsedMode & cb.masks.w);
        cb.x.checked = Boolean(parsedMode & cb.masks.x);
      });

      this._isUpdating = false;
      this.applyPermissions(item.path, val);
    });

    octalRow.append(octalLabel, octalInput);
    permSec.appendChild(octalRow);
    if (!permissionState.editable) {
      permSec.appendChild(this.buildRow(this.t("Special bits"), this.t("setuid, setgid or sticky is set, so these permissions are read only")));
    }
    this.container.appendChild(permSec);

    // Section 3: Open Association Default app
    if (!item.isDir) {
      const assocSec = this.el("section", "ofm-prop-section");
      const assocTitle = this.el("div", "ofm-prop-title", this.t("Default Application"));
      assocSec.appendChild(assocTitle);

      try {
        const assoc = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: item.path });
        if (this.activeItem !== item) return;   // another file was chosen meanwhile: this row is not about it
        const defaultApp = assoc.apps.find(a => a.id === assoc.defaultAppId);
        
        const row = this.buildRow(this.t("Opens with"), defaultApp ? defaultApp.name : this.t("System Default"));
        assocSec.appendChild(row);
      } catch (error) { this.log.warn("The default app of a file is not known", { code: error?.code }); }
      if (this.activeItem === item && assocSec.children.length > 1) this.container.appendChild(assocSec);
    }
  }

  async applyPermissions(filePath, modeString) {
    try {
      await this.rpc("FileManagerRpc.changePermissions", { filePath, mode: modeString });
      this.app.refreshWorkspace();
    } catch (err) {
      this.log.warn("Permissions not changed", { code: err?.code, error: err?.message });
      await this.alertDialog(this.t("The reason: {reason}.", { reason: fileReason((key, values) => this.t(key, values), err?.code) }), { title: this.t("The permissions could not be changed"), severity: "error", icon: "error" });
      // Re-read workspace to restore original checkbox states
      this.app.refreshWorkspace();
    }
  }

  buildRow(label, val) {
    const row = this.el("div", "ofm-prop-row");
    const lSpan = this.el("span", "ofm-prop-label", label);
    const vSpan = this.el("span", "ofm-prop-val", val);
    row.append(lSpan, vSpan);
    return row;
  }

  render() {
    return this.container;
  }

  async renderElement() {
    return this.container;
  }
}
