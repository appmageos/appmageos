// The installer's network step (First-Run Experience spec §2).
//
// Whether this computer reaches the internet comes from the one connectivity signal
// (DesktopComponentBase.onConnectivity, the session's "connectivity-changed" event), never from
// the Wi-Fi link or a DNS lookup. The step follows it live: connecting from the tray, plugging in
// a cable, losing the link or a network sign-in page ("blocked") all redraw the step without
// restarting the installer (reported 2026-12-16). Wi-Fi rows follow the link events
// ("system-controls-changed", type "wifi-link"). Joining uses the shared flow (WifiJoin.js joinWifi):
// the password dialog stays open and says "Wrong password for <name>." until it works, and the
// row being joined shows "Connecting…" from NetworkService's state, whoever started it.
import { t } from "./i18n.js";
import { joinWifi, readWifi, WIFI_UNREAD_WORDS, wifiLinkState, wifiProblemWords, escapeHtml } from "@appmage/app-sdk/component";


const signalIcon = signal => signal >= 70 ? "bi-wifi" : signal >= 35 ? "bi-wifi-2" : "bi-wifi-1";

// After joining a network the address and name servers arrive first (DHCP), then Root1 checks the
// internet. This is how long the step says "Checking the internet connection…" before it says the
// network has no internet yet; the signal can still change to available afterwards.
export const WAIT_FOR_INTERNET_MS = 30_000;
const WIFI_REFRESH_DELAY_MS = 400;

const reachable = connectivity => connectivity?.state === "available" || connectivity?.state === "degraded";

/** The step's state for a connectivity value: connected | sign-in | offline | checking. */
export function networkPhase(connectivity) {
  switch (connectivity?.state) {
    case "available":
    case "degraded": return "connected";
    case "blocked": return "sign-in";
    case "unavailable": return "offline";
    default: return "checking";
  }
}

/** The network step's live model: connectivity, Wi-Fi list, joining and waiting for the internet. */
export class InstallerNetwork {
  get log() { return this._log || (this._log = typeof window !== "undefined" && window.Logger ? new window.Logger(this.constructor.name) : null); }

  /**
   * @param {object} o
   * @param {(method: string, params?: object) => Promise<any>} o.rpc
   * @param {(listener: Function) => Function} o.subscribeConnectivity the component's onConnectivity
   * @param {object|null} o.socket the session socket, for Wi-Fi link events
   * @param {() => void} o.onChange called after every change, to redraw
   * @param {(kind: "password"|"hidden-ssid"|"hidden-password", detail?: object) => Promise<string|null>} o.ask
   *   for the passwords, detail carries { ssid, message, options } (options.validate keeps the
   *   trusted dialog open while joining; pass them to promptDialog)
   */
  constructor({ rpc, subscribeConnectivity, socket = null, onChange = () => {}, ask = async () => null, waitMs = WAIT_FOR_INTERNET_MS }) {
    this.rpc = rpc;
    this.subscribeConnectivity = subscribeConnectivity;
    this.socket = socket;
    this.onChange = onChange;
    this.ask = ask;
    this.waitMs = waitMs;
    this.connectivity = null;
    this.wifi = null;
    this.networks = [];
    this.wifiUnread = false;
    this.scanning = false;
    this.connecting = null;
    this.waiting = false;
    this.error = "";
    this._wifiSeq = 0;
    this._waiter = null;
    this._wifiTimer = null;
    this._disposed = false;
  }

  start() {
    if (this._unsubscribe || this._disposed) return this;
    this._unsubscribe = this.subscribeConnectivity?.(connectivity => this.acceptConnectivity(connectivity)) || (() => {});
    this._onControls = event => {
      if (event?.type === "wifi-link" || event?.type === "wifi") this.scheduleWifiRefresh();
    };
    this.socket?.on?.("system-controls-changed", this._onControls);
    return this;
  }

