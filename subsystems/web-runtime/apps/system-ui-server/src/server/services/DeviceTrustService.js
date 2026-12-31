import os from "node:os";
import path from "node:path";
import { appmageStateDir } from "../helpers/user-data-paths.js";
import { readFile } from "node:fs/promises";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { DeviceTrust } from "../devices/trust/DeviceTrust.js";
import { unrecognisedDefault } from "../devices/trust/unrecognised-default.js";
import { createDeviceConsentPrompter } from "../devices/trust/DeviceConsentPrompt.js";
import { humanOnlyError, refuseAgentWithoutYes } from "../helpers/agent-actor.js";
import { personAgreed } from "../helpers/persons-yes.js";
import { serverText } from "../desktop/serverText.js";
import { readLinkedLogins } from "../helpers/linked-login.js";

function refuseUnlessPerson(method, byPerson) {
  refuseAgentWithoutYes(method);
  if (!byPerson && !personAgreed(method)) throw humanOnlyError(method);
}

const getUid = () => (typeof process.getuid === "function" ? process.getuid() : 1000);
const SYNC_FIRST_MS = 30_000;
const SYNC_EVERY_MS = 15 * 60_000;

/**
 * DeviceTrustService: this machine's own list of trusted MageLink devices, for the
 * local user of this session. Logic and rules: devices/trust/DeviceTrust.js.
 *
 * Used by:
 *   - AgentConnectionService, for the portal's `device-revoked` command:
 *       await (await appServer.getService("DeviceTrustService")).handleRevocation(payload)
 *     payload = { notice }  (the portal-signed revocation envelope); returns { ok, deviceId, closed }
 *   - the device channel and connector before opening anything for a device:
 *       const { challengeId, challenge } = svc.challenge();
 *       const who = await svc.admit({ ticket, challengeId, signature, capability, onWaiting });
 *       const detach = svc.attach(who.deviceId, { kind: "assistant-channel", close: (reason) => ... });
 *   - the approval router, for an approval signed on the device:
 *       await svc.verifyApproval(envelope, { deviceId, requestId, requestDigest })
 *   - the machine agent, before a remote desktop opens or goes on (ai/remote/DeviceDesktops.js):
 *       admitDesktop({ ticket, at, signedInBy, openFor, machine, signal }), desktopMayStay({ deviceId, signedIn })
 *   - the phone camera's consent (helpers/os-config/RemoteCamera.js): desktopIsAllowed(sessionId)
 *   - DeviceTrustRpc (Settings › Paired devices): list, rename, revoke, setPolicy, setPermission, setUnrecognised.
 */
export default class DeviceTrustService extends BaseService {
  constructor(appServer, config) {
    super(appServer, config);
    this.file = config?.file || path.join(appmageStateDir(), "trusted-devices.json");
    this.agentTokenPath = config?.tokenPath || path.join(appmageStateDir(), "agent-token");
    this.linkedLoginsDir = config?.linkedLoginsDir;
    this.adminFile = config?.adminFile;
    this._timers = [];
  }

  async initialize() {
    await super.initialize();
    const account = async () => this.appServer.getService("AppMageAccountService");
    const portalUrl = async () => String(await (await this.appServer.getService("OSSupernet")).getPortalUrl()).replace(/\/+$/u, "");
    const get = async (url, headers = {}) => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return res.json();
    };
    this.trust = new DeviceTrust({
      file: this.file,
      machine: async () => (await account()).machine(),
      localUser: () => os.userInfo().username,
      fetchTicketKey: async () => get(`${await portalUrl()}/public/devices/ticket-key`),
      fetchRevocations: async () => {
        const token = (await readFile(this.agentTokenPath, "utf8").catch(() => "")).trim();
        if (!token) return null; // the machine agent holds it (delegated mode) or this machine isn't joined
        return get(`${await portalUrl()}/public/devices/revocations`, { authorization: `Bearer ${token}` });
      },
      ask: createDeviceConsentPrompter(this.appServer),
      myLogins: async () => {
        const userId = (await readLinkedLogins(this.linkedLoginsDir)).find((l) => l.uid === getUid())?.portalUserId || null;
        return ((await (await account()).logins()) || []).map((l) => ({ email: l.attributes?.email, subscriptionId: l.attributes?.subscriptionId, userId }));
      },
      unrecognisedDefault: () => unrecognisedDefault(this.adminFile),
      say: async (text) => (await serverText(this.appServer))(text),
      portalRevoke: async (deviceId) => (await account()).portalRpc("DeviceRpc.revoke", { deviceId, reason: "removed" }),
      emit: (event, data) => {
        this.log.info(`DeviceTrust: ${event} ${data?.deviceId || ""}`);
        this.appServer.io?.emit?.("devices-trust-changed", { event, deviceId: data?.deviceId || null, at: Date.now() });
      },
      log: this.log,
    });
    const sync = () => this.trust.syncRevocations().catch((err) => this.log.debug(`Device revocation sync skipped: ${err.message}`));
    this._timers.push(setTimeout(sync, SYNC_FIRST_MS), setInterval(sync, SYNC_EVERY_MS));
    for (const t of this._timers) t.unref?.();
  }

  async destroy() {
    for (const t of this._timers) { clearTimeout(t); clearInterval(t); }
    await super.destroy?.();
  }

  challenge() { return this.trust.challenge(); }
  admit(args) { return this.trust.admit(args); }
  attach(deviceId, handle) { return this.trust.attach(deviceId, handle); }
  handleRevocation(payload) { return this.trust.handleRevocation(payload); }
  verifyApproval(envelope, expected) { return this.trust.verifyApproval(envelope, expected); }
  syncRevocations() { return this.trust.syncRevocations(); }
  list() { return this.trust.list(); }
  rename(deviceId, name) { return this.trust.rename(deviceId, name); }
  revoke(deviceId) { return this.trust.revoke(deviceId); }
  allows(deviceId, use) { return this.trust.allows(deviceId, use); }
  admitDesktop(request) { return this.trust.admitDesktop(request); }
  desktopMayStay(desktop) { return this.trust.desktopMayStay(desktop); }
  desktopIsAllowed(sessionId) { return this.trust.desktopIsAllowed(sessionId); }

  /** Only ever a person's own click in Settings, or their yes to the Assistant's card: not a job, the portal or a command line. */
  setPolicy(policy, { byPerson = false } = {}) {
    refuseUnlessPerson("DeviceTrustRpc.setPolicy", byPerson);
    return this.trust.setPolicy(policy);
  }

  setPermission(deviceId, use, setting, { byPerson = false } = {}) {
    refuseUnlessPerson("DeviceTrustRpc.setPermission", byPerson);
    return this.trust.setPermission(deviceId, use, setting);
  }

  setUnrecognised(setting, { byPerson = false } = {}) {
    refuseUnlessPerson("DeviceTrustRpc.setUnrecognised", byPerson);
    return this.trust.setUnrecognised(setting);
  }
}
