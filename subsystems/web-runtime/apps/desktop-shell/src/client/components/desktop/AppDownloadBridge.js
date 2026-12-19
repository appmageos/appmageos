// Downloads from app windows (web apps and installed apps). Those windows have no Downloads list, so
// the native shell (shell/src/web_app.rs) reports each state here, and the person sees it as one
// notification that updates. The desktop also answers the free-space question WebKit waits on:
// a file that does not fit is never started (B-DL-5 in the Browser's docs/usage.md). Cancel and Try
// again are buttons of that notification; OSNotificationService sends them back as `app-download:control`.
import { downloadState, downloadText, exceedsSpace, isActiveDownload } from "@appmage/app-sdk/download-status";

export const DOWNLOAD_EVENT = "appmage-app-download";
export const CONTROL_EVENT = "app-download:control";
/** The notification shows progress this often; it pops up only at the start and at the end. */
export const PROGRESS_NOTICE_MS = 5_000;

export class AppDownloadBridge {
  /**
   * @param {{ rpc: (method: string, params?: object) => Promise<any>, t: (key: string, vars?: object) => string, target?: EventTarget, post?: (message: object) => void, now?: () => number }} options
   */
  constructor({ rpc, t, target = window, post = null, now = Date.now }) {
    this.rpc = rpc;
    this.t = t;
    this.target = target;
    this.now = now;
    this.post = post || ((message) => window.webkit?.messageHandlers?.desktop?.postMessage(JSON.stringify(message)));
    this.downloads = new Map();
    this.notices = Promise.resolve();
    this.onDownload = (event) => { void this.apply(event?.detail); };
    this.onControl = (data) => this.control(data);
  }

  get log() {
    return this._log || (this._log = new window.Logger("AppDownloadBridge"));
  }

  start() {
    this.target.addEventListener(DOWNLOAD_EVENT, this.onDownload);
    return this;
  }

  /** @param {{ on: Function, off?: Function }} socket */
  attach(socket) {
    this.socket = socket;
    socket.on(CONTROL_EVENT, this.onControl);
    return this;
  }

  stop() {
    this.target.removeEventListener(DOWNLOAD_EVENT, this.onDownload);
    this.socket?.off?.(CONTROL_EVENT, this.onControl);
    this.socket = null;
  }

  /** Cancel or Try again, pressed in the notification. */
  control({ op, downloadId } = {}) {
    if (!["cancel", "retry"].includes(op) || typeof downloadId !== "string") return;
    this.send(op, downloadId);
  }

  /** The shell pauses downloads while the OS's connectivity signal says offline. */
  setOffline(offline) {
    this.post({ action: "app_download", op: "network", offline });
  }

  send(op, downloadId) {
    this.post({ action: "app_download", op, downloadId });
  }

  async apply(status) {
    if (!status?.id) return;
    const before = this.downloads.get(status.id);
    const item = { ...before, ...status };
    if (item.refused) return; // Already told: it does not fit. WebKit's own "cancelled" follows.
    this.downloads.set(item.id, item);
    const state = downloadState(item);
    if (state === "checking") return this.admit(item);
    if (state === "completed" || state === "failed") {
      this.downloads.delete(item.id);
      return this.notify(item, item.reason !== "cancelled");
    }
    const pauseChanged = (state === "paused") !== (before?.state === "paused");
    if (!pauseChanged && this.now() - (item.noticedAt || 0) < PROGRESS_NOTICE_MS) return;
    item.noticedAt = this.now();
    return this.notify(item, false);
  }

  async admit(item) {
    let availableBytes;
    try {
      ({ availableBytes } = await this.rpc("OsBrowserRpc.downloadSpace", { path: item.path }));
    } catch (error) {
      this.log.warn("Free space for a download is unknown", { error: error?.message });
    }
    const start = !exceedsSpace(item.totalBytes, availableBytes);
    if (!start) this.downloads.set(item.id, { ...item, refused: true });
    // The first progress waits its turn: a quiet notice would take the start pop-up off the screen.
    if (start) this.downloads.set(item.id, { ...this.downloads.get(item.id), noticedAt: this.now() });
    this.send(start ? "start" : "cancel", item.id);
    return this.notify(start ? item : { ...item, state: "failed", reason: "space", availableBytes }, true);
  }

  actions(item) {
    const action = (label, method) => [{ id: method, label: this.t(label), rpc: `AppDownloadRpc.${method}`, params: { downloadId: item.id } }];
    if (isActiveDownload(item)) return action("Cancel", "cancel");
    return downloadState(item) === "failed" && item.uri ? action("Try again", "retry") : [];
  }

  /** One at a time, so a late progress notice never replaces the final one. */
  notify(item, toast) {
    const notif = {
      id: `app-download-${item.id}`,
      title: item.filename || this.t("Downloads"),
      text: downloadText(item, this.t),
      appName: item.appName || this.t("Downloads"),
      category: "download",
      toast,
      actions: this.actions(item),
      // Not the app's own id: the pop-up is held back while that app's window is focused, which is
      // where the person has just clicked. A finished file opens its folder in Files.
      ...(downloadState(item) === "completed" ? { appId: "org.appmage.Files", target: { filePath: item.path } } : {})
    };
    this.notices = this.notices.then(() => this.rpc("NotificationRpc.receiveNotification", { notif }))
      .catch((error) => this.log.warn("Download notice failed", { error: error?.message }));
    return this.notices;
  }
}