  /** Not offline: "unknown" (not checked yet) is never treated as offline. */
  get online() {
    return !(this.connectivity?.state === "unavailable" || this.connectivity?.state === "blocked");
  }

  get phase() { return networkPhase(this.connectivity); }

  acceptConnectivity(connectivity) {
    if (this._disposed || !connectivity) return;
    this.connectivity = connectivity;
    this._waiter?.(connectivity);
    this._changed();
  }

  /** The plain snapshot renderNetworkStep draws. */
  view() {
    // The network iwd is joining now (NetworkService state), also when the tray started it.
    const link = wifiLinkState(this.wifi);
    return {
      phase: this.phase, wifi: this.wifi, networks: this.networks, wifiUnread: this.wifiUnread, scanning: this.scanning,
      connecting: this.connecting, waiting: this.waiting, error: this.error,
      linking: link.phase === "connecting" ? (link.ssid || this.connecting || "") : null,
    };
  }

  scheduleWifiRefresh() {
    clearTimeout(this._wifiTimer);
    this._wifiTimer = setTimeout(() => { this._wifiTimer = null; this.refreshWifi().catch(() => {}); }, WIFI_REFRESH_DELAY_MS);
  }

  /** Reads the Wi-Fi state and (with scan) the visible networks. A newer refresh wins. A read that
   *  failed is said as that, never as "no adapter" or "no networks". */
  async refreshWifi({ scan = true } = {}) {
    if (this._disposed) return;
    const seq = ++this._wifiSeq;
    this.scanning = scan;
    this._changed();
    const { status, networks, unread } = await readWifi({ rpc: this.rpc, scan, previous: { status: this.wifi, networks: this.networks } });
    if (seq !== this._wifiSeq || this._disposed) return;
    this.wifi = status;
    this.networks = networks;
    if (unread || scan) this.wifiUnread = unread;
    if (unread) this.log?.warn?.("Wi-Fi state not read", { scan });
    this.scanning = false;
    this._changed();
  }

  /** Rescan: the Wi-Fi list again, and ask Root1 to check the internet now (after a sign-in, say).
   *  The answer arrives as a connectivity change. */
  async rescan() {
    this.error = "";
    await Promise.all([
      this.refreshWifi(),
      this.rpc("PlatformRpc.refreshConnectivity").catch(error => this.log?.warn?.("Connectivity refresh failed", { code: error?.code })),
    ]);
  }

  async openSignIn() {
    try {
      return await this.rpc("PlatformRpc.openNetworkSignIn");
    } catch (error) {
      this.log?.warn?.("Network sign-in page not opened", { code: error?.code });
      return null;
    }
  }

  /** Joins a listed network; asks for the password when it is secured and not saved, or when the
   *  saved one no longer works. */
  async connect(network) {
    if (this.connecting || !network?.ssid) return { result: "busy" };
    return this._join(network.ssid, () => joinWifi({ rpc: this.rpc, t, network, prompt: this._prompt("password", network.ssid) }));
  }

  /** Joins a network that does not broadcast its name. An empty password is an open network. */
  async joinHidden() {
    if (this.connecting) return { result: "busy" };
    const ssid = String((await this.ask("hidden-ssid")) || "").trim();
    if (!ssid) return { result: "cancelled" };
    return this._join(ssid, () => joinWifi({ rpc: this.rpc, t, network: { ssid }, hidden: true, prompt: this._prompt("hidden-password", ssid) }));
  }

  _prompt(kind, ssid) {
    return (message, options) => this.ask(kind, { ssid, message, options });
  }

