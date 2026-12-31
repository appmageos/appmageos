// Settings › Paired devices. The MageLink devices this computer trusts for the person
// signed in here (each one allowed once, on this screen, by a person), what each may do, and the
// first-connection policy. Forgetting a device here refuses it at once on this computer, closes its live sessions, and
// revokes it at the portal. No method returns a key. Logic: devices/trust/DeviceTrust.js.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { DEVICE_USES, USE_SETTINGS } from "../devices/trust/DeviceTrust.js";
import * as ask from "../helpers/settings-questions.js";

const deviceId = z.string().regex(/^dev_[A-Za-z0-9_-]{22}$/u).describe("The device id from DeviceTrustRpc.list()");

export default class DeviceTrustRpc extends BaseRpc {
  service() {
    return this.appServer.getService("DeviceTrustService");
  }

  async guard(callback) {
    try {
      return await callback();
    } catch (error) {
      return { ok: false, code: error.code || "DEVICE_TRUST_FAILED", error: error.message };
    }
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "The AppMage Link devices (phones, tablets, other computers) this computer trusts for you: name, whose device (email), platform, key strength (hardware or software), state (trusted or revoked), who allowed it (person or policy), when it was added and last seen, whether it is remembered, how many live sessions it has now, and what it may do here (permissions: desktop = remote desktop and controls, assistant; each allow, ask or off). Also the first-connection policy: 'ask' (the default: each new device is asked about on this screen) or 'my-logins' (devices of an AppMage login signed in here are allowed without asking), and unrecognised: what happens with a remote desktop from a device this computer can't recognise (ask, allow or off).",
    intents: ["which devices can connect to this computer", "connected devices", "paired devices", "what may my phone do on this computer", "my phone connected to this computer"],
    schema: z.object({}).strict().optional(),
  })
  async list() {
    return this.guard(async () => (await this.service()).list());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "DeviceTrustRpc.list",
    description: "Rename a paired device on this computer (only the name shown here).",
    intents: ["rename paired device", "rename connected device"],
    schema: z.object({ deviceId, name: z.string().min(1).max(64) }).strict(),
  })
  async rename(input) {
    return this.guard(async () => (await this.service()).rename(input.deviceId, input.name));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "DeviceTrustRpc.list",
    description: "Forget a paired device: it is refused on this computer at once (its live sessions, channels and grants close), and it is signed out of the AppMage Account at the portal (portal: 'revoked' or 'not-reached' when offline; it stays refused here either way). To connect again it must sign in again and be allowed again.",
    intents: ["forget this device", "unpair my phone", "remove connected device", "disconnect my phone", "revoke device", "lost my phone"],
    schema: z.object({ deviceId }).strict(),
  })
  async revoke(input) {
    return this.guard(async () => (await this.service()).revoke(input.deviceId));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.newDevices }, pageOnly: true, risk: "privileged", check: "DeviceTrustRpc.list",
    description: "The first-connection policy for new devices: 'ask' (each new device is asked about on this screen) or 'my-logins' (devices signed in with an AppMage login that is also signed in here are allowed without asking, for everything).",
    intents: ["ask before a new device may connect", "let my own devices connect without a question", "what happens when a new device connects"],
    schema: z.object({ policy: z.enum(["ask", "my-logins"]) }).strict(),
  })
  async setPolicy(input, context) {
    return this.guard(async () => (await this.service()).setPolicy(input.policy, { byPerson: this.byPerson(context) }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.deviceMay }, pageOnly: true, risk: "privileged", check: "DeviceTrustRpc.list",
    description: "What a paired device may do on this computer: 'allow' (it starts, no question), 'ask' (the person here is asked each time) or 'off' (refused, and what is running ends at once), for desktop (remote desktop and controls) or assistant.",
    intents: ["don't let my phone control this desktop", "ask me each time my tablet uses the assistant", "let my laptop open the remote desktop without asking"],
    schema: z.object({ deviceId, use: z.enum(DEVICE_USES), setting: z.enum(USE_SETTINGS) }).strict(),
  })
  async setPermission(input, context) {
    return this.guard(async () => (await this.service()).setPermission(input.deviceId, input.use, input.setting, { byPerson: this.byPerson(context) }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.unknownDevices }, pageOnly: true, risk: "privileged", check: "DeviceTrustRpc.list",
    description: "What happens with a remote desktop from a device this computer can't recognise: 'ask' (the default: the person here is asked each time), 'allow' (it opens; for a computer nobody sits at) or 'off'.",
    intents: ["what happens with a device this computer doesn't recognise"],
    schema: z.object({ setting: z.enum(USE_SETTINGS) }).strict(),
  })
  async setUnrecognised(input, context) {
    return this.guard(async () => (await this.service()).setUnrecognised(input.setting, { byPerson: this.byPerson(context) }));
  }

  byPerson(context) { return context?.identity?.page === true && !currentActor() && !actorFrom(context?.actor); }
}
