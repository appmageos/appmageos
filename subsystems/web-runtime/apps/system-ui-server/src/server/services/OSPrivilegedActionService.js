import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { systemInterface } from "../helpers/system-bus.js";

const ACTIONS = {
  "os.power.reboot": { method: "Reboot", capability: "CanReboot", roles: ["public", "os:greeter", "os:user", "os:admin"] },
  "os.power.poweroff": { method: "PowerOff", capability: "CanPowerOff", roles: ["public", "os:greeter", "os:user", "os:admin"] },
  "os.power.suspend": { method: "Suspend", capability: "CanSuspend", roles: ["os:greeter", "os:user", "os:admin"] }
};

/** logind Can*(): "yes"/"challenge" are allowed; "inhibited" is allowed too (see capabilities()). */
const capable = (value) => value === "yes" || value === "challenge" || value === "inhibited";

export default class OSPrivilegedActionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.loginManagerFactory = config.loginManagerFactory || null;
  }

  async loginManager() {
    if (this.loginManagerFactory) return this.loginManagerFactory();
    if (process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test" || process.env.APPMAGE_TEST === "1") {
      return {
        CanPowerOff: async () => "yes",
        CanReboot: async () => "yes",
        CanSuspend: async () => "yes",
        PowerOff: async () => {},
        Reboot: async () => {},
        Suspend: async () => {}
      };
    }
    // The panel asks every 15 seconds (Suspend shown or hidden), so this must not open a connection of its own.
    return systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager");
  }

  /**
   * What logind can do here, for the caller's roles. "inhibited" (systemd 257+: a block inhibitor is
   * held, e.g. the session's own keep-awake during a remote session) still means supported: logind
   * ignores the caller's own inhibitors when the action is requested, and refuses others itself.
   */
  async capabilities() {
    const manager = await this.loginManager();
    const [powerOff, reboot, suspend] = await Promise.all([
      manager.CanPowerOff(), manager.CanReboot(), manager.CanSuspend()
    ]);
    const roles = this.callerRoles();
    const permitted = (id) => ACTIONS[id].roles.some(role => roles.includes(role));
    return {
      canPowerOff: capable(powerOff) && permitted("os.power.poweroff"),
      canReboot: capable(reboot) && permitted("os.power.reboot"),
      canSuspend: capable(suspend) && permitted("os.power.suspend"),
    };
  }

  callerRoles() {
    return this.contextManager?.get?.("roles") || this.contextManager?.get?.("user")?.roles || ["public"];
  }

  async requestAction(actionId) {
    const action = ACTIONS[actionId];
    if (!action) {
      throw new Error(`Unsupported privileged action: ${actionId}`);
    }

    const roles = this.callerRoles();
    if (!action.roles.some(role => roles.includes(role))) {
      throw new Error("Not authorized for this action.");
    }

    try {
      const manager = await this.loginManager();
      const capability = await manager[action.capability]();
      if (!capable(capability)) {
        return { accepted: false, action: actionId, error: `logind denied ${actionId}: ${capability}` };
      }
      await manager[action.method](false);
      return { accepted: true, action: actionId, error: null };
    } catch (error) {
      this.log.error(`logind ${action.method} failed: ${error.message}`);
      return { accepted: false, action: actionId, error: error.message };
    }
  }
}
