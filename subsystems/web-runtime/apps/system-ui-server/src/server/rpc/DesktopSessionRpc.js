import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class DesktopSessionRpc extends BaseRpc {
  static agentScope = "global";

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only", loginScreen: true,
    description: "Return current shell session state.",
    schema: z.object({}).optional()
  })
  async getSessionState() {
    const service = await this.appServer.getService("DesktopSessionService");
    return service.getSessionState();
  }

  @rpcMethod({ permission: "system-only", loginScreen: true, evidence: "event",
    intents: ["log out", "sign out", "log me out", "log me off", "sign out of the computer"],
    description: "Request a shell session action: lock, logout, reboot, poweroff or suspend. Suspend is refused with SUSPEND_NOT_ALLOWED where Allow suspend is off (Settings > Power), and while a remote session is connected it returns REMOTE_SESSION_CONNECTED: the person is warned on screen and decides. Logout, reboot and poweroff go through the session-end check: when apps or the Assistant still have work running, nothing happens yet and the result is SESSION_END_BUSY with that work listed; the person is asked on screen (Cancel / Do it anyway / When these finish) and their answer decides. While the screen is locked they are done only when nothing is unsaved or running (else LOCKED_WITH_WORK). Never repeat or force it; tell the person what is still running.",
    schema: z.object({
      action: z.string(),
      atLockScreen: z.boolean().optional().describe("the lock screen asks: strictly only when nothing is unsaved or running")
    })
  })
  async requestAction({ action, atLockScreen }, context) {
    const service = await this.appServer.getService("DesktopSessionService");
    // A request made inside a job (an Assistant turn, sub-agent or workflow) is the
    // Assistant's; the person still answers the same dialog.
    const origin = this.appServer.jobGrants?.current?.() ? "assistant" : "desktop";
    return service.requestAction(action, { ...(context || {}), origin, atLockScreen: atLockScreen === true });
  }
}
