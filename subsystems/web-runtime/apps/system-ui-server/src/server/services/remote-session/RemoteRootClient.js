const BUS_NAME = "org.appmage.Root1";
const OBJECT_PATH = "/org/appmage/Root1";
const INTERFACE = "org.appmage.Root1";

export default class RemoteRootClient {
  constructor(config = {}) {
    this.config = config;
  }

  async _interface() {
    if (this.config.fakeRoot) return this.config.fakeRoot;
    // Loaded lazily: importing dbus-next 0.10 pinned the process at ~100% CPU
    // under Bun the moment the module evaluated, independent of whether a bus
    // connection was ever opened. The fork that replaced it (helpers/dbus.js)
    // idles on the host's Bun 1.4.5, but idle processes (e.g. the
    // machine agent, where remote-session support is rarely exercised) still
    // have no reason to load a D-Bus client they may never use.
    const { systemInterface } = await import("../../helpers/system-bus.js");
    // Starting or resuming a session starts a compositor and a home folder; allow for a slow disk.
    return systemInterface(BUS_NAME, OBJECT_PATH, INTERFACE, { timeoutMs: 180_000 });
  }

  async create(descriptor) {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionCreate(JSON.stringify(descriptor)));
  }

  async close(sessionId) {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionClose(String(sessionId)));
  }

  async resize(sessionId, displayTarget) {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionResize(String(sessionId), JSON.stringify(displayTarget)));
  }

  async reconnect(sessionIdOrPayload) {
    const iface = await this._interface();
    const arg = typeof sessionIdOrPayload === "object"
      ? JSON.stringify(sessionIdOrPayload)
      : String(sessionIdOrPayload);
    return this._parse(await iface.RemoteSessionReconnect(arg));
  }

  async list() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionList());
  }

  /** The open sessions that show this account's own desktop. */
  async here() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionsHere());
  }

  async switchConsoleUser() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionSwitchConsoleUser());
  }

  async logoutConsoleUser() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionLogoutConsoleUser());
  }

  async lockConsole() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionLockConsoleUser());
  }

  async reboot() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionReboot());
  }

  async poweroff() {
    const iface = await this._interface();
    return this._parse(await iface.RemoteSessionPoweroff());
  }

  _parse(value) {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return { ok: true, output: value };
    }
  }
}
