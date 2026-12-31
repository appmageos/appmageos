import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import dbus from "../helpers/dbus.js";
import { holdBus, systemBus } from "../helpers/system-bus.js";
import { open, readdir, readFile } from "node:fs/promises";

const RFKILL_TYPE_BLUETOOTH = 2;
const RFKILL_OP_CHANGE_ALL = 3;
// A search costs power and radio time: whoever starts one and never ends it (a closed window, a command) is ended after this.
const DISCOVERY_LIMIT_MS = 150_000;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const { Interface } = dbus.interface;
const unwrap = value => value?.value !== undefined ? value.value : value;

// Pairing agent. Without one, BlueZ rejects every pairing that needs a
// confirmation (most headsets and keyboards) and every incoming connection
// from a device that is not trusted. It only answers for pairings the user
// started from AppMageOS (`pending`); unsolicited requests are rejected.
export class BluetoothPairingAgent extends Interface {
  constructor(service) {
    super("org.bluez.Agent1");
    this.service = service;
  }
  #requireUserInitiated(device) {
    if (!this.service.pendingPairings.has(device)) {
      throw new dbus.DBusError("org.bluez.Error.Rejected", "Pairing was not started from AppMageOS");
    }
  }
  Release() { this.service.agentRegistered = false; }
  // Legacy (pre-2.1) headsets and car kits use a fixed PIN, almost always 0000.
  RequestPinCode(device) { this.#requireUserInitiated(device); return "0000"; }
  DisplayPinCode(device, pincode) { this.service.publishPairingCode(device, String(pincode)); }
  RequestPasskey(device) {
    throw new dbus.DBusError("org.bluez.Error.Rejected", "Entering a passkey shown on the device is not supported");
  }
  DisplayPasskey(device, passkey, entered) { this.service.publishPairingCode(device, String(passkey).padStart(6, "0")); }
  // Numeric comparison / just-works: the user already chose this device.
  RequestConfirmation(device, passkey) { this.#requireUserInitiated(device); }
  RequestAuthorization(device) { this.#requireUserInitiated(device); }
  AuthorizeService(device, uuid) {
    if (this.service.pendingPairings.has(device)) return;
    throw new dbus.DBusError("org.bluez.Error.Rejected", "Device is not trusted");
  }
  Cancel() {}
}
BluetoothPairingAgent.configureMembers({ methods: {
  Release: { inSignature: "", outSignature: "" },
  RequestPinCode: { inSignature: "o", outSignature: "s" },
  DisplayPinCode: { inSignature: "os", outSignature: "" },
  RequestPasskey: { inSignature: "o", outSignature: "u" },
  DisplayPasskey: { inSignature: "ouq", outSignature: "" },
  RequestConfirmation: { inSignature: "ou", outSignature: "" },
  RequestAuthorization: { inSignature: "o", outSignature: "" },
  AuthorizeService: { inSignature: "os", outSignature: "" },
  Cancel: { inSignature: "", outSignature: "" }
} });

export default class BluetoothService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.bus = null;
    this.adapterPath = null;
    this.agentPath = `/org/appmage/BluetoothAgent/${process.pid}`;
    this.agentExported = false;
    this.agentRegistered = false;
    this.pendingPairings = new Set();
    this.held = null;
    this._adapterUnavailableUntil = 0; // org.bluez is not asked again before this time
    this.retryMs = config.retryMs;
  }

  async initialize() {
    this.log.info("BluetoothService: Initializing...");
    try {
      this.held = holdBus(systemBus, async (bus) => {
        this.bus = bus;
        await this.initBluetoothAdapter();
        await this.subscribeStateSignals();
        // Surfaces that read while this service was still starting (right
        // after a session-server restart) saw Bluetooth as off; tell them.
        this.announceState(await this.getBluetoothStatus());
      }, { name: "bluetooth", retryMs: this.retryMs, onLost: () => this._busLost() });
      await this.held.ready;
    } catch (err) {
      this.log.warn("BluetoothService: D-Bus connection failed, falling back to mock or CLI mode.", err.message);
    }
  }

  /** Everything tied to the lost connection; the next one finds the adapter and registers the agent again. */
  _busLost() {
    this.bus = null;
    this.adapterPath = null;
    this._adapterUnavailableUntil = 0; // what failed was the bus, not the adapter
    this.agentExported = this.agentRegistered = false;
    this._stateSignalHandler = null;
  }

  /** True when the kernel has a Bluetooth controller (hciN), even one rfkill blocks. Asking org.bluez on a
   * machine with none D-Bus-activates bluetooth.service, which systemd skips and logs, once a minute. */
  async hasBluetoothHardware() {
    try { return (await readdir(this.sysClassBluetooth || "/sys/class/bluetooth")).length > 0; }
    catch (err) { return err?.code !== "ENOENT"; }
  }

  /** Logs why Bluetooth is unavailable when the reason changes; the same reason every minute stays quiet. */
  noteAdapterUnavailable(reason) {
    if (this._adapterUnavailableReason === reason) this.log.debug?.(`BluetoothService: ${reason}`);
    else this.log.warn(`BluetoothService: ${reason}`);
    this._adapterUnavailableReason = reason;
  }

  async initBluetoothAdapter() {
    if (!this.adapterPath && Date.now() < this._adapterUnavailableUntil) return;
    if (!this.adapterPath && !(await this.hasBluetoothHardware())) {
      this._adapterUnavailableUntil = Date.now() + 60_000;
      this.noteAdapterUnavailable("no Bluetooth controller on this machine.");
      return;
    }
    const { bus } = this;
    try {
      const obj = await bus.getProxyObject("org.bluez", "/");
      const objManager = obj.getInterface("org.freedesktop.DBus.ObjectManager");
      const objects = await objManager.GetManagedObjects();

      for (const [objPath, interfaces] of Object.entries(objects)) {
        if (interfaces["org.bluez.Adapter1"]) {
          this.adapterPath = objPath;
          this._adapterUnavailableUntil = 0;
          this._adapterUnavailableReason = null;
          this.log.info(`BluetoothService: Found Adapter at ${objPath}`);
          break;
        }
      }
      if (this.adapterPath) await this.registerPairingAgent();
    } catch (err) {
      if (this.bus !== bus) return; // that connection is gone; the next one looks again
      this.adapterPath = null;
      this._adapterUnavailableUntil = Date.now() + 60_000;
      this.noteAdapterUnavailable(`org.bluez service not reachable on D-Bus. ${err.message}`);
    }
  }

  async registerPairingAgent() {
    if (this.agentRegistered || !this.bus) return;
    try {
      if (!this.agentExported) {
        this.bus.export(this.agentPath, new BluetoothPairingAgent(this));
        this.agentExported = true;
      }
      const manager = (await this.bus.getProxyObject("org.bluez", "/org/bluez")).getInterface("org.bluez.AgentManager1");
      try {
        await manager.RegisterAgent(this.agentPath, "KeyboardDisplay");
      } catch (err) {
        if (!/AlreadyExists/.test(err.type || err.message || "")) throw err;
      }
      await manager.RequestDefaultAgent(this.agentPath);
      this.agentRegistered = true;
      this.log.info(`BluetoothService: registered pairing agent at ${this.agentPath}`);
    } catch (err) {
      this.log.warn("BluetoothService: unable to register pairing agent:", err.message);
    }
  }

  publishPairingCode(devicePath, code) {
    const event = { device: devicePath, code };
    this.pairingCode = event;
    this.log.info(`BluetoothService: pairing code for ${devicePath}`);
    this.appServer?.io?.emit?.("bluetooth-pairing-code", event);
  }

  async destroy() {
    clearTimeout(this._stateSignalTimer);
    clearTimeout(this._discoveryTimer);
    if (this._stateSignalHandler) this.bus?.off?.("message", this._stateSignalHandler);
    this._stateSignalHandler = null;
    if (this.agentRegistered) {
      try {
        const manager = (await this.bus.getProxyObject("org.bluez", "/org/bluez")).getInterface("org.bluez.AgentManager1");
        await manager.UnregisterAgent(this.agentPath);
      } catch {}
    }
    this.held?.close();
    await super.destroy?.();
  }

  // Status as read, plus two guarantees for every caller (Quick Settings,
  // the panel, Settings): a transient read failure reports the last state
  // actually read instead of "off", and any change in power or connected
  // devices is announced as "bluetooth-state-changed" so open surfaces
  // update without polling.
  async getBluetoothStatus() {
    const status = await this._readBluetoothStatus();
    if (status.error && this._lastStatus) return { ...this._lastStatus, stale: true };
    const key = JSON.stringify([status.available, status.enabled, status.connectedDevices]);
    const changed = this._lastStatusKey !== undefined && key !== this._lastStatusKey;
    this._lastStatus = status;
    this._lastStatusKey = key;
    if (changed) this.announceState(status);
    return status;
  }

  // Event-driven state: BlueZ signals PropertiesChanged on the adapter
  // (Powered) and on each device (Connected) — including devices that pair
  // later — so one bus-level match covers everything without polling.
  async subscribeStateSignals() {
    if (!this.bus || this._stateSignalHandler) return;
    const rules = [
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',arg0='org.bluez.Adapter1'",
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',arg0='org.bluez.Device1'",
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesRemoved'",
      "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.bluez'"
    ];
    try {
      for (const rule of rules) {
        await this.bus.call(new dbus.Message({
          destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus",
          member: "AddMatch", signature: "s", body: [rule]
        }));
      }
    } catch (err) {
      this.log.warn("BluetoothService: could not subscribe to BlueZ state signals:", err.message);
      return;
    }
    this._stateSignalHandler = message => {
      if (message?.interface === "org.freedesktop.DBus" && message.member === "NameOwnerChanged" && message.body?.[0] === "org.bluez") {
        // Bluetooth restarted: it no longer knows the pairing agent.
        this.agentRegistered = false;
        if (message.body[2]) this.registerPairingAgent().catch(err => this.log.debug?.(`Bluetooth agent not registered: ${err.message}`));
        return;
      }
      if (!BluetoothService.isStateSignal(message)) return;
      const connected = BluetoothService.deviceConnectedChange(message);
      if (connected !== null) {
        // Feedback sound for a device connecting or going away (off unless turned on).
        Promise.resolve(this.appServer?.getService?.("AudioEngineService"))
          .then(audio => audio?.playEvent?.(connected ? "device-added" : "device-removed"))
          .catch(err => this.log.debug?.(`Bluetooth device sound not played: ${err.message}`));
      }
      clearTimeout(this._stateSignalTimer);
      this._stateSignalTimer = setTimeout(() => {
        this.getBluetoothStatus().catch(err => this.log.debug?.(`Bluetooth state refresh failed: ${err.message}`));
      }, 150);
    };
    this.bus.on("message", this._stateSignalHandler);
  }

  /** A device's Connected change in a BlueZ signal: true, false, or null (not such a change). */
  static deviceConnectedChange(message) {
    if (message?.member !== "PropertiesChanged") return null;
    const [iface, changed] = message.body || [];
    if (iface !== "org.bluez.Device1" || !Object.prototype.hasOwnProperty.call(changed || {}, "Connected")) return null;
    const value = changed.Connected;
    return Boolean(value && typeof value === "object" && "value" in value ? value.value : value);
  }

  static isStateSignal(message) {
    if (message?.type !== dbus.MessageType.SIGNAL) return false;
    if (message.member === "InterfacesRemoved") return (message.body?.[1] || []).includes("org.bluez.Device1");
    if (message.member !== "PropertiesChanged") return false;
    const [iface, changed] = message.body || [];
    if (iface === "org.bluez.Adapter1") return Object.prototype.hasOwnProperty.call(changed || {}, "Powered");
    if (iface === "org.bluez.Device1") return Object.prototype.hasOwnProperty.call(changed || {}, "Connected");
    return false;
  }

  announceState(status) {
    this.appServer?.io?.emit?.("bluetooth-state-changed", status);
    this.appServer?.eventManager?.emit?.("bluetooth-state-changed", status);
  }

  async _readBluetoothStatus() {
    if (!this.adapterPath) {
      await this.initBluetoothAdapter();
    }
    if (!this.adapterPath) {
      return { available: false, enabled: false, discovering: false, adapter: null, connectedDevices: [] };
    }

    try {
      const obj = await this.bus.getProxyObject("org.bluez", this.adapterPath);
      const properties = obj.getInterface("org.freedesktop.DBus.Properties");
      
      const powered = await properties.Get("org.bluez.Adapter1", "Powered");
      const discovering = await properties.Get("org.bluez.Adapter1", "Discovering");

      const devices = await this.getBluetoothDevices();
      return {
        available: true,
        enabled: powered?.value !== undefined ? powered.value : powered,
        discovering: discovering?.value !== undefined ? discovering.value : discovering,
        adapter: this.adapterPath,
        connectedDevices: devices.filter(device => device.connected).map(device => device.name),
        // Shown while a keyboard pairs: the user types it on that keyboard.
        pairingCode: this.pendingPairings.has(this.pairingCode?.device) ? this.pairingCode.code : null,
        blocked: (await BluetoothService.readBluetoothRfkill()).some(radio => radio.soft || radio.hard)
      };
    } catch (err) {
      this.log.error("BluetoothService.getBluetoothStatus error:", err.message);
      return { available: true, enabled: false, discovering: false, adapter: this.adapterPath, connectedDevices: [], error: err.message };
    }
  }

  // Bluetooth radios that rfkill reports; soft blocks are set by firmware or
  // software (Acer laptops commonly boot with acer-wmi soft-blocking
  // Bluetooth), hard blocks by a physical switch.
  static async readBluetoothRfkill(root = "/sys/class/rfkill") {
    const radios = [];
    let entries = [];
    try { entries = (await readdir(root)).sort(); } catch { return radios; }
    for (const entry of entries) {
      try {
        const read = name => readFile(`${root}/${entry}/${name}`, "utf8").then(value => value.trim());
        if (await read("type") !== "bluetooth") continue;
        radios.push({ name: await read("name"), soft: await read("soft") === "1", hard: await read("hard") === "1" });
      } catch {}
    }
    return radios;
  }

  // Clears the soft block on every Bluetooth radio through /dev/rfkill, which
  // logind's uaccess rule makes writable for the active session's user.
  static async unblockBluetoothRfkill(device = "/dev/rfkill") {
    const event = Buffer.alloc(8);
    event.writeUInt32LE(0, 0);
    event.writeUInt8(RFKILL_TYPE_BLUETOOTH, 4);
    event.writeUInt8(RFKILL_OP_CHANGE_ALL, 5);
    event.writeUInt8(0, 6); // soft = unblocked
    event.writeUInt8(0, 7);
    const handle = await open(device, "w");
    try { await handle.write(event); } finally { await handle.close(); }
  }

  async setBluetoothPower({ enabled }) {
    if (enabled) {
      const radios = await BluetoothService.readBluetoothRfkill();
      if (radios.length && radios.every(radio => radio.hard)) {
        throw new Error("Bluetooth is switched off by a hardware switch or key.");
      }
      if (radios.some(radio => radio.soft)) {
        try {
          await BluetoothService.unblockBluetoothRfkill();
          this.log.info("BluetoothService: cleared rfkill soft block");
        } catch (err) {
          this.log.warn("BluetoothService: unable to clear rfkill soft block:", err.message);
        }
      }
    }
    if (!this.adapterPath) {
      this._adapterUnavailableUntil = 0;
      await this.initBluetoothAdapter();
    }
    if (!this.adapterPath) {
      throw new Error("Bluetooth adapter not found.");
    }

    // Right after an rfkill unblock the controller needs a moment before it
    // accepts Powered=true (org.bluez.Error.Blocked / Busy).
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const obj = await this.bus.getProxyObject("org.bluez", this.adapterPath);
        const properties = obj.getInterface("org.freedesktop.DBus.Properties");
        await properties.Set("org.bluez.Adapter1", "Powered", new dbus.Variant("b", Boolean(enabled)));
        return { success: true };
      } catch (err) {
        lastError = err;
        if (!enabled || !/Blocked|Busy|NotReady|InProgress/.test(err.type || err.message || "")) break;
        await delay(400);
      }
    }
    this.log.error("BluetoothService.setBluetoothPower error:", lastError?.message);
    throw new Error(lastError?.message || "Failed to toggle Bluetooth power");
  }

  async startBluetoothDiscovery() {
    if (!this.adapterPath) {
      await this.initBluetoothAdapter();
    }
    if (!this.adapterPath) {
      throw new Error("Bluetooth adapter not found.");
    }

    try {
      const obj = await this.bus.getProxyObject("org.bluez", this.adapterPath);
      const adapter = obj.getInterface("org.bluez.Adapter1");
      await adapter.StartDiscovery().catch(err => { if (!/InProgress/.test(err.type || err.message || "")) throw err; }); // already searching
      clearTimeout(this._discoveryTimer);
      this._discoveryTimer = setTimeout(() => this.stopBluetoothDiscovery().catch(() => {}), this.discoveryLimitMs ?? DISCOVERY_LIMIT_MS);
      this._discoveryTimer.unref?.();
      return { success: true };
    } catch (err) {
      this.log.error("BluetoothService.startBluetoothDiscovery error:", err.message);
      throw new Error(err.message || "Failed to start Bluetooth discovery");
    }
  }

  async stopBluetoothDiscovery() {
    clearTimeout(this._discoveryTimer);
    if (!this.adapterPath) {
      await this.initBluetoothAdapter();
    }
    if (!this.adapterPath) {
      return { success: false };
    }

    try {
      const obj = await this.bus.getProxyObject("org.bluez", this.adapterPath);
      const adapter = obj.getInterface("org.bluez.Adapter1");
      await adapter.StopDiscovery().catch(err => { if (!/No discovery started/i.test(err.message || "")) throw err; }); // nothing to stop
      return { success: true };
    } catch (err) {
      this.log.error("BluetoothService.stopBluetoothDiscovery error:", err.message);
      return { success: false, error: err.message };
    }
  }

  async getBluetoothDevices() {
    if (!this.adapterPath) await this.initBluetoothAdapter();
    if (!this.adapterPath) return [];
    try {
      const obj = await this.bus.getProxyObject("org.bluez", "/");
      const objManager = obj.getInterface("org.freedesktop.DBus.ObjectManager");
      return BluetoothService.listDevices(await objManager.GetManagedObjects());
    } catch (err) {
      // An empty list would say that there are no devices.
      this.log.error("BluetoothService.getBluetoothDevices error:", err.message);
      throw Object.assign(new Error("The Bluetooth devices could not be read"), { code: "BLUETOOTH_UNREAD", cause: err });
    }
  }

  // Devices to show: everything paired or connected, plus discovered devices
  // that advertise a name. Nameless advertisers (beacons, other people's
  // phones and trackers) are noise nobody can pick from a list.
  static listDevices(objects) {
    const devices = [];
    for (const [objPath, interfaces] of Object.entries(objects || {})) {
      const props = interfaces["org.bluez.Device1"];
      if (!props) continue;
      const name = unwrap(props.Name) || null;
      const paired = Boolean(unwrap(props.Paired));
      const connected = Boolean(unwrap(props.Connected));
      if (!name && !paired && !connected) continue;
      const rssi = unwrap(props.RSSI);
      devices.push({
        name: name || unwrap(props.Alias) || unwrap(props.Address),
        address: unwrap(props.Address),
        paired,
        trusted: Boolean(unwrap(props.Trusted)),
        connected,
        icon: unwrap(props.Icon) || "bluetooth",
        rssi: typeof rssi === "number" ? rssi : null,
        path: objPath
      });
    }
    const rank = device => device.connected ? 0 : device.paired ? 1 : 2;
    return devices.sort((a, b) => rank(a) - rank(b) || (b.rssi ?? -999) - (a.rssi ?? -999) || a.name.localeCompare(b.name));
  }

  async _getDeviceProxyByAddress(address) {
    if (!this.bus) throw new Error("D-Bus not initialized.");
    const obj = await this.bus.getProxyObject("org.bluez", "/");
    const objManager = obj.getInterface("org.freedesktop.DBus.ObjectManager");
    const objects = await objManager.GetManagedObjects();

    for (const [objPath, interfaces] of Object.entries(objects)) {
      if (interfaces["org.bluez.Device1"]) {
        const addrProp = interfaces["org.bluez.Device1"].Address;
        const addr = addrProp?.value !== undefined ? addrProp.value : addrProp;
        if (addr === address) {
          return await this.bus.getProxyObject("org.bluez", objPath);
        }
      }
    }
    throw new Error(`Device with address ${address} not found.`);
  }

  // Pair, trust (so the device may reconnect on its own after boot or sleep,
  // which mice and headsets do), then connect.
  async pairBluetoothDevice({ address }) {
    await this.registerPairingAgent();
    const devObj = await this._getDeviceProxyByAddress(address);
    const dev = devObj.getInterface("org.bluez.Device1");
    const properties = devObj.getInterface("org.freedesktop.DBus.Properties");
    this.pendingPairings.add(devObj.path);
    try {
      if (!unwrap(await properties.Get("org.bluez.Device1", "Paired"))) {
        try {
          await dev.Pair();
        } catch (err) {
          if (!/AlreadyExists/.test(err.type || err.message || "")) throw err;
        }
      }
      await properties.Set("org.bluez.Device1", "Trusted", new dbus.Variant("b", true));
      try {
        await dev.Connect();
      } catch (err) {
        // Some devices (many mice) connect by themselves right after pairing.
        if (!unwrap(await properties.Get("org.bluez.Device1", "Connected"))) throw err;
      }
      return { success: true };
    } catch (err) {
      this.log.error(`BluetoothService: Pair failed for ${address}:`, err.message);
      throw new Error(err.message || `Failed to pair with device ${address}`);
    } finally {
      this.pendingPairings.delete(devObj.path);
      if (this.pairingCode?.device === devObj.path) this.pairingCode = null;
    }
  }

  async connectBluetoothDevice({ address }) {
    const devObj = await this._getDeviceProxyByAddress(address);
    const properties = devObj.getInterface("org.freedesktop.DBus.Properties");
    if (!unwrap(await properties.Get("org.bluez.Device1", "Paired"))) {
      return this.pairBluetoothDevice({ address });
    }
    try {
      if (!unwrap(await properties.Get("org.bluez.Device1", "Trusted"))) {
        await properties.Set("org.bluez.Device1", "Trusted", new dbus.Variant("b", true));
      }
      await devObj.getInterface("org.bluez.Device1").Connect();
      return { success: true };
    } catch (err) {
      this.log.error(`BluetoothService: Connect failed for ${address}:`, err.message);
      throw new Error(err.message || `Failed to connect to device ${address}`);
    }
  }

  async disconnectBluetoothDevice({ address }) {
    try {
      const devObj = await this._getDeviceProxyByAddress(address);
      const dev = devObj.getInterface("org.bluez.Device1");
      await dev.Disconnect();
      return { success: true };
    } catch (err) {
      this.log.error(`BluetoothService: Disconnect failed for ${address}:`, err.message);
      throw new Error(err.message || `Failed to disconnect from device ${address}`);
    }
  }

  async removeBluetoothDevice({ address }) {
    if (!this.adapterPath) {
      await this.initBluetoothAdapter();
    }
    if (!this.adapterPath) {
      throw new Error("Bluetooth adapter not found.");
    }

    try {
      const devObj = await this._getDeviceProxyByAddress(address);
      
      const adapterObj = await this.bus.getProxyObject("org.bluez", this.adapterPath);
      const adapter = adapterObj.getInterface("org.bluez.Adapter1");
      await adapter.RemoveDevice(devObj.path);
      return { success: true };
    } catch (err) {
      this.log.error(`BluetoothService: Remove failed for ${address}:`, err.message);
      throw new Error(err.message || `Failed to remove device ${address}`);
    }
  }
}
