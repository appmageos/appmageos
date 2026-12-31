import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import dbus from "../helpers/dbus.js";
import { holdBus, systemBus } from "../helpers/system-bus.js";
import { nameDeleted } from "../sync/nameDeleted.js";
import { wifiId } from "../sync/PersonalSync.js";
import WifiReconnect from "../helpers/wifi-reconnect.js";
import { WIFI_CONNECT_DEADLINE_MS, classifyWifiFailure, validPassphrase, wifiJoinError } from "../helpers/wifi-problems.js";

const unwrap = value => value?.value !== undefined ? value.value : value;
const signalPercent = signal => Math.max(0, Math.min(100, Math.round((Number(signal) / 100 + 100) * 2)));
const { Interface } = dbus.interface;

const IWD = "net.connman.iwd";
// Signals that change which iwd objects exist (iwd restart, adapter powered, driver reload on
// wake) and the wake itself. Matched once on this service's own bus connection.
const SIGNAL_MATCHES = Object.freeze([
  "type='signal',sender='org.freedesktop.login1',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'",
  `type='signal',sender='${IWD}',interface='org.freedesktop.DBus.ObjectManager'`,
  `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${IWD}'`
]);

class IwdCredentialAgent extends Interface {
  /** onAsk(networkPath, answered): NetworkService's join uses it to tell "the agent had nothing to
   *  give" (Aborted: ask the person) from another connect taking over. */
  constructor(credentials, savedPassphrase = null, onAsk = null) {
    super("net.connman.iwd.Agent");
    this.credentials = credentials;
    this.savedPassphrase = savedPassphrase;
    this.onAsk = onAsk;
  }
  // iwd asks again for a saved WPA-Personal network after a failed handshake (network.c
  // network_connect_failed sets ask_passphrase). With nothing typed just now, the passphrase this
  // person typed for that network name before (their keyring, kept for sync) answers it.
  RequestPassphrase(networkPath) {
    const canceled = () => {
      this.onAsk?.(networkPath, false);
      return new dbus.DBusError("net.connman.iwd.Agent.Error.Canceled", "No passphrase was supplied");
    };
    const typed = this.credentials.get(networkPath) || this.credentials.get("__pending__");
    if (typed) { this.onAsk?.(networkPath, true); return typed; }
    if (!this.savedPassphrase) throw canceled();
    return Promise.resolve().then(() => this.savedPassphrase(networkPath)).catch(() => null).then(saved => {
      if (!saved) throw canceled();
      this.onAsk?.(networkPath, true);
      return saved;
    });
  }
  Cancel(reason) { return undefined; }
  Release() { this.credentials.clear(); }
}
IwdCredentialAgent.configureMembers({ methods: {
  RequestPassphrase: { inSignature: "o", outSignature: "s" },
  Cancel: { inSignature: "s", outSignature: "" },
  Release: { inSignature: "", outSignature: "" }
} });

