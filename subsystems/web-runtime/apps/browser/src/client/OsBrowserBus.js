/**
 * AppMageOS Standardized Bidirectional Browser Bus
 * Single source of truth for all communication between Web UI chrome,
 * native WebKitGTK engine, content tabs, and AI Agent automation.
 */
/** Deleting a large store takes a while on a slow disk; answering "failed" too early would be wrong as well. */
const CLEAR_TIMEOUT_MS = 120_000;

export class OsBrowserBus {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : console); }
  constructor() {
    this._listeners = new Map();
    this._pending = new Map();
    this._requestSequence = 0;
    this._nativeWindow = typeof window === "undefined" ? null : window;
    this._nativeCleanups = [];
    this._retryTimers = new Set();
    this._closed = false;
    this._setupNativeListener();
  }

  /* ── Event Subscription API ── */
  on(event, callback) {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event).add(callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    if (this._listeners.has(event)) {
      this._listeners.get(event).delete(callback);
    }
  }

  emit(event, data) {
    if (this._listeners.has(event)) {
      for (const cb of this._listeners.get(event)) {
        try {
          cb(data);
        } catch (err) {
          this.log.error(`Error in listener for ${event}:`, err);
        }
      }
    }
  }

  /* ── Native Bridge Dispatcher ── */
  _nextRequestId() {
    return `browser-${Date.now().toString(36)}-${(++this._requestSequence).toString(36)}`;
  }

  send(action, payload = {}) {
    if (this._closed) return null;
    const requestId = this._nextRequestId();
    const data = { action, requestId, ...payload };
    this._postMessage(data);
    return requestId;
  }

  request(action, payload = {}, timeoutMs = 5000) {
    if (this._closed) return Promise.resolve({ ok: false, error: { code: "BROWSER_CLOSED", message: "Browser bridge is closed" } });
    const requestId = this._nextRequestId();
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._pending.delete(requestId);
        resolve({ ok: false, requestId, error: { code: "BROWSER_TIMEOUT", message: `Browser command '${action}' timed out` } });
      }, timeoutMs);
      this._pending.set(requestId, { resolve, timeout });
      this._postMessage({ action, requestId, ...payload });
    });
  }

  _postMessage(payload) {
    const owner = this._nativeWindow;
    if (this._closed) return;
    if (owner?.webkit?.messageHandlers?.browser) {
      owner.webkit.messageHandlers.browser.postMessage(JSON.stringify(payload));
    } else if (owner) {
      // If called before WebKit injected the handler during early lifecycle, retry briefly
      const timer = setTimeout(() => {
        this._retryTimers.delete(timer);
        if (!this._closed && owner.webkit?.messageHandlers?.browser) {
          owner.webkit.messageHandlers.browser.postMessage(JSON.stringify(payload));
        }
      }, 50);
      this._retryTimers.add(timer);
    }
  }

  _setupNativeListener() {
    const owner = this._nativeWindow;
    if (!owner) return;
    const listen = (name, listener) => {
      owner.addEventListener(name, listener);
      this._nativeCleanups.push(() => owner.removeEventListener?.(name, listener));
    };
    const forwardEvent = (nativeName, busName) => {
      listen(nativeName, (e) => {
        this.emit(busName, e.detail || {});
      });
    };

    forwardEvent("tab:title", "tab:title");
    forwardEvent("tab:url", "tab:url");
    forwardEvent("tab:favicon", "tab:favicon");
    forwardEvent("tab:progress", "tab:progress");
    forwardEvent("tab:loading", "tab:loading");
    forwardEvent("tab:media", "tab:media");
    forwardEvent("tab:capture", "tab:capture");
    forwardEvent("tab:discarded", "tab:discarded");
    forwardEvent("tab:discard-skipped", "tab:discard-skipped");
    forwardEvent("browser:fullscreen", "browser:fullscreen");
    forwardEvent("tab:tls", "tab:tls");
    forwardEvent("tab:load-error", "tab:load-error");
    forwardEvent("tab:load-recovered", "tab:load-recovered");
    forwardEvent("tab:network-action", "tab:network-action");
    forwardEvent("download:progress", "download:progress");
    forwardEvent("tab:permission-request", "tab:permission-request");
    forwardEvent("tab:resubmit", "tab:resubmit");
    forwardEvent("tab:app-link", "tab:app-link");
    forwardEvent("tab:script-dialog", "tab:script-dialog");
    forwardEvent("tab:notification", "tab:notification");
    forwardEvent("tab:file-chooser", "tab:file-chooser");
    forwardEvent("tab:close-requested", "tab:close-requested");
    forwardEvent("tab:close-unsaved", "tab:close-unsaved");
    forwardEvent("tab:auth-request", "tab:auth-request");
    forwardEvent("tab:permission-query", "tab:permission-query");
    forwardEvent("tab:autofill-requested", "tab:autofill-requested");
    forwardEvent("tab:password-submitted", "tab:password-submitted");
    forwardEvent("browser:new-tab-request", "browser:new-tab-request");
    forwardEvent("browser:popup-opened", "browser:popup-opened");
    forwardEvent("browser:context-menu", "browser:context-menu");
    forwardEvent("tab:link-hover", "tab:link-hover");
    forwardEvent("tab:find-result", "tab:find-result");
    forwardEvent("tab:find-match-count", "tab:find-match-count");
    forwardEvent("browser:ack", "browser:ack");

    listen("browser:ack", (event) => {
      const detail = event.detail || {};
      const pending = this._pending.get(detail.requestId);
      if (!pending) return;
      clearTimeout(pending.timeout);
      this._pending.delete(detail.requestId);
      pending.resolve(detail);
    });
  }

  destroy() {
    if (this._closed) return;
    this._closed = true;
    for (const cleanup of this._nativeCleanups.splice(0)) cleanup();
    for (const timer of this._retryTimers) clearTimeout(timer);
    this._retryTimers.clear();
    for (const [requestId, pending] of this._pending) {
      clearTimeout(pending.timeout);
      pending.resolve({ ok: false, requestId, error: { code: "BROWSER_CLOSED", message: "Browser bridge closed before acknowledgement" } });
    }
    this._pending.clear();
    this._listeners.clear();
    this._nativeWindow = null;
  }

  /* ── Standard Outbound Typed Commands ── */
  newTab(tabId, url = "about:newtab", active = true) {
    this.send("new_tab", { tabId, url, active });
  }

  switchTab(tabId) {
    this.send("switch_tab", { tabId });
  }

  /** Asks the page whether it may be closed; the answer is an event (BrowserTabClosing.js). */
  tryCloseTab(tabId) {
    this.send("try_close_tab", { tabId });
  }

  closeTab(tabId, nextTabId = null) {
    this.send("close_tab", { tabId, nextTabId });
  }

  discardTab(tabId, reason = "memory-pressure") {
    this.send("discard_tab", { tabId, reason });
  }

  loadHtml(tabId, html, baseUri = null) {
    this.send("load_html", { tabId, html, baseUri });
  }

  getPageSource(tabId) {
    return this.request("get_page_source", { tabId }, 15_000);
  }

  inspect(tabId) {
    this.send("inspect", { tabId });
  }

  // Every chrome-started load gets a new sequence number, so the progress bar
  // starts it from 0 and can tell its events from the navigation it replaces.
  beginNavigation(tabId) {
    this._navigationSequence = (this._navigationSequence || 0) + 1;
    this.emit("tab:navigation-start", { tabId, navigation: this._navigationSequence });
    return this._navigationSequence;
  }

  hintOrigin(tabId, origin) {
    this.send("hint_origin", { tabId, origin });
  }

  navigate(tabId, url) {
    this.beginNavigation(tabId);
    this.emit("tab:loading", { tabId, isLoading: true, canGoBack: true, canGoForward: false });
    this.emit("tab:url", { tabId, url });
    this.send("navigate", { tabId, url });
  }

  goBack(tabId) {
    this.send("go_back", { tabId });
  }

  goForward(tabId) {
    this.send("go_forward", { tabId });
  }

  reload(tabId, bypassCache = false) {
    this.beginNavigation(tabId);
    this.emit("tab:loading", { tabId, isLoading: true });
    this.send(bypassCache ? "reload_bypass_cache" : "reload", { tabId });
  }

  stop(tabId) {
    this.emit("tab:loading", { tabId, isLoading: false });
    this.send("stop", { tabId });
  }

  setChromeHeight(height, isBase = false) {
    this.send("set_chrome_height", { height, base: isBase });
  }

  findInPage(tabId, text, forward = true, caseSensitive = false) {
    this.send("find", { tabId, text, forward, caseSensitive });
  }

  editingCommand(tabId, command) {
    this.send("editing_command", { tabId, command });
  }

  /** `ask`: the person chooses the place; the download is held until `saveDownloadAs` or `cancelDownload`. */
  downloadUri(tabId, uri, { ask = false } = {}) {
    this.send("download_uri", { tabId, uri, ...(ask ? { ask } : {}) });
  }

  /** The destination has room: let WebKit save the held download. */
  /** `dir`: the folder chosen in Settings; "" is the system Downloads folder. */
  startDownload(downloadId, dir) {
    this.send("start_download", { downloadId, dir });
  }

  /** To the very file the person chose, which it replaces once it is whole. */
  saveDownloadAs(downloadId, path) {
    this.send("start_download", { downloadId, path });
  }

  cancelDownload(downloadId) {
    this.send("cancel_download", { downloadId });
  }

  /** The downloads this Browser process knows, including those another window started. */
  listDownloads() {
    return this.request("list_downloads");
  }

  setZoom(tabId, factor) {
    this.send("zoom", { tabId, factor });
  }

  clearBrowsingData(options = {}) {
    const { timeRange = "all", types = ["cookies", "cache", "storage", "history"] } = options;
    return this.request("clear_browsing_data", { timeRange, types }, CLEAR_TIMEOUT_MS);
  }

  clearSiteData(origin) {
    return this.request("clear_site_data", { origin }, CLEAR_TIMEOUT_MS);
  }

  setLinkStatus(text) {
    this.send("set_link_status", { text: text || "" });
  }

  setDownloadsDir(dir) {
    this.send("set_downloads_dir", { dir: dir || null });
  }

  setSpelling(enabled) {
    this.send("set_spelling", { enabled });
  }

  setTrackingPrevention(enabled) {
    this.send("set_tracking_prevention", { enabled: Boolean(enabled) });
  }

  getTlsInfo(tabId) {
    this.send("get_tls_info", { tabId });
  }

  respondPermission(requestId, allow) {
    this.send("respond_permission", { requestId, allow });
  }

  respondResubmission(requestId, tabId, allow) {
    this.send("respond_resubmission", { requestId, tabId, allow });
  }

  respondScriptDialog(requestId, confirmed, text = null) {
    this.send("respond_script_dialog", { requestId, confirmed, text });
  }

  respondFileChooser(requestId, paths = []) {
    this.send("respond_file_chooser", { requestId, paths });
  }

  respondAuth(requestId, username = null, password = null) {
    this.send("respond_auth", { requestId, username, password });
  }

  respondPermissionQuery(requestId, state) {
    this.send("respond_permission_query", { requestId, state });
  }

  toggleMute(tabId, mute) {
    this.send("mute_tab", { tabId, mute });
  }

  toggleFullscreen() {
    this.send("toggle_fullscreen");
  }

  print(tabId) {
    this.send("print", { tabId });
  }

  /** `background`: the theme's surface colour (computed CSS colour), painted by our own pages
   *  (New Tab, error pages) from their first frame (shell/src/browser_background.rs). */
  /** The saved notification answers, so a page knows them from its start and does not ask again. */
  setNotificationAnswers(allowed, blocked) {
    this.send("set_notification_answers", { allowed, blocked });
  }

  setTheme(theme, background = null) {
    this.send("set_theme", background ? { theme, background } : { theme });
  }

  setLanguage(language) {
    this.send("set_language", { language });
  }

  /* ── AI Agent Automation APIs ── */
  evaluateJs(tabId, script) {
    this.send("evaluate_js", { tabId, script });
  }

  captureScreenshot(tabId, format = "png") {
    this.send("capture_screenshot", { tabId, format });
  }

  clickElement(tabId, selector) {
    const script = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) { el.click(); return true; } return false; })()`;
    this.evaluateJs(tabId, script);
  }

  typeText(tabId, selector, text) {
    const script = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) { el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; } return false; })()`;
    this.evaluateJs(tabId, script);
  }
}
