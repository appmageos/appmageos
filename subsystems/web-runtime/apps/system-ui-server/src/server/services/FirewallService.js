import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import { promisify } from "util";

const run = promisify(execFile);
const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";

const POLICY_PARTS = ["enabled", "workloads", "supernet", "customRules"];

export default class FirewallService extends BaseService {
  async getPolicy() {
    const { stdout } = await run(ROOTCTL, ["firewall-get"], { timeout: 30_000, maxBuffer: 512 * 1024 });
    return JSON.parse(stdout);
  }
  /** The root service replaces the whole policy, so what is not in `change` is sent back as it is stored. */
  async configure(change) {
    const stored = await this.getPolicy();
    if (!stored || typeof stored !== "object") throw new Error("The firewall settings could not be read, so nothing was changed.");
    const kept = Object.fromEntries(POLICY_PARTS.filter((part) => stored[part] !== undefined).map((part) => [part, stored[part]]));
    const policy = { ...kept, ...change, ...(change?.supernet ? { supernet: { ...kept.supernet, ...change.supernet } } : {}) };
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["firewall-configure", JSON.stringify(policy)], { timeout: 60_000, domain: "Firewall" });
  }
  async apply() {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["firewall-apply"], { timeout: 60_000, domain: "Firewall" });
  }
  // Remote login (OpenSSH server). Off by default on release images; read is
  // unprivileged, changing it is an administrator operation via the session agent.
  async getRemoteLogin() {
    const { stdout } = await run(ROOTCTL, ["remote-login-get"], { timeout: 30_000, maxBuffer: 64 * 1024 });
    return JSON.parse(stdout);
  }
  async setRemoteLogin(enabled) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["remote-login-set", enabled ? "on" : "off"], { timeout: 90_000, domain: "Remote login" });
  }
  /** Settings at Firewall. */
  async openSettings() {
    const result = await (await this.appServer.getService("DesktopAppRegistryService")).launchApp("org.appmage.Settings", { tab: "firewall" });
    if (result?.success !== true || !result.windowInstanceId) throw Object.assign(new Error("Settings did not open"), { code: "LAUNCH_NOT_CONFIRMED" });
    return { ...result, phase: "launch-requested", verificationScope: "launch-receipt" };
  }
}