export default class NetworkService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.bus = null;
    this.wifiStationPath = null;
    this.wifiDevicePath = null;
    this.credentials = new Map();
    this.agentPath = `/org/appmage/NetworkAgent/${process.pid}`;
    this.agentRegistered = false;
    this._stationProperties = null;
    this._onStationPropertiesChanged = null;
    this._onSystemSignal = null;
    // The join a person started (connectWifi / connectHiddenWifi) and the last one that failed:
    // getWifiStatus reports them as connecting / failure, so the panel icon, Quick Settings, the
    // Settings rows and the installer show "Connecting to <name>…" and "Wrong password for <name>."
    this.attempt = null;
    this.lastFailure = null;
    this.held = null;
    this.retryMs = config.retryMs;
    this.joinDeadlineMs = config.joinDeadlineMs ?? WIFI_CONNECT_DEADLINE_MS;
    this.reconnect = new WifiReconnect({ log: this.log, iwd: {
      status: () => this.getWifiStatus(),
      scan: () => this._scan(),
      candidates: () => this._reconnectCandidates(),
      connect: path => this._connectPath(path)
    } });
  }

  async initialize() {
    this.log.info("NetworkService: Initializing iwd D-Bus backend");
    let again = false;
    this.held = holdBus(systemBus, async (bus) => {
      this.bus = bus;
      await this.initIwdConnection();
      await this.registerCredentialAgent();
      await this.subscribeConnectivityEvents();
      await this.watchSystemSignals();
      if (again) await this._emitLink();
      again = true;
    }, { name: "network", retryMs: this.retryMs, onLost: () => this._busLost() });
    await this.held.ready;
  }

  /** Everything tied to the lost connection; the next one registers the agent and reads the paths again. */
  _busLost() {
    this.bus = null;
    this._agent = null;
    this.agentRegistered = false;
    this._stationProperties = this._onStationPropertiesChanged = this._onSystemSignal = null;
    this.wifiStationPath = this.wifiDevicePath = null;
  }

  async destroy() {
    this.reconnect.stop();
    if (this._onSystemSignal) this.bus?.off?.("message", this._onSystemSignal);
    if (this._stationProperties && this._onStationPropertiesChanged) {
      this._stationProperties.off("PropertiesChanged", this._onStationPropertiesChanged);
    }
    if (this.agentRegistered) {
      try {
        const managerObject = await this.bus.getProxyObject("net.connman.iwd", "/net/connman/iwd");
        await managerObject.getInterface("net.connman.iwd.AgentManager").UnregisterAgent(this.agentPath);
      } catch {}
    }
    this.held?.close();
  }

  async subscribeConnectivityEvents() {
    if (this._stationProperties && this._onStationPropertiesChanged) {
      this._stationProperties.off?.("PropertiesChanged", this._onStationPropertiesChanged);
      this._stationProperties = null;
    }
    if (!this.wifiStationPath) return;
    try {
      const stationObject = await this.bus.getProxyObject("net.connman.iwd", this.wifiStationPath);
      this._stationProperties = stationObject.getInterface("org.freedesktop.DBus.Properties");
      this._onStationPropertiesChanged = async (interfaceName, changed) => {
        if (interfaceName !== "net.connman.iwd.Station" || !Object.prototype.hasOwnProperty.call(changed, "State")) return;
        const state = unwrap(changed.State);
        this.reconnect.stateChanged(state);
        if (state === "connected") this.lastFailure = null;
        // A Wi-Fi link fact for the panel and Quick Settings, never "online": whether the internet
        // is reachable is the one connectivity signal ("connectivity-changed"), which
        // Root1 re-checks on this same iwd change.
        await this._emitLink();
      };
      this._stationProperties.on("PropertiesChanged", this._onStationPropertiesChanged);
    } catch (error) {
      this.log.warn("NetworkService: unable to subscribe to connectivity changes:", error.message);
    }
  }

  /**
   * Keeps the iwd paths, the Station listener and the passphrase agent current when iwd restarts or
   * its objects come and go (adapter powered, driver reloaded on wake), and tells WifiReconnect
   * about a wake. Before this the Station path was read once: after such a change the panel showed
   * Wi-Fi as off and no wifi-link event was sent again until the session restarted.
   */
  async watchSystemSignals() {
    if (this._onSystemSignal || typeof this.bus?.on !== "function") return;
    this._onSystemSignal = message => {
      const { interface: iface, member, body = [] } = message || {};
      if (iface === "org.freedesktop.login1.Manager" && member === "PrepareForSleep") {
        if (body[0] === false) this.reconnect.resumed();
        return;
      }
      if (iface === "org.freedesktop.DBus" && member === "NameOwnerChanged" && body[0] === IWD) {
        // iwd restarted: its agent registration is gone and every path may be new.
        this.agentRegistered = false;
        if (body[2]) this.refreshIwd("iwd-restarted").catch(() => {});
        else { this.wifiStationPath = null; this.wifiDevicePath = null; }
        return;
      }
      if (iface === "org.freedesktop.DBus.ObjectManager" && (member === "InterfacesAdded" || member === "InterfacesRemoved")) {
        const names = member === "InterfacesAdded" ? Object.keys(body[1] || {}) : (body[1] || []);
        if (names.includes("net.connman.iwd.Station") || names.includes("net.connman.iwd.Device")) this.refreshIwd(member).catch(() => {});
      }
    };
    this.bus.on("message", this._onSystemSignal);
    for (const rule of SIGNAL_MATCHES) {
      try {
        await this.bus.call(new dbus.Message({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s", body: [rule] }));
      } catch (error) {
        this.log.warn("NetworkService: cannot watch a system signal", { error: error?.message });
      }
    }
  }

  /** "system-controls-changed" { type: "wifi-link" }: iwd's state, the network, and the join in
   *  progress or the one that just failed. Surfaces read getWifiStatus again on it. */
  async _emitLink() {
    const status = await this.getWifiStatus();
    const event = {
      type: "wifi-link", value: status.state, connected: Boolean(status.connected), ssid: status.ssid || null,
      connecting: Boolean(status.connecting), connectingSsid: status.connectingSsid || null,
      problem: status.connecting || status.connected ? null : (status.failure?.problem || null),
    };
    const events = this.appServer?.eventManager;
    if (typeof events?.emit === "function") events.emit("system-controls-changed", event);
    else this.appServer?.io?.emit?.("system-controls-changed", event);
    return event;
  }

  async refreshIwd(cause) {
    const before = this.wifiStationPath;
    await this.initIwdConnection();
    if (!this.agentRegistered) await this.registerCredentialAgent();
    if (this.wifiStationPath !== before || cause === "InterfacesAdded" || cause === "iwd-restarted") {
      await this.subscribeConnectivityEvents();
      if (this._onStationPropertiesChanged && this.wifiStationPath) {
        const status = await this.getWifiStatus();
        if (status.state) this._onStationPropertiesChanged("net.connman.iwd.Station", { State: status.state }).catch?.(() => {});
      }
    }
  }

  async registerCredentialAgent() {
    if (this.agentRegistered) return;
    try {
      if (!this._agent) {
        this._agent = new IwdCredentialAgent(this.credentials, networkPath => this._savedPassphrase(networkPath), (networkPath, answered) => this._agentAsked(networkPath, answered));
        this.bus.export(this.agentPath, this._agent);
      }
      const managerObject = await this.bus.getProxyObject("net.connman.iwd", "/net/connman/iwd");
      await managerObject.getInterface("net.connman.iwd.AgentManager").RegisterAgent(this.agentPath);
      this.agentRegistered = true;
      this.log.info(`Registered iwd credential agent at ${this.agentPath}`);
    } catch (error) {
      this.log.error("Unable to register iwd credential agent:", error.message);
    }
  }

  async initIwdConnection() {
    try {
      const root = await this.bus.getProxyObject("net.connman.iwd", "/");
      const objects = await root.getInterface("org.freedesktop.DBus.ObjectManager").GetManagedObjects();
      this.iwdUnread = false;
      const holders = name => Object.keys(objects).filter(objectPath => objects[objectPath][`net.connman.iwd.${name}`]);
      const devices = holders("Device");
      this.wifiStationPath = holders("Station")[0] || null;
      // The adapter of the station; with Wi-Fi off there is no station, and the adapter stays the one it was.
      this.wifiDevicePath = [this.wifiStationPath, this.wifiDevicePath].find(objectPath => devices.includes(objectPath)) || devices[0] || null;
    } catch (error) {
      this.iwdUnread = true;
      this.wifiStationPath = null;
      this.wifiDevicePath = null;
      this.log.warn("NetworkService: iwd is unavailable:", error.message);
    }
  }

  async _properties(path) {
    const object = await this.bus.getProxyObject("net.connman.iwd", path);
    return object.getInterface("org.freedesktop.DBus.Properties");
  }

  async getWifiStatus(retry = true) {
    if (!this.wifiStationPath) await this.initIwdConnection();
    // `unread`: iwd did not answer, so whether there is an adapter is not known.
    if (!this.wifiStationPath && this.wifiDevicePath) return this._statusWithoutStation();
    if (!this.wifiStationPath) return { available: false, enabled: false, scanning: false, connected: false, ssid: null, signal: 0, ...(this.iwdUnread ? { unread: true } : {}) };
    try {
      const stationObject = await this.bus.getProxyObject("net.connman.iwd", this.wifiStationPath);
      const properties = stationObject.getInterface("org.freedesktop.DBus.Properties");
      const state = unwrap(await properties.Get("net.connman.iwd.Station", "State"));
      const scanning = Boolean(unwrap(await properties.Get("net.connman.iwd.Station", "Scanning")));
      let enabled = true;
      if (this.wifiDevicePath) {
        const deviceProperties = await this._properties(this.wifiDevicePath);
        enabled = Boolean(unwrap(await deviceProperties.Get("net.connman.iwd.Device", "Powered")));
      }
      let active = null;
      let linking = null;
      // iwd's ConnectedNetwork is also the network a connection is in progress to.
      const inProgress = state === "connecting" || state === "roaming";
      if (enabled && (state === "connected" || inProgress)) {
        try {
          const connectedPath = unwrap(await properties.Get("net.connman.iwd.Station", "ConnectedNetwork"));
          if (connectedPath && connectedPath !== "/") {
            const connectedProperties = await this._properties(connectedPath);
            const name = unwrap(await connectedProperties.Get("net.connman.iwd.Network", "Name"));
            if (inProgress) linking = name;
            else {
              const station = stationObject.getInterface("net.connman.iwd.Station");
              const ordered = await station.GetOrderedNetworks();
              const signalEntry = ordered.find(([path]) => path === connectedPath);
              active = { ssid: name, signal: signalEntry ? signalPercent(signalEntry[1]) : 0 };
            }
          }
        } catch (error) {
          this.log.warn("Unable to resolve iwd ConnectedNetwork:", error.message);
        }
      }
      const connected = Boolean(active) || state === "connected";
      // A join this service started counts as connecting from the click on, also while iwd is
      // still asking the agent for the passphrase (Station.State is "disconnected" then).
      const joining = enabled && !connected && Boolean(this.attempt);
      const connecting = enabled && !connected && (inProgress || joining);
      return {
        available: true,
        enabled,
        scanning,
        connected,
        state,
        ssid: active?.ssid || null,
        signal: active?.signal || 0,
        connecting,
        connectingSsid: connecting ? (this.attempt?.ssid || linking || null) : null,
        failure: connected || connecting ? null : this.lastFailure,
        device: this.wifiDevicePath
      };
    } catch (error) {
      // A path from before an iwd restart or adapter change: look the objects up again once.
      if (retry) {
        await this.initIwdConnection();
        if (this.wifiStationPath || this.wifiDevicePath) return this.getWifiStatus(false);
      }
      this.log.error("NetworkService.getWifiStatus error:", error.message);
      return { available: true, enabled: false, scanning: false, connected: false, ssid: null, signal: 0, error: error.message };
    }
  }

  /** iwd takes the Station away while the adapter is switched off: Wi-Fi is off then, not missing and not unread. */
  async _statusWithoutStation() {
    const status = { available: true, enabled: false, scanning: false, connected: false, state: "disconnected", ssid: null, signal: 0, connecting: false, connectingSsid: null, failure: null, device: this.wifiDevicePath };
    try {
      return { ...status, enabled: Boolean(unwrap(await (await this._properties(this.wifiDevicePath)).Get("net.connman.iwd.Device", "Powered"))) };
    } catch (error) {
      this.log.error("NetworkService.getWifiStatus error:", error.message);
      return { ...status, error: error.message };
    }
  }

  /** The Station of the adapter, looked up again when it went or came since; null while Wi-Fi is off. */
  async _station() {
    if (!this.wifiStationPath) await this.initIwdConnection();
    if (!this.wifiStationPath) return null;
    const read = async () => (await this.bus.getProxyObject("net.connman.iwd", this.wifiStationPath)).getInterface("net.connman.iwd.Station");
    try {
      return await read();
    } catch {
      await this.initIwdConnection();
      return this.wifiStationPath ? read() : null;
    }
  }

  async setWifiPower({ enabled }) {
    if (!this.wifiDevicePath) await this.initIwdConnection();
    if (!this.wifiDevicePath) throw new Error("Wireless adapter not available.");
    const properties = await this._properties(this.wifiDevicePath);
    await properties.Set("net.connman.iwd.Device", "Powered", new dbus.Variant("b", enabled));
    this.reconnect.userActed();
    return { success: true, enabled };
  }

  async getOrderedNetworks(triggerScan = true) {
    const station = await this._station();
    if (!station) return [];
    if (triggerScan) {
      station.Scan().catch(error => this.log.debug?.("iwd scan already active:", error.message));
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    const ordered = await station.GetOrderedNetworks();
    const networks = [];
    for (const [path, rawSignal] of ordered) {
      const properties = await this._properties(path);
      const [name, type, connected] = await Promise.all([
        properties.Get("net.connman.iwd.Network", "Name"),
        properties.Get("net.connman.iwd.Network", "Type"),
        properties.Get("net.connman.iwd.Network", "Connected")
      ]);
      const signalDbm = Number(rawSignal) / 100;
      let known = false;
      try {
        const knownPath = unwrap(await properties.Get("net.connman.iwd.Network", "KnownNetwork"));
        known = Boolean(knownPath && knownPath !== "/");
      } catch {}
      networks.push({
        ssid: unwrap(name),
        type: unwrap(type),
        secured: unwrap(type) !== "open",
        connected: Boolean(unwrap(connected)),
        known,
        signal: signalPercent(rawSignal),
        signalDbm,
        path
      });
    }
    return networks;
  }

  async scanWifiNetworks() { return this.getOrderedNetworks(true); }

  /** `security` (iwd's type) names the kind of network meant: another one with the same name is not it. */
  async _findNetwork(ssid, security = null) {
    return (await this.getOrderedNetworks(false)).find(network => network.ssid === ssid && (!security || network.type === security));
  }

  /**
   * Joins a visible network. Fails with a code from helpers/wifi-problems.js (WIFI_WRONG_PASSWORD,
   * WIFI_PASSWORD_NEEDED, WIFI_TIMEOUT, ...) and the sentence the screens show, never iwd's text.
   */
  async connectWifi({ ssid, password, security = null }) {
    const target = await this._findNetwork(ssid, security);
    if (!target) throw wifiJoinError("WIFI_NOT_FOUND", ssid);
    const secured = target.type === "psk";
    if (target.secured && !target.known && !password) throw wifiJoinError("WIFI_PASSWORD_NEEDED", ssid);
    if (password && secured && !validPassphrase(password)) throw wifiJoinError("WIFI_PASSWORD_FORMAT", ssid);
    if (password) this.credentials.set(target.path, password);
    try {
      await this._join({ ssid, path: target.path, secured, typed: Boolean(password), known: target.known }, async () => {
        const object = await this.bus.getProxyObject("net.connman.iwd", target.path);
        await object.getInterface("net.connman.iwd.Network").Connect();
      });
      if (password) await this._keepForSync({ ssid, password, hidden: false });
      return { success: true };
    } finally {
      this.credentials.delete(target.path);
    }
  }

  /**
   * One join with a deadline and a plain answer. iwd has no timeout of its own for a join that
   * hangs (an access point that stops answering mid-handshake), so after joinDeadlineMs the
   * attempt is stopped (Station.Disconnect) and reported as WIFI_TIMEOUT.
   */
  async _join({ ssid, path = null, secured, typed, known = false }, connect) {
    if (!this.wifiStationPath) await this.initIwdConnection();
    if (!this.wifiStationPath) throw wifiJoinError("WIFI_NO_ADAPTER", ssid);
    const attempt = { ssid, path, secured, typed, known, agentAnswered: false, agentCanceled: false, startedAt: Date.now() };
    this.attempt = attempt;
    this.lastFailure = null;
    this.reconnect.userActed();
    this._emitLink().catch(() => {});
    let timer = null;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("deadline"), { timedOut: true })), this.joinDeadlineMs);
      timer.unref?.();
    });
    const call = Promise.resolve().then(connect);
    call.catch(() => {});
    try {
      await Promise.race([call, deadline]);
      if (this.attempt === attempt) this.attempt = null;
      this.lastFailure = null;
      this._emitLink().catch(() => {});
    } catch (error) {
      const timedOut = error?.timedOut === true;
      if (timedOut) await this._abandonJoin();
      let stillVisible;
      if (!timedOut && path && error?.type === "net.connman.iwd.Failed") {
        stillVisible = Boolean(await this._findNetwork(ssid).catch(() => true));
      }
      const code = classifyWifiFailure(error, {
        timedOut, secured, stillVisible,
        passphraseGiven: typed || attempt.agentAnswered || known,
        agentCanceled: attempt.agentCanceled,
      });
      this.log.info("Wi-Fi join failed", { code, iwd: error?.type || null, detail: timedOut ? "deadline" : error?.message });
      const failure = wifiJoinError(code, ssid, timedOut ? null : error);
      if (this.attempt === attempt) {
        this.attempt = null;
        this.lastFailure = { ssid, code: failure.code, problem: failure.problem, at: Date.now() };
        this._emitLink().catch(() => {});
      }
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops a join that ran past its deadline. Not the person's disconnect: WifiReconnect may still
   *  bring back a saved network afterwards. */
  async _abandonJoin() {
    try {
      this.reconnect.joinAbandoned?.();
      const object = await this.bus.getProxyObject(IWD, this.wifiStationPath);
      await object.getInterface("net.connman.iwd.Station").Disconnect();
    } catch (error) {
      this.log.debug?.("Wi-Fi join not stopped", { error: error?.message });
    }
  }

  _agentAsked(networkPath, answered) {
    const attempt = this.attempt;
    if (!attempt || (attempt.path && attempt.path !== networkPath)) return;
    if (answered) attempt.agentAnswered = true;
    else attempt.agentCanceled = true;
  }

  async disconnectWifi() {
    if (!this.wifiStationPath) throw new Error("Wireless adapter not available.");
    // iwd turns its autoconnect off for this adapter on Disconnect(); WifiReconnect keeps that
    // only until the person connects, changes the Wi-Fi power or the machine wakes from sleep.
    this.reconnect.userDisconnected();
    const object = await this.bus.getProxyObject("net.connman.iwd", this.wifiStationPath);
    await object.getInterface("net.connman.iwd.Station").Disconnect();
    return { success: true };
  }

  async getKnownNetworks() {
    const root = await this.bus.getProxyObject("net.connman.iwd", "/");
    const objects = await root.getInterface("org.freedesktop.DBus.ObjectManager").GetManagedObjects();
    return Object.entries(objects).filter(([, interfaces]) => interfaces["net.connman.iwd.KnownNetwork"]).map(([path, interfaces]) => {
      const props = interfaces["net.connman.iwd.KnownNetwork"];
      return {
        path,
        ssid: unwrap(props.Name),
        type: unwrap(props.Type),
        autoConnect: Boolean(unwrap(props.AutoConnect)),
        hidden: Boolean(unwrap(props.Hidden)),
        lastConnectedTime: unwrap(props.LastConnectedTime) || null
      };
    });
  }

  async forgetKnownNetwork({ ssid }) {
    const known = (await this.getKnownNetworks()).find(network => network.ssid === ssid);
    if (!known) throw new Error(`${ssid} is not a saved network.`);
    const object = await this.bus.getProxyObject("net.connman.iwd", known.path);
    await object.getInterface("net.connman.iwd.KnownNetwork").Forget();
    await nameDeleted(this.appServer, "wifi", [wifiId(ssid)], this.log);
    return { success: true };
  }

  async setKnownNetworkAutoConnect({ ssid, enabled }) {
    const known = (await this.getKnownNetworks()).find(network => network.ssid === ssid);
    if (!known) throw new Error(`${ssid} is not a saved network.`);
    const properties = await this._properties(known.path);
    await properties.Set("net.connman.iwd.KnownNetwork", "AutoConnect", new dbus.Variant("b", enabled));
    return { success: true, enabled };
  }

  /**
   * sync-p1: iwd never gives a saved passphrase back, so the one the person typed is kept in their
   * keyring for "Your Wi-Fi follows you" (AccountSyncService). Never fails the connection.
   */
  async _keepForSync(network) {
    try {
      const sync = await this.appServer?.getService?.("AccountSyncService");
      await sync?.rememberWifi?.(network);
    } catch (error) {
      this.log.debug?.("Wi-Fi passphrase not kept for sync", { code: error.code || error.message });
    }
  }

  async connectHiddenWifi({ ssid, password }) {
    if (!this.wifiStationPath) await this.initIwdConnection();
    if (!this.wifiStationPath) throw wifiJoinError("WIFI_NO_ADAPTER", ssid);
    if (password && !validPassphrase(password)) throw wifiJoinError("WIFI_PASSWORD_FORMAT", ssid);
    // The name is shown in the list after all: join it as a listed network.
    const listed = await this._findNetwork(ssid).catch(() => null);
    if (listed) return this.connectWifi({ ssid, ...(password ? { password } : {}) });
    this.credentials.set("__pending__", password);
    try {
      await this._join({ ssid, secured: Boolean(password), typed: Boolean(password) }, async () => {
        const object = await this.bus.getProxyObject("net.connman.iwd", this.wifiStationPath);
        await object.getInterface("net.connman.iwd.Station").ConnectHiddenNetwork(ssid);
      });
      if (password) await this._keepForSync({ ssid, password, hidden: true });
      return { success: true };
    } finally {
      this.credentials.delete("__pending__");
    }
  }

  async _scan() {
    if (!this.wifiStationPath) return;
    const object = await this.bus.getProxyObject(IWD, this.wifiStationPath);
    await object.getInterface("net.connman.iwd.Station").Scan().catch(error => this.log.debug?.("iwd scan not started:", error.message));
  }

  /** Visible saved networks that allow automatic connection, in iwd's own order (best first). */
  async _reconnectCandidates() {
    const [visible, known] = await Promise.all([this.getOrderedNetworks(false), this.getKnownNetworks()]);
    const automatic = new Set(known.filter(network => network.autoConnect).map(network => `${network.type}\u0000${network.ssid}`));
    return visible.filter(network => network.known && !network.connected && automatic.has(`${network.type}\u0000${network.ssid}`))
      .map(({ path, ssid }) => ({ path, ssid }));
  }

  async _connectPath(path) {
    const object = await this.bus.getProxyObject(IWD, path);
    await object.getInterface("net.connman.iwd.Network").Connect();
  }

  /** The passphrase this person typed for the network's name before (kept in their keyring for sync). */
  async _savedPassphrase(networkPath) {
    const properties = await this._properties(networkPath);
    const [name, type] = await Promise.all([
      properties.Get("net.connman.iwd.Network", "Name"),
      properties.Get("net.connman.iwd.Network", "Type")
    ]);
    if (unwrap(type) !== "psk") return null;
    const sync = await this.appServer?.getService?.("AccountSyncService");
    const saved = await (await sync?.wifiSecrets?.())?.load?.();
    const entry = saved?.[unwrap(name)];
    return entry?.type === "psk" && entry.secret ? String(entry.secret) : null;
  }
}
