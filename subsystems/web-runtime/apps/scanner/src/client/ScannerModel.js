import { contractError } from "@appmage/app-sdk";

export const MODES = Object.freeze(["Color", "Gray", "Lineart"]);
export const PAGE_SIZES = Object.freeze(["a4", "letter", "legal", "a5", "full"]);
export const KINDS = Object.freeze(["png", "pdf"]);
/** Offered until the scanner has said what it can do. */
const USUAL = Object.freeze({ modes: MODES, resolutions: [150, 300, 600], sources: [], pageSizes: false });
/** A command waits this long for its scan; a longer one goes on and `scanner.state` tells how. */
const COMMAND_WAIT_MS = 20_000, POLL_MS = 600, POLL_FAILURES = 10;
const running = scan => ["scanning", "saving"].includes(scan?.status);

/**
 * State and operations of Scanner, shared by the window and the Assistant. The scan itself and the document it
 * makes live in the session (SystemRpc's scan desk): the model asks how they stand.
 */
export class ScannerModel {
  constructor(initial = {}) {
    this.listeners = new Set();
    this.scanners = [];
    this.selectedDevice = initial.selectedDevice ? String(initial.selectedDevice) : null;
    this.options = null;
    this.resolution = initial.resolution ? Number(initial.resolution) : 300;
    this.mode = initial.mode ? String(initial.mode) : "Color";
    this.source = null;
    this.pageSize = PAGE_SIZES.includes(initial.pageSize) ? initial.pageSize : "a4";
    this.kind = "png";
    this.scan = null;
    this.document = null;
    this.unsavedPages = 0;
    this.searching = false;
    this.lastRefreshError = null;
    this.delegate = initial.delegate || null;
    this.wait = initial.wait || (ms => new Promise(resolve => { setTimeout(resolve, ms)?.unref?.(); }));
    if (Array.isArray(initial.scanners)) this.setScanners(initial.scanners);
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(type) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try { listener({ type, state }); } catch { /* one listener's failure is not the others' */ }
    }
  }

  get isScanning() { return running(this.scan); }

  getState() {
    return {
      scanners: this.getDevices(), scannerCount: this.scanners.length, selectedDevice: this.selectedDevice,
      searching: this.searching, lastRefreshError: this.lastRefreshError,
      offered: { ...(this.options || USUAL) }, offeredKnown: Boolean(this.options),
      resolution: this.resolution, mode: this.mode, source: this.source, pageSize: this.pageSize, kind: this.kind,
      isScanning: this.isScanning, scan: this.scan && { ...this.scan }, unsavedPages: this.unsavedPages,
      document: this.document && { ...this.document, pages: this.document.pages.map(page => ({ ...page })) }
    };
  }

  getDevices() { return this.scanners.map(scanner => ({ ...scanner })); }

  setScanners(scanners = []) {
    this.scanners = (scanners || []).map(({ device, vendor, model, type }) => ({ device: String(device || ""), vendor: String(vendor || ""), model: String(model || ""), type: String(type || "") }))
      .filter(scanner => scanner.device && !scanner.device.startsWith("v4l:"));
    if (!this.scanners.some(scanner => scanner.device === this.selectedDevice)) this.choose(this.scanners[0]?.device || null);
    this.notify("scanners");
  }

  choose(device) {
    this.selectedDevice = device;
    this.options = this.source = null;
  }

  known(device) {
    if (typeof device !== "string" || !device.trim()) throw contractError("INVALID_COMMAND_INPUT", "Device identifier must be a non-empty string");
    const clean = device.trim();
    if (this.scanners.length && !this.scanners.some(scanner => scanner.device === clean)) throw contractError("SCANNER_DEVICE_NOT_FOUND", `Scanner device not found: ${clean}`);
    return clean;
  }

  /** As in the window: the scanner and the settings stay as they are while one scans. */
  refuseWhileScanning() { if (this.isScanning) throw contractError("SCAN_IN_PROGRESS", "A scan is running; wait for its end or cancel it first"); }

  selectDevice(device) {
    this.refuseWhileScanning();
    const clean = this.known(device);
    if (clean !== this.selectedDevice) this.choose(clean);
    this.notify("device-selected");
    return { selectedDevice: this.selectedDevice };
  }

  /** Asks the chosen scanner what it can do, and leaves settings it doesn't have. */
  async loadOptions() {
    const device = this.selectedDevice;
    if (!device || this.options || !this.delegate?.onGetOptions) return;
    const options = await this.delegate.onGetOptions(device);
    if (device !== this.selectedDevice || !options) return;
    this.options = { modes: options.modes?.length ? options.modes : MODES, resolutions: options.resolutions?.length ? options.resolutions : USUAL.resolutions, sources: options.sources || [], pageSizes: options.pageSizes === true };
    const { modes, resolutions, sources } = this.options;
    if (!modes.includes(this.mode)) this.mode = modes[0];
    if (!resolutions.includes(this.resolution)) this.resolution = [...resolutions].sort((a, b) => Math.abs(a - this.resolution) - Math.abs(b - this.resolution))[0];
    if (!sources.some(source => source.name === this.source)) this.source = (sources.find(source => !source.feeder) || sources[0])?.name || null;
    this.notify("options");
  }

  /** Refuses what isn't a setting, or isn't one of this scanner's. */
  checked({ resolution, mode, source, pageSize, kind }) {
    const offered = this.options;
    const one = (value, list, name) => { if (value !== undefined && !list.includes(value)) throw contractError("INVALID_COMMAND_INPUT", `${name} must be one of ${list.join(", ")}: ${value}`); };
    if (resolution !== undefined && (!Number.isInteger(resolution) || resolution < 75 || resolution > 1200)) throw contractError("INVALID_COMMAND_INPUT", `Resolution must be an integer between 75 and 1200 DPI: ${resolution}`);
    if (offered) one(resolution, offered.resolutions, "Resolution");
    one(mode, offered?.modes || MODES, "Mode");
    if (offered) one(source, offered.sources.map(item => item.name), "Source");
    one(pageSize, PAGE_SIZES, "Page size");
    one(kind, KINDS, "Kind");
    return Object.fromEntries(Object.entries({ resolution, mode, source, pageSize, kind }).filter(([, value]) => value !== undefined));
  }

  setSettings(settings = {}) {
    this.refuseWhileScanning();
    const checked = this.checked(settings);
    Object.assign(this, checked);
    if (Object.keys(checked).length) this.notify("settings");
    const { resolution, mode, source, pageSize, kind } = this;
    return { resolution, mode, source, pageSize, kind };
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.search().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async search() {
    this.searching = true;
    this.notify("searching");
    try {
      if (this.delegate?.onGetScanners) this.setScanners(await this.delegate.onGetScanners());
      this.lastRefreshError = null;
      return { refreshed: true, scannerCount: this.scanners.length, devices: this.getDevices() };
    } catch (error) {
      this.lastRefreshError = String(error?.code || "SCANNERS_UNREADABLE").slice(0, 64);
      throw error;
    } finally {
      this.searching = false;
      this.notify("searched");
    }
  }

  take(answer) {
    this.scan = answer?.scan || null;
    this.document = answer?.document || null;
    this.unsavedPages = answer?.unsavedPages || 0;
  }

  /** A window opened during a scan, or after one, shows it. */
  async catchUp() {
    if (!this.delegate?.onGetScanState) return;
    const answer = await this.delegate.onGetScanState();
    if (this.isScanning && !this.scan.id) return;   // a scan has begun here meanwhile; the session doesn't know it yet
    this.take(answer);
    this.notify("scan");
    if (this.isScanning) this.follow();
  }

  /** Asks until the scan has ended. One loop, whoever waits for it. */
  follow() {
    this.following ||= this.poll().finally(() => { this.following = null; });
    return this.following;
  }

  async poll() {
    for (let failures = 0; this.isScanning && !this.destroyed;) {
      await this.wait(POLL_MS);
      if (this.destroyed) return;
      try { this.take(await this.delegate.onGetScanState()); failures = 0; }
      catch { if ((failures += 1) >= POLL_FAILURES) this.scan = { ...this.scan, status: "failed", code: "SCAN_STATE_UNKNOWN" }; }
      this.notify("scan");
    }
  }

  async scanPage({ device, addPage = false, ...settings } = {}) {
    if (this.isScanning) throw contractError("SCAN_IN_PROGRESS", "A scan operation is already in progress");
    const target = device ? this.known(device) : this.selectedDevice || this.scanners[0]?.device;
    if (!target) throw contractError("NO_SCANNER_AVAILABLE", "No scanner device available or specified");
    if (target !== this.selectedDevice) this.selectDevice(target);
    this.checked(settings);
    if (addPage && this.document?.kind !== "pdf") throw contractError("SCAN_DOCUMENT_GONE", "There is no PDF at hand to add a page to; scan with kind pdf first");
    if (!this.delegate?.onScanDocument) throw contractError("CONTROL_NOT_ACTIONABLE", "Scanning is unavailable");
    // One time for all of it: asking the scanner what it can do takes long too.
    const work = this.runScan(target, addPage, settings);
    const result = await Promise.race([work, this.wait(COMMAND_WAIT_MS).then(() => null)]);
    if (result) return result;
    work.catch(() => {});   // the state tells it
    return { started: true, finished: false, note: "Still scanning; scanner.state tells how it goes" };
  }

  async runScan(target, addPage, settings) {
    const begun = this.scan = { status: "scanning", page: 1, progress: null, pagesAdded: 0 };
    this.notify("scan");
    try {
      // The first scan can come before the scanner has said what it can do.
      await this.loadOptions().catch(() => {});
      if (this.scan !== begun) return { started: true, finished: true, cancelled: true };
      begun.asked = true;
      const { resolution, mode, source, pageSize, kind } = { resolution: this.resolution, mode: this.mode, source: this.source, pageSize: this.pageSize, kind: this.kind, ...this.checked(settings) };
      this.take(await this.delegate.onScanDocument({ device: target, resolution, mode, pageSize, kind: addPage ? "pdf" : kind, ...(source ? { source } : {}), ...(addPage ? { addTo: this.document.id } : {}) }));
    } catch (error) {
      if (error?.code === "SCAN_IN_PROGRESS") {   // another window's scan: this one didn't begin, so that one is shown
        this.scan = null;
        await this.catchUp().catch(() => {});
        if (this.scan) throw error;
      }
      this.scan = { status: "failed", code: error?.code === "INVALID_COMMAND_INPUT" ? "SCAN_SETTING_UNSUPPORTED" : error?.code || "SCAN_FAILED", pagesAdded: 0 };
      this.notify("scan");
      throw error;
    }
    this.notify("scan");
    await this.follow();
    const { scan, document } = this;
    if (scan?.status === "cancelled") return { started: true, finished: true, cancelled: true };
    if (scan?.status !== "done") throw contractError(scan?.code || "SCAN_FAILED", scan?.pagesAdded ? `The scan stopped early; ${scan.pagesAdded} pages were saved in ${document?.path}` : "The scan failed");
    return { started: true, finished: true, path: document.path, fileBytes: document.fileBytes, pagesAdded: scan.pagesAdded, pages: document.pages.length };
  }

  async cancelScan() {
    if (!this.isScanning) throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing is being scanned");
    if (!this.scan.id && !this.scan.asked) {   // the scanner is still asked what it can do: nothing has begun
      this.scan = { status: "cancelled", pagesAdded: 0 };
      this.notify("scan");
      return { cancelled: true };
    }
    const answer = await this.delegate.onCancelScan();
    this.take(answer);
    this.notify("scan");
    return { cancelled: answer?.cancelled === true };
  }

  atHand() {
    if (!this.document) throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing has been scanned yet");
    return this.document;
  }

  async removePage(pageId) {
    const document = this.atHand();
    if (!document.pages.some(page => page.id === pageId)) throw contractError("INVALID_COMMAND_INPUT", `No such page: ${pageId}`);
    this.take(await this.delegate.onRemovePage({ documentId: document.id, pageId }));
    this.notify("document");
    return { removed: !this.document?.pages.some(page => page.id === pageId), pages: this.document?.pages.length || 0, path: this.document?.path };
  }

  async saveAgain() {
    if (!this.unsavedPages) throw contractError("CONTROL_NOT_ACTIONABLE", "Every scanned page is saved");
    try { this.take(await this.delegate.onSavePages()); }
    catch (error) { await this.catchUp().catch(() => {}); throw error; }
    this.notify("document");
    return { saved: !this.unsavedPages, path: this.document?.path, pages: this.document?.pages.length || 0 };
  }

  async dropPages() {
    if (!this.unsavedPages) throw contractError("CONTROL_NOT_ACTIONABLE", "Every scanned page is saved");
    this.take(await this.delegate.onDropPages());
    this.notify("document");
    return { dropped: !this.unsavedPages };
  }

  async newDocument() {
    this.take(await this.delegate.onCloseDocument());
    this.notify("document");
    return { closed: !this.document };
  }

  destroy() { this.destroyed = true; this.listeners.clear(); }
}
