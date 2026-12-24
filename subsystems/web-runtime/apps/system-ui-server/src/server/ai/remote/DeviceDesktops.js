// The session's say about a remote desktop of its person (specs/device-permissions.md). The machine agent asks
// here (services/remote-session/DeviceDesktopGate.js), on a connection of its own for each remote session, before
// one opens or is resumed, and keeps the connection as long as the desktop is open:
//
//   agent -> here  {type:"device-desktop", id, ticket?, at?, signedInBy?, openFor?, machine?}      may it open?
//                  {type:"device-desktop", id, unasked: true}      nobody asked before: may it open all the same?
//                  {type:"device-desktop", id, stay: {deviceId, signedIn}}               it is open; may it stay?
//   here  -> agent {type:"device-desktop-state", id, state: "asking" | "allowed" | "refused", deviceId?, code?, error?}
//                  "asking" comes again with each question that goes to the screen: its time starts then
//                  {type:"device-desktop-end", id}    off now, or the device was forgotten
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { UNRECOGNISED } from "../../devices/trust/DeviceTrust.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DEVICE_RE = /^dev_[A-Za-z0-9_-]{22}$/u;
/** What the viewer hears: the portal has a text for each of these. */
const CODES = {
  DEVICE_NOT_ALLOWED: "DESKTOP_NOT_ALLOWED", DEVICE_KEY_CHANGED: "DESKTOP_NOT_ALLOWED", DEVICE_DESKTOP_OFF: "DESKTOP_OFF_FOR_DEVICE",
  DEVICE_QUESTION_NOT_SHOWN: "DESKTOP_QUESTION_NOT_SHOWN", DEVICE_SCREEN_LOCKED: "DEVICE_SCREEN_LOCKED", DEVICE_REVOKED: "DEVICE_REVOKED",
};
const OFF = { state: "refused", code: "DESKTOP_OFF_FOR_DEVICE", error: "Remote desktop is off for this device on this computer." };
const device = (value) => (DEVICE_RE.test(String(value || "")) ? String(value) : null);

export class DeviceDesktops extends BaseClass {
  constructor({ appServer }) {
    super(appServer);
    this.appServer = appServer;
  }

  /** `link` is the agent's connection for this one remote session: {reply(message), onClose(fn), end()}. */
  async ask({ id, ticket, at, starting, signedInBy, openFor, stay, unasked, machine }, link) {
    if (!ID_RE.test(String(id || ""))) return link.end();
    const gone = new AbortController();
    link.onClose(() => gone.abort());
    const say = (state) => link.reply({ type: "device-desktop-state", id, ...state });
    const asking = () => say({ state: "asking" });
    asking(); // heard
    try {
      const trust = await this.appServer.getService("DeviceTrustService");
      let deviceId;
      if (stay) {
        deviceId = device(stay.deviceId);
        if (!(await trust.desktopMayStay({ deviceId, signedIn: stay.signedIn === true }))) return say(OFF);
      } else {
        ({ deviceId } = await trust.admitDesktop(unasked === true ? { unasked } : { ticket: ticket && typeof ticket === "object" ? ticket : null, at: Number(at) || null, starting: starting === true, signedInBy: device(signedInBy), openFor: device(openFor), machine: ID_RE.test(String(machine || "")) ? String(machine) : null, signal: gone.signal, onWaiting: asking }));
      }
      if (gone.signal.aborted) return undefined;
      // A private desktop whose password was typed at a device nobody recognises has nothing that could end it.
      if (deviceId || stay?.signedIn !== true) {
        link.onClose(await trust.attach(deviceId || UNRECOGNISED, { kind: "desktop", id, close: () => { link.reply({ type: "device-desktop-end", id }); link.end(); } }));
      }
      // Off may have come just before there was something to end.
      if (!(await trust.desktopMayStay({ deviceId, signedIn: stay?.signedIn === true || (deviceId !== null && deviceId === device(signedInBy)) }))) return say(OFF);
      return say({ state: "allowed", deviceId });
    } catch (error) {
      const code = CODES[error?.code];
      if (!code) this.log.error("DeviceDesktops: a remote desktop could not be checked", { id, code: error?.code, error: error?.message });
      return say({ state: "refused", code: code || "SESSION_NOT_ANSWERING", error: code ? error.message : "The desktop on this computer did not answer." });
    }
  }
}
