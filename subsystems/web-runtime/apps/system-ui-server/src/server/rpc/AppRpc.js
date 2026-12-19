import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { startApp } from "../helpers/systemd-manager.js";

export default class AppRpc extends BaseClass {
  constructor({ appId, token, permissions } = {}, appServer) {
    super(appServer);
    this.appId = appId;
    this.token = token;
    this.permissions = permissions || [];
  }

  async launchApp(targetAppId) {
    if (!this.permissions.includes("app_control")) {
      throw new Error("Permission Denied: app_control required");
    }
    this.log.info(`Requesting systemd to launch app '${targetAppId}'`);
    try {
      await startApp(targetAppId);
      return true;
    } catch (err) {
      this.log.error(`Failed to launch app ${targetAppId}: ${err.message}`);
      throw err;
    }
  }
}
