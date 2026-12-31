import { contractError, OsAppShellBase, command, state } from "@appmage/app-sdk";
import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";
import { KINDS, MODES, PAGE_SIZES, ScannerModel } from "../ScannerModel.js";

const empty = { type: "object", additionalProperties: false };
const device = { type: "string", maxLength: 256 };
const settings = {
  resolution: { type: "integer", minimum: 75, maximum: 1200 },
  mode: { type: "string", enum: [...MODES] },
  source: { type: "string", maxLength: 128 },
  pageSize: { type: "string", enum: [...PAGE_SIZES] },
  kind: { type: "string", enum: [...KINDS] }
};

const MODE_WORDS = { Color: "Color", Gray: "Gray", Lineart: "Black and white" };
const PAGE_WORDS = { a4: "A4", letter: "Letter", legal: "Legal", a5: "A5", full: "Whole scan area" };
const KIND_WORDS = { png: "Pictures (PNG)", pdf: "Document (PDF)" };
/** What a person reads when something fails; any other code gets the last one. */
const TROUBLE = {
  SCAN_FEEDER_EMPTY: "There is no paper in the document feeder.",
  SCAN_FEEDER_JAMMED: "Paper is stuck in the document feeder.",
  SCANNER_COVER_OPEN: "The scanner's cover is open.",
  SCANNER_BUSY: "The scanner is busy. Try again in a moment.",
  SCANNER_NOT_ALLOWED: "This account isn't allowed to use the scanner.",
  SCANNER_UNREACHABLE: "The scanner can't be reached. Check that it is switched on and connected.",
  SCANNER_SILENT: "The scanner stopped answering. Check that it is switched on and connected.",
  SCAN_DISK_FULL: "The scan couldn't be saved: the disk is full.",
  SCAN_NOT_SAVED: "The scan couldn't be saved in your Pictures folder.",
  SCAN_PAGES_UNSAVED: "The last scan isn't saved yet.",
  SCAN_SETTING_UNSUPPORTED: "The scanner doesn't have one of these settings. Choose others.",
  SCAN_IN_PROGRESS: "A scan is already running.",
  SCAN_DOCUMENT_GONE: "This document isn't open any more. Start a new one.",
  SCAN_TOO_LONG: "The scan was stopped after 500 pages.",
  SCAN_STATE_UNKNOWN: "It isn't known how the scan ended. Look in the Scans folder of your Pictures.",
  PAGE_UNREADABLE: "The scanner sent a page that is damaged.",
  SCAN_FAILED: "The scan didn't finish. Try again."
};
const FAILED = {
  "scanner.document.open": "The scan couldn't be opened.",
  "scanner.document.show-in-files": "Files couldn't be opened.",
  "scanner.page.remove": "The page couldn't be removed.",
  "scanner.scan.cancel": "The scan couldn't be cancelled.",
  "scanner.pages.save": "The pages still couldn't be saved.",
  "scanner.pages.drop": "The pages couldn't be dropped."
};
const LETTER_COUNTRIES = new Set(["US", "CA", "MX", "PH", "CL", "CO", "VE", "GT", "CR", "PA", "PR"]);

/** The paper people use where the person's formats are from. */
export function usualPaper(tag) {
  try { return LETTER_COUNTRIES.has(new Intl.Locale(tag).region) ? "letter" : "a4"; } catch { return "a4"; }
}

