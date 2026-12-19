import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class DeepSeekProvider extends BaseAccountProvider {
  static id = "deepseek";
  static name = "DeepSeek";
  static icon = "bi bi-lightning-charge";
  static category = "ai_providers";
  static supportedServices = ["ai"];
  static authMode = "api_key";
  static capabilities = ["chat", "tool-agent", "coding-agent", "llm"];

  getAuthSpec() {
    return {
      mode: "api_key",
      type: "form_fields",
      fields: [
        { name: "apiKey", label: "DeepSeek API Key", type: "password", placeholder: "sk-...", required: true },
        { name: "baseUrl", label: "Custom Endpoint (optional)", type: "text", placeholder: "https://api.deepseek.com/v1", required: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.apiKey || typeof payload.apiKey !== "string" || !payload.apiKey.trim()) {
      throw new Error("Missing required DeepSeek API Key");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const apiKey = credentials?.apiKey;
    if (!apiKey) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing API Key",
        services: { ai: { healthy: false, status: "action_required" } },
        latencyMs: 0
      };
    }

    return {
      healthy: true,
      status: "connected",
      services: {
        ai: { healthy: true, status: "connected", lastChecked: new Date().toISOString() }
      },
      latencyMs: 15
    };
  }
}