  async _join(ssid, join) {
    this.connecting = ssid;
    this.waiting = false;
    this.error = "";
    this._changed();
    let outcome;
    try {
      outcome = await join();
    } catch (error) {
      outcome = { result: "failed", code: error?.code, words: wifiProblemWords(error, ssid, t) };
    }
    if (outcome.result !== "joined") {
      if (outcome.result === "failed") this.log?.warn?.("Wi-Fi join failed", { code: outcome.code });
      this.connecting = null;
      this.error = outcome.result === "failed" ? (outcome.words || wifiProblemWords("failed", ssid, t)) : "";
      this._changed();
      this.refreshWifi({ scan: false }).catch(() => {});
      return { result: outcome.result };
    }
    // Joined: wait for the address, the name servers and Root1's internet check.
    this.waiting = true;
    this._changed();
    const connectivity = await this.waitForInternet();
    if (this._disposed) return { result: "disposed" };
    this.connecting = null;
    this.waiting = false;
    const phase = networkPhase(connectivity);
    if (phase === "offline" || phase === "checking") {
      this.error = t("{ssid} is connected, but it does not reach the internet yet. Try another network, or continue without one.", { ssid });
    }
    await this.refreshWifi();
    return { result: phase };
  }

  /** Resolves with the connectivity once the internet is reachable or a sign-in page answers
   *  (a newer check than before joining), or after waitMs with whatever it is then. */
  waitForInternet() {
    if (reachable(this.connectivity)) return Promise.resolve(this.connectivity);
    const before = this.connectivity?.generation ?? -1;
    return new Promise(resolve => {
      let timer = null;
      const done = value => {
        clearTimeout(timer);
        if (this._waiter === check) this._waiter = null;
        resolve(value);
      };
      const check = value => {
        if (reachable(value) || (value?.state === "blocked" && value.generation !== before)) done(value);
      };
      timer = setTimeout(() => done(this.connectivity), this.waitMs);
      this._waiter = check;
    });
  }

  dispose() {
    this._disposed = true;
    this._unsubscribe?.();
    this._unsubscribe = null;
    if (this._onControls) this.socket?.off?.("system-controls-changed", this._onControls);
    clearTimeout(this._wifiTimer);
    this._waiter?.(this.connectivity && { ...this.connectivity, state: "available" });
    this._waiter = null;
  }

  _changed() {
    if (this._disposed) return;
    try { this.onChange(); } catch (error) { this.log?.warn?.("Network step redraw failed", { message: error?.message }); }
  }
}

function headline(view) {
  if (view.phase === "connected") {
    return [t("You're connected"), view.wifi?.connected && view.wifi.ssid
      ? t("Connected to Wi-Fi network {ssid}.", { ssid: escapeHtml(view.wifi.ssid) })
      : t("This computer already has internet access.")];
  }
  if (view.phase === "sign-in") return [t("Sign in to this network"), t("This network needs you to sign in before it can reach the internet.")];
  return [t("Connect to a network"), t("You can continue without one. Signing in, Android and Windows apps and the App Center need the internet.")];
}

function statusNotice(view) {
  const spinner = text => `<div class="installer-notice" role="status" data-network-status><span class="spinner-border spinner-border-sm"></span><span>${text}</span></div>`;
  if (view.connecting && view.waiting) return spinner(t("Connected to {ssid}. Checking the internet connection…", { ssid: escapeHtml(view.connecting) }));
  // While the password dialog is open nothing is joining yet; iwd's own state says when it is.
  const linking = view.linking === undefined ? view.connecting : view.linking;
  if (linking) return spinner(t("Connecting to {ssid}…", { ssid: escapeHtml(linking) }));
  if (view.phase === "checking") return spinner(t("Checking the internet connection…"));
  return "";
}

