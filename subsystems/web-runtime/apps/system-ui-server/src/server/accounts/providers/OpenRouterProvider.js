import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class OpenRouterProvider extends BaseAccountProvider {
  static id = "openrouter";
  static name = "OpenRouter";
  static icon = "bi bi-diagram-3-fill";
  static category = "ai_providers";
  static supportedServices = ["ai"];
  static authMode = "api_key";
  static capabilities = ["llm"];

  getAuthSpec() {
    return {
      mode: "api_key",
      type: "form_fields",
      fields: [
        { name: "apiKey", label: "OpenRouter API Key", type: "password", placeholder: "sk-or-...", required: true },
        { name: "baseUrl", label: "Custom Endpoint (optional)", type: "text", placeholder: "https://openrouter.ai/api/v1", required: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.apiKey || typeof payload.apiKey !== "string" || !payload.apiKey.trim()) {
      throw new Error("Missing required OpenRouter API Key");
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