export class OsScannerApp extends OsAppShellBase {
  readScannerState = state({
    id: "scanner.state", private: { none: "the scanner, its settings and the pages by number and file, never a page" }, returns: "others",
    description: "Read Scanner's state: scanners found, the chosen one, what it offers, the settings, the running or last scan (status, page, progress in percent, or null when the scanner doesn't tell, code of a failure) and the document at hand with its file and pages; unsavedPages counts pages that could not be saved.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => { const snapshot = this.model.getState(); return { ...snapshot, scanners: snapshot.scanners.slice(0, 128), truncated: snapshot.scanners.length > 128 }; });

  readDevices = state({
    id: "scanner.devices", private: { none: "the scanners found, by model and maker" }, returns: "others",
    description: "List discovered SANE scanner devices and their model, vendor, and connection types.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getDevices().slice(0, 128));

  refreshDevices = command({
    id: "scanner.refresh", risk: "local-write", everyday: true, overlaps: true, timeoutMs: 30_000,
    description: "Search for scanners again. Network scanners can take 20 seconds.",
    inputSchema: empty,
    verify: (_payload, result) => ({ passed: Boolean(result?.refreshed), refreshed: true, scannerCount: result?.scannerCount ?? 0 })
  }, async () => this.model.refresh());

  selectScanner = command({
    id: "scanner.device.select", risk: "local-write", overlaps: true,
    description: "Choose the scanner for the next scans, by its device in scanner.devices. Refused while a scan runs.",
    inputSchema: { type: "object", properties: { device }, required: ["device"], additionalProperties: false },
    verify: (payload, result) => ({ passed: result?.selectedDevice === payload.device, selectedDevice: result?.selectedDevice })
  }, async (payload) => {
    const result = this.model.selectDevice(payload.device);
    this.askOptions();
    return result;
  });

  configureScan = command({
    id: "scanner.settings.set", risk: "local-write", overlaps: true,
    description: "Set how to scan: resolution in DPI, colour mode (Lineart is black and white), source (a name from offered.sources: the glass or the document feeder), page size, and kind: png for a picture per page, pdf for one document. scanner.state's offered lists what this scanner has. Refused while a scan runs.",
    inputSchema: { type: "object", properties: settings, additionalProperties: false },
    verify: (payload, result) => ({ passed: Object.entries(payload).every(([name, value]) => result?.[name] === value), ...result })
  }, async (payload) => this.model.setSettings(payload));

  scanDocument = command({
    id: "scanner.document.scan", risk: "local-write", overlaps: true, timeoutMs: 30_000,
    description: "Scan with the chosen scanner into Pictures/Scans; settings given here count for this scan. The document feeder scans all its pages. addPage true adds to the PDF at hand, otherwise a new file is made. The answer has the file's path; with finished false the scan still runs: read scanner.state until scan.status is done, failed or cancelled before saying it is saved.",
    intents: ["scan a document", "scan several pages into one pdf", "scan this page"],
    inputSchema: { type: "object", properties: { device, ...settings, addPage: { type: "boolean" } }, additionalProperties: false },
    verify: (_payload, result) => ({ passed: result?.finished === false || Boolean(result?.path) || result?.cancelled === true, ...result })
  }, async (payload) => this.model.scanPage(payload));

  cancelScan = command({
    id: "scanner.scan.cancel", risk: "local-write", intents: ["cancel the scan", "stop scanning"], overlaps: true, timeoutMs: 30_000,
    description: "Cancel the running scan. Its pages are dropped; pages scanned before stay.",
    inputSchema: empty,
    verify: (_payload, result) => ({ passed: result?.cancelled === true })
  }, async () => this.model.cancelScan());

  removePage = command({
    id: "scanner.page.remove", risk: "destructive", intents: ["remove a page from the scan"], timeoutMs: 30_000,
    description: "Take one page out of the PDF at hand (its id is in scanner.state's document.pages) and save the PDF again. The last page can't be removed.",
    inputSchema: { type: "object", properties: { pageId: { type: "string", maxLength: 64 } }, required: ["pageId"], additionalProperties: false },
    verify: (_payload, result) => ({ passed: result?.removed === true, pages: result?.pages })
  }, async (payload) => this.model.removePage(payload.pageId));

  savePages = command({
    id: "scanner.pages.save", risk: "local-write", timeoutMs: 30_000,
    description: "Try again to save scanned pages that couldn't be saved (scanner.state's unsavedPages), once there is room on the disk or the folder can be written again. Until then no new scan can begin.",
    inputSchema: empty,
    verify: (_payload, result) => ({ passed: result?.saved === true, path: result?.path })
  }, async () => this.model.saveAgain());

  dropPages = command({
    id: "scanner.pages.drop", risk: "destructive",
    description: "Give up the scanned pages that couldn't be saved. They are gone after that.",
    inputSchema: empty,
    verify: (_payload, result) => ({ passed: result?.dropped === true })
  }, async () => this.model.dropPages());

  newDocument = command({
    id: "scanner.document.new", risk: "local-write", intents: ["start a new scan document"],
    description: "Finish the document at hand, so that the next scan begins a new one. Its file stays in Pictures/Scans.",
    inputSchema: empty,
    verify: (_payload, result) => ({ passed: result?.closed === true })
  }, async () => this.model.newDocument());

  openDocument = command({
    id: "scanner.document.open", risk: "local-write", intents: ["open the scanned document", "open the last scan"],
    description: "Open the last scan in the app for its kind of file.",
    inputSchema: empty,
    verify: (_input, result) => ({ passed: result?.opened === true, path: result?.path })
  }, async () => {
    const { path } = this.model.atHand();
    const reply = await this.rpc("DesktopAppRegistryRpc.openFile", { filePath: path });
    if (reply?.success === false) throw contractError("OPEN_FAILED", "The scan could not be opened");
    return { opened: true, path };
  });

  showDocument = command({
    id: "scanner.document.show-in-files", risk: "local-write", intents: ["where is my scan"],
    description: "Show the folder of the last scan in Files.",
    inputSchema: empty,
    verify: (_input, result) => ({ passed: result?.shown === true, folder: result?.folder })
  }, async () => {
    const { path } = this.model.atHand(), folder = path.slice(0, path.lastIndexOf("/"));
    const reply = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: folder });
    if (reply?.success === false) throw contractError("OPEN_FAILED", "Files could not be opened");
    return { shown: true, folder };
  });

  static styles = `${OsAppShellBase.styles}
    .scanner-app { padding: 24px; height: 100%; overflow: auto; background: var(--bs-body-bg); color: var(--bs-body-color); }
    .scanner-app h2 { margin: 16px 0 8px; font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--bs-secondary-color); }
    .scanner-app h2:first-child { margin-top: 0; }
    .scanner-list { display: flex; flex-direction: column; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); overflow: hidden; }
    .scanner-row { display: flex; align-items: center; gap: 14px; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--bs-border-color-translucent); background: transparent; color: inherit; text-align: start; cursor: pointer; }
    .scanner-row:last-child { border-bottom: 0; }
    .scanner-row:hover { background: var(--os-hover-bg, rgba(127, 127, 127, 0.15)); }
    .scanner-row:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: -2px; }
    .scanner-row[aria-checked="true"] { background: var(--os-hover-bg, rgba(127, 127, 127, 0.1)); }
    .scanner-row > i { font-size: 1.25rem; color: var(--bs-primary); }
    .scanner-row > span { flex: 1; display: flex; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }
    .scanner-row small { font-size: 0.75rem; color: var(--bs-secondary-color); }
    .scanner-settings { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
    .scanner-settings label { display: flex; flex-direction: column; gap: 4px; font-size: 0.8125rem; min-width: 0; }
    .scanner-settings select { width: 100%; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); padding: 6px 8px; background: var(--bs-body-bg); color: inherit; font-size: 0.875rem; }
    .scanner-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .scanner-note { padding: 20px; text-align: center; font-size: 0.8125rem; color: var(--bs-secondary-color); }
    .scanner-note p { margin: 0 0 12px; }
    .scanner-note p:last-child { margin: 0; }
    .scanner-trouble { margin-top: 16px; padding: 12px 16px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); font-size: 0.875rem; }
    .scanner-running { margin-top: 16px; font-size: 0.875rem; }
    .scanner-running progress { display: block; width: 100%; height: 8px; margin-top: 8px; accent-color: var(--bs-primary); }
    .scanner-pages { display: flex; flex-wrap: wrap; gap: 12px; margin: 0; padding: 0; list-style: none; }
    .scanner-pages li { position: relative; display: flex; flex-direction: column; align-items: center; gap: 4px; width: 140px; font-size: 0.75rem; color: var(--bs-secondary-color); }
    .scanner-page { display: flex; align-items: center; justify-content: center; width: 140px; height: 180px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); background: var(--bs-secondary-bg); overflow: hidden; }
    .scanner-page img { max-width: 100%; max-height: 100%; }
    .scanner-page i { font-size: 2rem; }
    .scanner-pages li .os-button { position: absolute; inset-block-start: 6px; inset-inline-end: 6px; min-block-size: 0; padding: 4px 6px; }
    .scanner-saved { margin: 12px 0 0; font-size: 0.8125rem; overflow-wrap: anywhere; }
  `;

  constructor(config = {}) {
    super({ appId: "org.appmage.Scanner", tabsEnabled: false, titlebar: (app) => app.titlebarSpec(), ...config });
    this.applyStyles("OsScannerApp-style", this.constructor.styles);
    this.model = config.model || new ScannerModel({
      pageSize: usualPaper(sessionFormatsTag() || globalThis.navigator?.language),
      delegate: {
        onGetScanners: () => this.rpc("SystemRpc.getScanners"),
        onGetOptions: (id) => this.rpc("SystemRpc.getScannerOptions", { device: id }),
        onScanDocument: (params) => this.rpc("SystemRpc.scanDocument", params),
        onGetScanState: () => this.rpc("SystemRpc.getScanState"),
        onCancelScan: () => this.rpc("SystemRpc.cancelScan"),
        onRemovePage: (params) => this.rpc("SystemRpc.removeScannedPage", params),
        onCloseDocument: () => this.rpc("SystemRpc.closeScannedDocument"),
        onDropPages: () => this.rpc("SystemRpc.dropScannedPages"),
        onSavePages: () => this.rpc("SystemRpc.saveScannedPages")
      }
    });
    this.previews = new Map();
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
    this.root = this.el("main", "scanner-app");
    this.workspaceHost.append(this.root);
    this._unsubscribeModel = this.model.subscribe(() => this.renderContent());
    // The search takes seconds: the window says so meanwhile, it doesn't wait for it.
    this.model.catchUp().catch(error => this.log.warn("The last scan could not be read", { code: error?.code }));
    this.refresh();
  }

  async refresh() {
    await this.applicationContract.execute("scanner.refresh").catch(error => {
      this.log.warn("Searching for scanners failed", { code: error?.code });
    });   // the window shows it
    this.askOptions();
  }

  /** What the scanner offers arrives later; until then the usual settings are offered. */
  askOptions() {
    return this.model.loadOptions().catch(error => this.log.info("The scanner didn't say what it can do", { code: error?.code }));
  }

  /** A failed action is said until the next one. A scan's own failure is part of the scan's state. */
  bound(commandId, input = {}) {
    return { commandId, input: (context) => { this.actionError = null; return typeof input === "function" ? input(context) : input; }, onError: (error) => {
      if (!FAILED[commandId]) return;
      this.actionError = this.t(FAILED[commandId]);
      this.renderContent();
    } };
  }

  action(label, commandId, { icon, primary = false, input } = {}) {
    const button = this.el("button", `os-button${primary ? " os-button-primary" : ""}`);
    button.type = "button";
    if (icon) { const sign = this.el("i", `bi bi-${icon}`); sign.setAttribute("aria-hidden", "true"); button.append(sign, " "); }
    button.append(this.t(label));
    button.dataset.focusKey = `${commandId} ${JSON.stringify(typeof input === "function" ? "" : input || "")}`;
    this.bindCommand(button, this.bound(commandId, input));
    return button;
  }

  renderContent() {
    if (!this.root) return;
    const state = this.model.getState();
    // While a scan runs only the bar moves; drawing everything again would take the keyboard focus and close lists.
    const { page, progress, ...scan } = state.scan || {};
    const drawn = JSON.stringify([{ ...state, scan }, this.actionError, [...this.previews.keys()]]);
    if (drawn === this.drawn) { this.showProgress(state.scan); return; }
    this.drawn = drawn;
    const focusKey = globalThis.document?.activeElement?.dataset?.focusKey;
    this.releaseCommandBindings(this.root);
    this.root.replaceChildren();
    this.drawScanners(state);
    if (state.scanners.length) this.drawSettings(state);
    this.drawOutcome(state);
    if (state.document) this.drawDocument(state);
    if (focusKey) [...(this.root.querySelectorAll?.("[data-focus-key]") || [])].find(item => item.dataset.focusKey === focusKey)?.focus();
  }

  drawScanners({ scanners, selectedDevice, searching, lastRefreshError, isScanning }) {
    if (!scanners.length) {
      const note = this.el("div", "scanner-note");
      note.setAttribute("role", "status");
      const words = searching ? "Searching for scanners…"
        : lastRefreshError === "SCANNER_SILENT" ? "The search for scanners took too long."
        : lastRefreshError ? "The search for scanners failed."
        : "No scanner was found. Check that it is switched on, and connected to this computer or to the same network.";
      note.append(this.el("p", "", this.t(words)));
      if (!searching) note.append(this.action("Search again", "scanner.refresh"));
      this.root.append(note);
      return;
    }
    const list = this.el("div", "scanner-list"), title = this.el("h2", "", this.t("Scanner"));
    list.setAttribute("role", "radiogroup");
    list.setAttribute("aria-label", this.t("Scanner"));
    for (const scanner of scanners) {
      const row = this.el("button", "scanner-row"), info = this.el("span"), chosen = scanner.device === selectedDevice;
      row.type = "button";
      row.disabled = isScanning;
      row.dataset.device = scanner.device;
      row.dataset.focusKey = `device ${scanner.device}`;
      row.setAttribute("role", "radio");
      row.setAttribute("aria-checked", String(chosen));
      const sign = this.el("i", `bi bi-${chosen ? "record-circle" : "circle"}`);
      sign.setAttribute("aria-hidden", "true");
      info.append(this.el("strong", "", `${scanner.vendor} ${scanner.model}`.trim() || scanner.device), this.el("small", "", scanner.type));
      row.append(sign, info);
      row.onclick = () => this.selectScanner({ device: scanner.device }).catch(error => this.log.warn("Scanner selection failed", { code: error.code }));
      list.append(row);
    }
    this.root.append(title, list);
    if (searching || lastRefreshError) {
      const note = this.el("p", "scanner-saved", this.t(searching ? "Searching for scanners…" : "The search for scanners failed. This list may be out of date."));
      note.setAttribute("role", "status");
      this.root.append(note);
    }
  }

  drawSettings(state) {
    const { offered } = state, form = this.el("div", "scanner-settings");
    const field = (name, label, choices) => {
      const box = this.el("label"), select = this.el("select");
      select.dataset.setting = select.dataset.focusKey = name;
      select.disabled = state.isScanning;
      for (const [value, words] of choices) {
        const option = this.el("option", "", words);
        option.value = String(value);
        option.selected = value === state[name];
        select.append(option);
      }
      select.onchange = () => this.configureScan({ [name]: name === "resolution" ? Number(select.value) : select.value })
        .catch(error => this.log.warn("Scanner settings failed", { code: error.code }));
      box.append(this.el("span", "", this.t(label)), select);
      form.append(box);
    };
    if (offered.sources.length > 1) field("source", "Scan from", offered.sources.map(source => [source.name, this.sourceWords(source, offered.sources)]));
    field("kind", "Save as", KINDS.map(kind => [kind, this.t(KIND_WORDS[kind])]));
    field("mode", "Colors", offered.modes.map(mode => [mode, this.t(MODE_WORDS[mode] || mode)]));
    field("resolution", "Resolution", offered.resolutions.map(value => [value, this.t("{count} dpi", { count: value })]));
    if (offered.pageSizes) field("pageSize", "Page size", PAGE_SIZES.map(size => [size, this.t(PAGE_WORDS[size])]));
    this.root.append(this.el("h2", "", this.t("Settings")), form);

    const actions = this.el("div", "scanner-actions");
    if (state.isScanning) {
      if (state.scan.status === "scanning") actions.append(this.action("Cancel", "scanner.scan.cancel"));
    } else if (state.unsavedPages) {
      actions.append(this.action("Save again", "scanner.pages.save", { primary: true }), this.action("Drop these pages", "scanner.pages.drop"));
    } else {
      const adding = state.document?.kind === "pdf";
      const scan = this.action(adding ? "Add a page" : "Scan", "scanner.document.scan", { icon: adding ? "file-earmark-plus" : "upc-scan", primary: true, input: adding ? { addPage: true } : {} });
      scan.setAttribute("data-scan", "");
      scan.dataset.focusKey = "scan";
      actions.append(scan);
      if (adding) actions.append(this.action("New document", "scanner.document.new"));
    }
    this.root.append(actions);
  }

  /** Two feeders with the same words get the scanner's own name behind them. */
  sourceWords(source, sources) {
    const words = item => item.bothSides ? "Document feeder, both sides" : item.feeder ? "Document feeder" : /flat|glass|platen/iu.test(item.name) ? "Glass" : null;
    if (!words(source)) return source.name;
    const text = this.t(words(source));
    return sources.filter(item => words(item) === words(source)).length > 1 ? `${text} (${source.name})` : text;
  }

  drawOutcome({ scan, isScanning, unsavedPages }) {
    this.progressText = this.progressBar = null;
    if (isScanning) {
      const box = this.el("div", "scanner-running");
      this.progressText = this.el("span");
      this.progressText.setAttribute("role", "status");
      this.progressBar = this.el("progress");
      this.progressBar.max = 100;
      this.progressBar.setAttribute("aria-label", this.t("Scanning"));
      box.append(this.progressText, this.progressBar);
      this.root.append(box);
      this.showProgress(scan);
      return;
    }
    const words = [];
    if (this.actionError) words.push(this.actionError);
    if (scan?.status === "failed") {
      words.push(this.t(TROUBLE[scan.code] || TROUBLE.SCAN_FAILED));
      if (scan.pagesAdded) words.push(this.t("The pages scanned before that are saved."));
    }
    if (unsavedPages) words.push(this.t("Pages waiting to be saved: {count}. They are lost when you sign out.", { count: unsavedPages }));
    if (words.length) {
      const trouble = this.el("p", "scanner-trouble", words.join(" "));
      trouble.setAttribute("role", "alert");
      this.root.append(trouble);
    } else if (scan?.status === "cancelled") {
      const note = this.el("p", "scanner-saved", this.t("The scan was cancelled."));
      note.setAttribute("role", "status");
      this.root.append(note);
    }
  }

  showProgress(scan) {
    if (!this.progressText || !scan) return;
    const text = scan.status === "saving" ? this.t("Saving…") : this.t("Scanning page {number}…", { number: scan.page || 1 });
    if (this.progressText.textContent !== text) this.progressText.textContent = text;   // said again only when it changes
    if (scan.progress === null || scan.progress === undefined || scan.status === "saving") this.progressBar.removeAttribute?.("value");
    else this.progressBar.value = scan.progress;
  }

  drawDocument({ document: scanned, isScanning }) {
    const pages = this.el("ol", "scanner-pages");
    for (const [index, page] of scanned.pages.entries()) {
      const item = this.el("li"), frame = this.el("div", "scanner-page"), name = this.t("Page {number}", { number: index + 1 });
      const url = this.previews.get(page.id);
      if (url) { const image = this.el("img"); image.src = url; image.alt = name; frame.append(image); }
      else { const sign = this.el("i", "bi bi-file-earmark-image"); sign.setAttribute("aria-hidden", "true"); frame.append(sign); if (url === undefined) this.loadPreview(scanned.id, page.id); }
      item.append(frame, this.el("span", "", name));
      if (scanned.kind === "pdf" && scanned.pages.length > 1 && !isScanning) {
        const remove = this.action("", "scanner.page.remove", { icon: "x-lg", input: { pageId: page.id } });
        remove.title = this.t("Remove page {number}", { number: index + 1 });
        remove.setAttribute("aria-label", remove.title);
        item.append(remove);
      }
      pages.append(item);
    }
    const actions = this.el("div", "scanner-actions");
    actions.append(this.action("Open", "scanner.document.open"), this.action("Show in Files", "scanner.document.show-in-files", { icon: "folder2-open" }));
    const saved = this.el("p", "scanner-saved", this.t("Saved to {path}", { path: scanned.path }));
    saved.setAttribute("role", "status");
    this.root.append(this.el("h2", "", this.t(scanned.kind === "pdf" ? "Document" : "Last scan")), pages, saved, actions);
  }

  async loadPreview(documentId, pageId) {
    this.previews.set(pageId, "");
    try {
      const { mimeType, base64 } = await this.rpc("SystemRpc.getScannedPagePreview", { documentId, pageId });
      if (!["image/webp", "image/png", "image/jpeg"].includes(mimeType)) return;
      for (const known of this.previews.keys()) if (!this.model.document?.pages.some(page => page.id === known)) this.previews.delete(known);
      this.previews.set(pageId, `data:${mimeType};base64,${base64}`);
      this.drawn = null;
      this.renderContent();
    } catch (error) { this.log.info("A scanned page has no picture", { code: error?.code }); }
  }

  destroy() {
    this._unsubscribeModel?.();
    this._unsubscribeModel = null;
    this.model.destroy();
    super.destroy();
  }
}
