// Settings › Connected devices. The MageLink devices this computer trusts for the person
// signed in here (each one allowed once, on this screen, by a person), and the first-connection
// policy. Removing a device here refuses it at once on this computer, closes its live sessions, and
// revokes it at the portal. No method returns a key. Logic: devices/trust/DeviceTrust.js.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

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

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The MageLink devices (phones, tablets, other computers) this computer trusts for you: name, whose device (email), platform, key strength (hardware or software), state (trusted or revoked), who allowed it (person or policy), when it was added and last seen, and how many live sessions it has now. Also the first-connection policy: 'ask' (the default: each new device is asked about on this screen) or 'my-logins' (devices of an AppMage login signed in here are allowed without asking).",
    intents: ["which devices can connect to this computer", "connected devices", "my phone connected to this computer"],
    schema: z.object({}).strict().optional(),
  })
  async list() {
    return this.guard(async () => (await this.service()).list());
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "DeviceTrustRpc.list",
    description: "Rename a connected device on this computer (only the name shown here).",
    intents: ["rename connected device"],
    schema: z.object({ deviceId, name: z.string().min(1).max(64) }).strict(),
  })
  async rename(input) {
    return this.guard(async () => (await this.service()).rename(input.deviceId, input.name));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "DeviceTrustRpc.list",
    description: "Remove a connected device: it is refused on this computer at once (its live sessions, channels and grants close), and it is signed out of the AppMage Account at the portal (portal: 'revoked' or 'not-reached' when offline; it stays refused here either way). To connect again it must sign in again and be allowed again.",
    intents: ["remove connected device", "disconnect my phone", "revoke device", "lost my phone"],
    schema: z.object({ deviceId }).strict(),
  })
  async revoke(input) {
    return this.guard(async () => (await this.service()).revoke(input.deviceId));
  }

  @rpcMethod({ permission: "system-only", risk: "privileged", check: "DeviceTrustRpc.list",
    description: "The first-connection policy for new devices: 'ask' (each new device is asked about on this screen) or 'my-logins' (devices signed in with an AppMage login that is also signed in here are allowed without asking). The person's own choice in Settings; never changed by the Assistant without asking.",
    intents: ["always allow my own devices", "ask before new devices connect"],
    schema: z.object({ policy: z.enum(["ask", "my-logins"]) }).strict(),
  })
  async setPolicy(input) {
    return this.guard(async () => (await this.service()).setPolicy(input.policy));
  }
}
