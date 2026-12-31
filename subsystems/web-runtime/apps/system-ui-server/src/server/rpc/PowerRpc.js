import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

// Settings > Power, os-cfg power and the Assistant's `os power`: the power state, the
// power mode and Suspend. The settings themselves (timers, lid, power button, Allow suspend) are the
// `power` settings group (OSConfigurationRpc.getSettings / setSetting); PowerService applies them.
export default class PowerRpc extends BaseRpc {
  static agentScope = "global";

  async _service() { return this.appServer.getService("PowerService"); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The power state: power mode (performance, balanced, power-saver) with the modes this computer offers and any degraded reason, battery, lid, whether Suspend is allowed (and why), what the lid and power button do, remote sessions keeping it awake, and the power settings.",
    schema: z.object({}).optional(),
  })
  async getState() {
    return (await this._service()).getState();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "PowerRpc.getState",
    description: "Set the power mode, from this computer's own screen: performance, balanced or power-saver (only modes this computer offers), and read it back.",
    schema: z.object({ mode: z.enum(["performance", "balanced", "power-saver"]) }).strict(),
  })
  async setPowerMode({ mode }) {
    return (await this._service()).setPowerMode(mode);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "PowerRpc.getState",
    description: "Presentation mode on or off: the screen stays on, nothing locks or suspends by itself and no notification pops up, until it is switched off or the projector is unplugged. Without another display it ends after 2 hours (getState: presentationMinutesLeft); on again renews them. The panel shows a sign while it is on.",
    schema: z.object({ on: z.boolean() }).strict(),
  })
  async setPresentation({ on }) {
    return (await this._service()).setPresentation(on);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", evidence: "result",
    description: "Suspend this computer (sleep). Refused with SUSPEND_NOT_ALLOWED where Allow suspend is off; while a remote session is connected the result is REMOTE_SESSION_CONNECTED and the person is warned on screen (they decide). Never repeat it to get past the warning.",
    schema: z.object({}).optional(),
  })
  async suspend(_params, context) {
    const session = await this.appServer.getService("DesktopSessionService");
    const origin = this.appServer.jobGrants?.current?.() ? "assistant" : "desktop";
    return session.requestAction("suspend", { ...(context || {}), origin });
  }
}
