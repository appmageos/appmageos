import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class AntigravityProvider extends BaseAccountProvider {
  static id = "antigravity-cli";
  static name = "Antigravity CLI";
  static icon = "bi bi-rocket-takeoff-fill";
  static category = "developer_tools";
  static supportedServices = ["coding"];
  static authMode = "cli_session";
  static capabilities = ["coding-agent", "coding_agent"];

  getAuthSpec() {
    return {
      mode: "cli_session",
      type: "cli_status",
      cliBinary: "agy",
      fields: [
        { name: "customPath", label: "CLI Binary Path (optional)", type: "text", placeholder: "/usr/local/bin/agy", required: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    return true;
  }

  async verifyConnection(account, credentials) {
    return {
      healthy: false,
      status: "unsupported",
      message: "Antigravity CLI managed-runtime support is deferred.",
      services: {
        coding: { healthy: false, status: "unsupported", lastChecked: new Date().toISOString() }
      }
    };
  }
}
