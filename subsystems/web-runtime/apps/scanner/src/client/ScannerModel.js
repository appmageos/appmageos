import { contractError } from "@appmage/app-sdk";

/**
 * Pure domain state and operation engine for Document Scanner.
 * Decoupled from direct DOM rendering and shared between human UI and agent contract.
 */
export class ScannerModel {
  constructor(initial = {}) {
    this.listeners = new Set();
    this.scanners = [];
    this.selectedDevice = null;
    this.resolution = 300;
    this.mode = "Color";
    this.isScanning = false;
    this.statusText = "";
    this.lastScan = null;
    this.lastRefreshError = null;
    this.delegate = initial.delegate || null;

    if (Array.isArray(initial.scanners)) {
      this.setScanners(initial.scanners);
    }
    if (initial.selectedDevice) {
      this.selectedDevice = String(initial.selectedDevice);
    }
    if (initial.resolution) {
      this.resolution = Number(initial.resolution);
    }
    if (initial.mode) {
      this.mode = String(initial.mode);
    }
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(eventType) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener({ type: eventType, state });
      } catch {
        // Observer failure must not corrupt domain state
      }
    }
  }

  getState() {
    return {
      scanners: this.scanners.map(s => ({ ...s })),
      scannerCount: this.scanners.length,
      selectedDevice: this.selectedDevice,
      resolution: this.resolution,
      mode: this.mode,
      isScanning: this.isScanning,
      statusText: this.statusText,
      lastScan: this.lastScan ? { ...this.lastScan } : null,
      lastRefreshError: this.lastRefreshError
    };
  }

  getDevices() {
    return this.scanners.map(s => ({ ...s }));
  }

  setScanners(scanners = []) {
    this.scanners = (scanners || []).map(s => ({
      device: String(s.device || ""),
      vendor: String(s.vendor || ""),
      model: String(s.model || ""),
      type: String(s.type || "")
    })).filter(s => s.device && !s.device.startsWith("v4l:"));

    if (this.scanners.length > 0) {
      const exists = this.scanners.some(s => s.device === this.selectedDevice);
      if (!exists) {
        this.selectedDevice = this.scanners[0].device;
      }
    } else {
      this.selectedDevice = null;
    }
    this.notify("scanners");
    this.delegate?.onRender?.();
  }

  selectDevice(device) {
    if (typeof device !== "string" || !device.trim()) {
      throw contractError("INVALID_COMMAND_INPUT", "Device identifier must be a non-empty string");
    }
    const clean = device.trim();
    if (this.scanners.length > 0) {
      const match = this.scanners.find(s => s.device === clean);
      if (!match) {
        throw contractError("SCANNER_DEVICE_NOT_FOUND", `Scanner device not found: ${clean}`);
      }
    }
    this.selectedDevice = clean;
    this.notify("device-selected");
    this.delegate?.onRender?.();
    return { selectedDevice: this.selectedDevice };
  }

  setSettings({ resolution, mode } = {}) {
    let changed = false;
    if (resolution !== undefined) {
      if (!Number.isInteger(resolution) || resolution < 75 || resolution > 1200) {
        throw contractError("INVALID_COMMAND_INPUT", `Resolution must be an integer between 75 and 1200 DPI: ${resolution}`);
      }
      this.resolution = resolution;
      changed = true;
    }
    if (mode !== undefined) {
      if (!["Color", "Gray", "Lineart"].includes(mode)) {
        throw contractError("INVALID_COMMAND_INPUT", `Mode must be one of Color, Gray, Lineart: ${mode}`);
      }
      this.mode = mode;
      changed = true;
    }
    if (changed) {
      this.notify("settings");
      this.delegate?.onRender?.();
    }
    return { resolution: this.resolution, mode: this.mode };
  }

  async refresh() {
    try {
      if (this.delegate?.onGetScanners) {
        const scanners = await this.delegate.onGetScanners();
        this.setScanners(scanners);
      }
      this.lastRefreshError = null;
      return {
        refreshed: true,
        scannerCount: this.scanners.length,
        devices: this.getDevices()
      };
    } catch (error) {
      this.lastRefreshError = error?.message || "Failed to discover scanners";
      throw error;
    }
  }

  async scan({ device, resolution, mode } = {}) {
    if (this.isScanning) {
      throw contractError("SCAN_IN_PROGRESS", "A scan operation is already in progress");
    }

    const targetDevice = device || this.selectedDevice || this.scanners[0]?.device;
    if (!targetDevice) {
      throw contractError("NO_SCANNER_AVAILABLE", "No scanner device available or specified");
    }

    if (this.scanners.length > 0 && !this.scanners.some(s => s.device === targetDevice)) {
      throw contractError("SCANNER_DEVICE_NOT_FOUND", `Specified scanner device not found: ${targetDevice}`);
    }

    const targetResolution = resolution !== undefined ? resolution : this.resolution;
    if (!Number.isInteger(targetResolution) || targetResolution < 75 || targetResolution > 1200) {
      throw contractError("INVALID_COMMAND_INPUT", `Resolution must be an integer between 75 and 1200 DPI: ${targetResolution}`);
    }

    const targetMode = mode !== undefined ? mode : this.mode;
    if (!["Color", "Gray", "Lineart"].includes(targetMode)) {
      throw contractError("INVALID_COMMAND_INPUT", `Mode must be one of Color, Gray, Lineart: ${targetMode}`);
    }

    this.isScanning = true;
    this.statusText = "Scanning…";
    this.notify("scan-started");
    this.delegate?.onRender?.();

    try {
      if (!this.delegate?.onScanDocument) {
        throw new Error("Scan delegate not implemented");
      }
      const result = await this.delegate.onScanDocument({
        device: targetDevice,
        resolution: targetResolution,
        mode: targetMode
      });

      let verified = false;
      if (this.delegate?.onGetScanArtifactStatus && result?.path) {
        const fileName = result.path.split("/").pop();
        const artifactStatus = await this.delegate.onGetScanArtifactStatus({ fileName });
        verified = Boolean(artifactStatus?.exists && artifactStatus?.validPngHeader);
      } else {
        verified = Boolean(result?.success && result?.path);
      }

      this.lastScan = {
        path: result.path,
        fileBytes: result.fileBytes || 0,
        verified,
        device: targetDevice,
        resolution: targetResolution,
        mode: targetMode,
        timestamp: Date.now()
      };
      this.statusText = `Saved to ${result.path}`;
      this.notify("scan-completed");
      return {
        success: true,
        path: result.path,
        fileBytes: result.fileBytes || 0,
        verified
      };
    } catch (error) {
      this.statusText = error?.message || "Scan failed";
      this.notify("scan-failed");
      throw error;
    } finally {
      this.isScanning = false;
      this.delegate?.onRender?.();
    }
  }
}
