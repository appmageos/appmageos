import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { ScannerModel } from "../ScannerModel.js";

const empty = {
  type: "object",
  additionalProperties: false
};

const deviceSelectSchema = {
  type: "object",
  properties: {
    device: {
      type: "string",
      maxLength: 256
    }
  },
  required: ["device"],
  additionalProperties: false
};

const settingsSchema = {
  type: "object",
  properties: {
    resolution: {
      type: "integer",
      minimum: 75,
      maximum: 1200
    },
    mode: {
      type: "string",
      enum: ["Color", "Gray", "Lineart"]
    }
  },
  additionalProperties: false
};

const scanSchema = {
  type: "object",
  properties: {
    device: {
      type: "string",
      maxLength: 256
    },
    resolution: {
      type: "integer",
      minimum: 75,
      maximum: 1200
    },
    mode: {
      type: "string",
      enum: ["Color", "Gray", "Lineart"]
    }
  },
  additionalProperties: false
};


export class OsScannerApp extends OsAppShellBase {
  readScannerState = state({
    id: "scanner.state",
    description: "Read current Scanner state, device count, selected scanner, resolution, mode, and scanning status.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => { const snapshot = this.model.getState(); return {...snapshot, scanners:snapshot.scanners.slice(0,128), truncated:snapshot.scanners.length > 128}; });

  readDevices = state({
    id: "scanner.devices",
    description: "List discovered SANE scanner devices and their model, vendor, and connection types.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getDevices().slice(0,128));

  refreshDevices = command({
    id: "scanner.refresh", risk: "local-write",
    description: "Refresh scanner devices and update discovered peripheral list.",
    inputSchema: empty,
    verify: (_payload, result) => ({
          passed: Boolean(result?.refreshed),
          refreshed: true,
          scannerCount: result?.scannerCount ?? 0
        })
  }, async () => this.model.refresh());

  selectScanner = command({
    id: "scanner.device.select", risk: "local-write",
    description: "Select an active discovered scanner device for document scanning.",
    inputSchema: deviceSelectSchema,
    verify: (payload, result) => ({
          passed: result?.selectedDevice === payload.device,
          selectedDevice: result?.selectedDevice
        })
  }, async (payload) => this.model.selectDevice(payload.device));

  configureScan = command({
    id: "scanner.settings.set", risk: "local-write",
    description: "Configure scan resolution (150, 300, 600 DPI) and color mode (Color, Gray, Lineart).",
    inputSchema: settingsSchema,
    verify: (payload, result) => ({
          passed: (payload.resolution === undefined || result?.resolution === payload.resolution) &&
                  (payload.mode === undefined || result?.mode === payload.mode),
          resolution: result?.resolution,
          mode: result?.mode
        })
  }, async (payload) => this.model.setSettings(payload));

  scanDocument = command({
    id: "scanner.document.scan", risk: "local-write",
    description: "Scan one page from the selected scanner device and verify the saved PNG in ~/Pictures/Scans.",
    inputSchema: scanSchema,
    verify: (_payload, result) => ({
          passed: Boolean(result?.success && result?.path),
          path: result?.path,
          fileBytes: result?.fileBytes,
          verified: Boolean(result?.verified)
        })
  }, async (payload) => this.model.scan(payload));


  static styles = `${OsAppShellBase.styles}
    .peripheral-app { padding: 24px; height: 100%; overflow: auto; background: var(--bs-body-bg); color: var(--bs-body-color); }
    .peripheral-section-title { margin-top: 16px; margin-bottom: 8px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--bs-secondary-color); }
    .peripheral-list { display: flex; flex-direction: column; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); overflow: hidden; margin-bottom: 16px; background: color-mix(in srgb, var(--os-scrim-color) 5%, transparent); }
    .peripheral-row { display: flex; align-items: center; gap: 14px; padding: 12px 16px; border-bottom: 1px solid var(--bs-border-color-translucent); }
    .peripheral-row:last-child { border: 0; }
    .peripheral-row.selected { background: var(--os-hover-bg, rgba(127, 127, 127, 0.1)); }
    .peripheral-row > i { font-size: 1.5rem; color: var(--bs-primary); }
    .peripheral-row > span { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .peripheral-row strong { font-size: 0.875rem; }
    .peripheral-row small { font-size: 0.75rem; color: var(--bs-secondary-color); }
    .peripheral-row select { border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); padding: 4px 8px; background: var(--bs-body-bg); color: inherit; font-size: 0.875rem; }
    .peripheral-actions { display: flex; gap: 8px; }
    .peripheral-btn { border: 1px solid var(--bs-border-color); border-radius: var(--os-button-radius); padding: 6px 14px; background: var(--bs-secondary-bg); color: inherit; font-size: var(--os-button-size); font-weight: var(--os-button-weight); cursor: pointer; transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .peripheral-btn:hover { background: var(--os-hover-bg, rgba(127, 127, 127, 0.15)); }
    .peripheral-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .peripheral-empty { padding: 20px; text-align: center; font-size: 0.8125rem; color: var(--bs-secondary-color); margin: 0; }
    .peripheral-status { margin-top: 12px; font-size: 0.875rem; color: var(--bs-secondary-color); min-height: 1.25rem; }
  `;

  constructor(config = {}) {
    super({ appId: "org.appmage.Scanner", tabsEnabled: false, titlebar: (app) => app.titlebarSpec(), ...config });
    this.applyStyles("OsScannerApp-style", this.constructor.styles);

    this.model = config.model || new ScannerModel({
      delegate: {
        onGetScanners: async () => this.rpc("SystemRpc.getScanners"),
        onScanDocument: async (params) => this.rpc("SystemRpc.scanDocument", params),
        onGetScanArtifactStatus: async (params) => this.rpc("SystemRpc.getScanArtifactStatus", params)
      }
    });

    this._unsubscribeModel = null;
  }

  /** The window title names the app; Refresh (scanner.refresh) is the one title bar action. */
  titlebarSpec() {
    return {
      title: { text: () => "Scanner" },
      trailing: [{ id: "scanner.refresh", kind: "button", command: "scanner.refresh", icon: "arrow-clockwise", label: "Refresh scanners", priority: 80 }]
    };
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Scanner"));
    this.setMenuModel([
      { label: this.t("Refresh scanners"), icon: "arrow-clockwise", action: () => this.refresh() },
      { label: this.t("Close"), icon: "x-lg", action: () => window.AppMageWindow?.control("close") }
    ]);

    this.root = this.el("main", "peripheral-app");
    this.workspaceHost.append(this.root);

    this._unsubscribeModel = this.model.subscribe(() => this.renderContent());
    await this.refresh();
  }

  async refresh() {
    try {
      return await this.applicationContract.execute("scanner.refresh");
    } catch {
      this.renderContent();
    }
  }

  renderContent() {
    if (!this.root) return;
    this.releaseCommandBindings(this.root);
    this.root.replaceChildren();

    const state = this.model.getState();
    const scanners = state.scanners;

    // Scanner List
    const list = this.el("div", "peripheral-list");
    if (scanners.length === 0) {
      const empty = this.el("p", "peripheral-empty", this.t("No scanner discovered. Ensure the HP printer is online on this network."));
      list.append(empty);
    } else {
      for (const scanner of scanners) {
        const row = this.el("div", `peripheral-row${scanner.device === state.selectedDevice ? " selected" : ""}`);
        row.dataset.device = scanner.device;
        row.onclick = (e) => {
          if (e.target.tagName !== "SELECT" && e.target.tagName !== "BUTTON") {
            this.selectScanner({device:scanner.device}).catch(error => this.log.warn("Scanner selection failed", {code:error.code}));
          }
        };

        const icon = this.el("i", "bi bi-images");
        const info = this.el("span");
        info.innerHTML = `<strong>${this.escapeHtml(scanner.vendor)} ${this.escapeHtml(scanner.model)}</strong><small>${this.escapeHtml(scanner.type)}</small>`;

        const resSelect = this.el("select");
        resSelect.setAttribute("data-resolution", "");
        for (const res of [150, 300, 600]) {
          const opt = this.el("option", null, String(res));
          if (res === state.resolution) opt.selected = true;
          resSelect.append(opt);
        }
        resSelect.onchange = () => {
          this.configureScan({ resolution: Number(resSelect.value) }).catch(error => this.log.warn("Scanner settings failed", {code:error.code}));
        };

        const modeSelect = this.el("select");
        modeSelect.setAttribute("data-mode", "");
        for (const m of ["Color", "Gray", "Lineart"]) {
          const opt = this.el("option", null, this.t(m));
          opt.value = m;
          if (m === state.mode) opt.selected = true;
          modeSelect.append(opt);
        }
        modeSelect.onchange = () => {
          this.configureScan({ mode: modeSelect.value }).catch(error => this.log.warn("Scanner settings failed", {code:error.code}));
        };

        const scanBtn = this.el("button", "peripheral-btn", this.t("Scan"));
        scanBtn.setAttribute("data-scan", scanner.device);
        if (state.isScanning) scanBtn.disabled = true;

        this.bindCommand(scanBtn, {
          commandId: "scanner.document.scan",
          input: () => ({
            device: scanner.device,
            resolution: Number(resSelect.value),
            mode: modeSelect.value
          })
        });

        row.append(icon, info, resSelect, modeSelect, scanBtn);
        list.append(row);
      }
    }
    this.root.append(list);

    // Status
    const status = this.el("p", "peripheral-status");
    status.setAttribute("data-status", "");
    status.textContent = state.statusText;
    this.root.append(status);
  }

  destroy() {
    if (this._unsubscribeModel) {
      this._unsubscribeModel();
      this._unsubscribeModel = null;
    }
    super.destroy();
  }
}
