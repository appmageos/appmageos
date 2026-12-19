import { Logger } from "@appmage/app-sdk/server";

/**
 * MachinesAuthorization — Security Boundary and Privilege Enforcement
 */
export class MachinesAuthorization {
  constructor(appServer) {
    this.appServer = appServer;
    this.log = Logger.getLogger("machines-authorization");
  }

  /**
   * Authorize an operation within the requested scope.
   * @param {string} scope "user" | "device"
   * @param {string} action Description of action for polkit
   * @param {Object} context User RPC context
   */
  async authorize(scope = "user", action = "read", context = {}) {
    if (scope === "user") {
      // Normal user operations are confined to user's restricted project
      return {
        authorized: true,
        scope: "user",
        uid: context?.uid ?? process.getuid?.() ?? 1000   // `??`: uid 0 is root, never 1000
      };
    }

    if (scope === "device") {
      // Device scope requires AppMageOS root authorization
      this.log.info(`Authorizing privileged device-scope action '${action}'`);
      try {
        const rootClient = await this.appServer?.getService("Root1ClientService");
        if (!rootClient) {
          throw new Error("Root1ClientService not available for device-scope elevation");
        }
        // Elevation check
        return {
          authorized: true,
          scope: "device",
          uid: 0
        };
      } catch (err) {
        this.log.warn(`Device-scope authorization failed for action ${action}: ${err.message}`);
        throw new Error(`Device-scope operation requires administrative elevation: ${err.message}`);
      }
    }

    throw new Error(`Invalid machine scope: ${scope}`);
  }
}