function wifiList(view) {
  const wifi = view.wifi;
  if (!wifi && !view.wifiUnread) return `<div class="installer-empty"><span class="spinner-border spinner-border-sm"></span> ${t("Searching for networks…")}</div>`;
  // Already online (a cable, say): no adapter is nothing to report (coordinator, live VM 2026-12-16).
  if (wifi && !wifi.available && !view.wifiUnread) return view.phase === "connected" ? ""
    : `<div class="installer-empty">${t("No wireless adapter detected. Connect an Ethernet cable, or continue without a network.")}</div>`;
  const busy = Boolean(view.connecting || view.linking);
  const rows = (view.networks || []).map(network => {
    const joining = Boolean(view.linking) && network.ssid === view.linking;
    return `
        <button class="installer-network-row ${network.connected ? "connected" : ""} ${joining ? "connecting" : ""}" data-ssid="${escapeHtml(network.ssid)}" ${busy ? "disabled" : ""} ${joining ? 'aria-busy="true"' : ""}>
          <i class="bi ${joining ? "bi-wifi os-wifi-connecting" : signalIcon(network.signal)}"></i>
          <span>${escapeHtml(network.ssid)}</span>
          ${network.secured ? `<i class="bi bi-lock-fill" title="${t("Secured")}"></i>` : ""}
          ${joining ? `<small>${t("Connecting…")}</small>` : network.connected ? '<i class="bi bi-check-lg"></i>' : '<i class="bi bi-chevron-right"></i>'}
        </button>`;
  }).join("");
  if (view.wifiUnread && !view.scanning && view.phase === "connected" && !rows) return "";
  const unread = view.wifiUnread && !view.scanning
    ? `<div class="installer-notice danger" role="alert" data-wifi-unread><i class="bi bi-exclamation-triangle-fill"></i><span>${t(WIFI_UNREAD_WORDS)}</span></div>` : "";
  const empty = view.scanning ? t("Searching for networks…") : t("No Wi-Fi networks found.");
  return `<div class="installer-network-toolbar">
      <strong>${t("Wi-Fi networks")}</strong>
      <button type="button" class="installer-link-button" data-network-hidden ${busy ? "disabled" : ""}><i class="bi bi-eye-slash"></i> ${t("Join hidden network")}</button>
      <button type="button" class="installer-link-button" data-network-rescan ${busy || view.scanning ? "disabled" : ""}><i class="bi bi-arrow-clockwise"></i> ${t("Rescan")}</button>
    </div>
    ${unread}
    <div class="installer-network-list">${rows || (unread ? "" : `<div class="installer-empty">${empty}</div>`)}</div>`;
}

export function renderNetworkStep(view) {
  const [title, body] = headline(view);
  const connected = view.phase === "connected";
  return `<section class="installer-section installer-flow installer-network-step" data-network-phase="${escapeHtml(view.phase)}">
    <div class="installer-heading installer-heading--center"><p class="installer-eyebrow">${t("NETWORK")}</p><h2>${title}</h2><p>${body}</p></div>
    <div class="installer-card installer-network-card">
    ${connected ? `<div class="installer-security"><i class="bi bi-check-circle-fill"></i><span>${t("Signing in, Android and Windows apps and the App Center can be used.")}</span></div>` : ""}
    ${view.phase === "sign-in" ? `<div class="installer-notice installer-network-sign-in">
      <i class="bi bi-box-arrow-in-right"></i>
      <span>${t("After you sign in, this step updates by itself.")}</span>
      <button type="button" class="installer-button" data-network-sign-in>${t("Open sign-in page")}</button>
    </div>` : ""}
    ${statusNotice(view)}
    ${view.error ? `<div class="installer-notice danger" role="alert"><i class="bi bi-exclamation-triangle-fill"></i><span>${escapeHtml(view.error)}</span></div>` : ""}
    ${wifiList(view)}
    </div>
  </section>`;
}

export function attachNetworkStepEvents(root, network, { onConnect, onJoinHidden, onRescan, onSignIn }) {
  root.querySelectorAll("[data-ssid]").forEach(row => {
    row.addEventListener("click", () => {
      const target = (network.networks || []).find(candidate => candidate.ssid === row.dataset.ssid);
      if (target) onConnect(target);
    });
  });
  root.querySelector("[data-network-rescan]")?.addEventListener("click", () => onRescan());
  root.querySelector("[data-network-hidden]")?.addEventListener("click", () => onJoinHidden());
  root.querySelector("[data-network-sign-in]")?.addEventListener("click", () => onSignIn());
}
