import { contractError } from "@appmage/app-sdk";
import { downloadState, isActiveDownload } from "@appmage/app-sdk/download-status";

const ENDS_WITHIN_MS = 5_000;

/** Said to the person when a button of the Downloads list can't do what it says. */
const SAID = {
  FILE_GONE: "This file is no longer there. It was moved, renamed or deleted.",
  OPEN_FAILED: "The file could not be opened. Try again, or open it from Files.",
  NOT_FOUND: "This download is no longer in the list.",
  NOT_STARTED: "The site has not answered yet, so the download did not start. Try again later.",
  NO_ADDRESS: "This download can't be started again: its address is not known. Open the page and start it there.",
};

/** What can be done with an entry of the Downloads list: one path for its buttons and for the browser.download commands. */
export class BrowserDownloadActions {
  static STARTS_WITHIN_MS = 20_000;

  constructor(app) { this.app = app; this.retrying = new Set(); }

  get list() {
    if (!this.app.downloadsComponent) throw contractError("TARGET_NOT_READY", "The Browser window is still opening.");
    return this.app.downloadsComponent;
  }

  find(id) {
    const item = this.list.downloads.find(download => download.id === id);
    if (!item) throw contractError("NOT_FOUND", "There is no such download in the list now; read browser.downloads again.");
    return item;
  }

  /** The entry's file, when it is whole and still there. */
  async file(id) {
    const item = this.find(id);
    if (downloadState(item) !== "completed" || !item.path) throw contractError("NOT_FINISHED", "This download is not finished, so there is no file to open.");
    const there = await this.app.rpc("FileManagerRpc.getFileMetadata", { filePath: item.path }).catch(() => null);
    if (!there) throw contractError("FILE_GONE", "The file is no longer there: it was moved, renamed or deleted.");
    return item.path;
  }

  async open(id) {
    const filePath = await this.file(id);
    await this.#launch("DesktopAppRegistryRpc.openFile", { filePath });
    return { id, filePath };
  }

  async showInFiles(id) {
    const filePath = await this.file(id);
    await this.#launch("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath });
    return { id, filePath };
  }

  async #launch(method, params) {
    const answer = await this.app.rpc(method, params).catch(error => ({ success: false, error: error?.message }));
    if (answer?.success !== false) return;
    this.app.log.warn("A downloaded file did not open", { error: answer.error });
    throw contractError("OPEN_FAILED", "The file could not be opened.");
  }

  /** Ends a running download; answers when the list shows it. */
  async cancel(id) {
    const item = this.find(id);
    if (!isActiveDownload(item)) throw contractError("NOT_RUNNING", "This download is not running any more.");
    this.app.bus.cancelDownload(id);
    const deadline = Date.now() + ENDS_WITHIN_MS;
    while (Date.now() < deadline && this.list.downloads.some(download => download.id === id && isActiveDownload(download))) await new Promise(resolve => setTimeout(resolve, 50));
    return { id, state: downloadState(this.list.downloads.find(download => download.id === id) || { state: "failed" }) };
  }

  /** The old entry goes when the new one is there, so nothing is lost when the site does not answer. */
  async retry(id) {
    const item = this.find(id);
    if (isActiveDownload(item) || this.retrying.has(id)) throw contractError("STILL_RUNNING", "This download is still running.");
    if (!item.uri) throw contractError("NO_ADDRESS", "The address of this download is not known.");
    const { uri, ask } = item;
    this.retrying.add(id);
    try {
      const started = await this.#begin(uri, { ask: ask === true });
      this.list.removeDownload(id);
      this.list.renderDownloads();
      return started;
    } finally { this.retrying.delete(id); }
  }

  /** A web address into the Downloads folder, as a click on such a link does. */
  start(url) {
    let address;
    try { address = new URL(url); } catch { /* said below */ }
    if (!/^https?:$/u.test(address?.protocol ?? "")) throw contractError("INVALID_COMMAND_INPUT", "url must be the full http or https address of the file.");
    return this.#begin(address.href);
  }

  async #begin(uri, options = {}) {
    const { app } = this;
    const tab = app.requireBrowserTab();
    const known = new Set(this.list.downloads.map(download => download.id));
    app.bus.downloadUri(tab.id, uri, options);
    const deadline = Date.now() + BrowserDownloadActions.STARTS_WITHIN_MS;
    // The site answers first; only then does the download have a name and a place.
    for (;;) {
      const fresh = this.list.downloads.filter(download => !known.has(download.id));
      const item = fresh.find(download => download.uri === uri) ?? fresh[0]; // a site may send it on to another address
      if (item) return { id: item.id, filename: item.filename || "", state: downloadState(item), ...(item.reason ? { reason: item.reason } : {}) };
      if (Date.now() >= deadline) throw contractError("NOT_STARTED", "The site has not answered yet, so the download did not start. Look at browser.downloads in a moment.");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  remove(id) {
    if (isActiveDownload(this.find(id))) throw contractError("STILL_RUNNING", "This download is still running; cancel it first.");
    this.list.removeDownload(id);
    return { id, removed: true };
  }

  clear() {
    const before = this.list.downloads.length;
    this.list.clearAll();
    return { removed: before - this.list.downloads.length, running: this.list.downloads.length };
  }

  /** The list as the panel shows it, for browser.downloads. */
  snapshot({ offset = 0, limit = 50 } = {}) {
    const items = this.app.downloadsComponent?.downloads || [], hidden = this.app.isIncognito;
    return { total: items.length, offset, limit, downloads: items.slice(offset, offset + limit).map(item => ({
      id: item.id, state: downloadState(item), ...(item.reason ? { reason: item.reason } : {}), ...(item.stalled ? { waitingForData: true } : {}),
      filename: hidden ? "[incognito]" : item.filename || "", path: hidden ? "[incognito]" : item.path || "", url: hidden ? "[incognito]" : item.uri || "",
      receivedBytes: item.receivedBytes ?? null, totalBytes: item.totalBytes || null, canRetry: downloadState(item) === "failed" && Boolean(item.uri),
    })) };
  }

  /** A button of the list was pressed. What can't be done is said, never left without an answer. */
  async pressed(action, { id } = {}) {
    try {
      if (action === "open-download") await this.open(id);
      else if (action === "show-download-in-files") await this.showInFiles(id);
      else if (action === "cancel-download") await this.cancel(id);
      else if (action === "retry-download") await this.retry(id);
      else if (action === "remove-download") this.remove(id);
      else if (action === "clear-all-downloads") this.clear();
      else return false;
    } catch (error) {
      const text = SAID[error?.code];
      this.app.log.warn("A button of the Downloads list did nothing", { action, code: error?.code });
      if (text) await this.app.alertDialog(text).catch(() => {});
    }
    return true;
  }
}
