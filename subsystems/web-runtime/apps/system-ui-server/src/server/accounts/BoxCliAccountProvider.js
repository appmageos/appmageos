import { BaseAccountProvider } from "./BaseAccountProvider.js";

/** Said where Claude Code or Codex is chosen, and as the reply when a turn can't start. */
export const RUNTIME_NOT_HERE = "Claude Code and Codex don't work in the Assistant yet. Open them from App Center to use them in the Terminal.";

// Provider instances belong to the shared registry. Resolve session services
// through the calling account service and never cache a user's installation.
export class BoxCliAccountProvider extends BaseAccountProvider {
  static category = "developer_tools";
  static supportedServices = ["coding"];
  static authMode = "cli_session";
  static capabilities = ["coding-agent", "coding_agent"];

  getAuthSpec() {
    return { mode: this.authMode, type: "cli_status", catalogAppId: this.constructor.catalogAppId,
      cliBinary: this.constructor.cliBinary, note: RUNTIME_NOT_HERE, fields: [] };
  }

  async verifyConnection(account, credentials, server = this.appServer) {
    const start = Date.now();
    const center = await server?.getService("AppCenterService");
    const installation = await center?.providers.get("cli").resolveCliInstallation(this.constructor.catalogAppId);
    const installed = Boolean(installation?.boxId);
    let status = installed ? "error" : "not_installed";
    if (installed && account?.id) {
      const runtime = await server.getService("CliRuntimeManager");
      const adapter = await runtime?.getOrCreateAdapter(this.id, account.id);
      const check = await adapter?.verifyAuth();
      if (check) status = check.authenticated ? "connected" : check.status === "error" ? "error" : "unauthenticated";
    }
    const healthy = status === "connected";
    return {
      healthy, status,
      services: { coding: { healthy, status, lastChecked: new Date().toISOString() } },
      cliStatus: { authenticated: healthy, sessionType: "cli_managed", installed, boxId: installation?.boxId },
      latencyMs: Date.now() - start
    };
  }
}
