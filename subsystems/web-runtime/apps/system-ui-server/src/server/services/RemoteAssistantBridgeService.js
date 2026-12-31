import os from "node:os";
import path from "node:path";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { RemoteAssistantBridge, defaultSocketPath } from "../ai/remote/RemoteAssistantBridge.js";

/**
 * RemoteAssistantBridgeService: starts the person's RemoteAssistantBridge with the
 * session, so the machine agent can hand it MageLink device channels. Only in a real user's
 * session (uid >= 1000, not the greeter). The work is in ai/remote/RemoteAssistantBridge.js.
 */
export default class RemoteAssistantBridgeService extends BaseService {
  async initialize() {
    await super.initialize();
    const info = os.userInfo();
    // uid range: the live session is not reached from other devices
    if (!(info.uid >= 1000) || info.username === "greeter" || this.config.enabled === false) {
      this.log.info("RemoteAssistantBridgeService: not a user session; device channels are off");
      return;
    }
    const socketPath = this.config.socketPath || defaultSocketPath(info.uid);
    this.bridge = new RemoteAssistantBridge(this.appServer, {
      socketPath,
      // Only appmage-agent (the machine agent) may connect, beside this user.
      grantAccess: async (p) => {
        if (!p.startsWith("/run/appmage/sessions/")) return;
        const { grantGatewayAccess } = await import("../../../../user-session-server/src/session/AccessControl.js");
        await grantGatewayAccess({ directory: path.dirname(p), sockets: [p], gatewayUser: "" });
      },
    });
    try {
      await this.bridge.start();
    } catch (error) {
      this.log.warn("RemoteAssistantBridgeService: could not open the device-channel socket", { socketPath, error: error?.message });
      this.bridge = null;
    }
  }

  status() {
    return { listening: Boolean(this.bridge?.server), channels: this.bridge ? this.bridge.channels.size : 0 };
  }

  async destroy() {
    await this.bridge?.stop().catch(() => {});
    await super.destroy();
  }
}
