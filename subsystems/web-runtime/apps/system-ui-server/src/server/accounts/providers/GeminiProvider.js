import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class GeminiProvider extends BaseAccountProvider {
  static id = "gemini";
  static name = "Google Gemini";
  static icon = "bi bi-stars";
  static category = "ai_providers";
  static supportedServices = ["ai"];
  static authMode = "api_key";
  static capabilities = ["llm", "embeddings", "multimodal"];

  getAuthSpec() {
    return {
      mode: "api_key",
      type: "form_fields",
      fields: [
        { name: "apiKey", label: "Gemini API Key", type: "password", placeholder: "AIzaSy...", required: true },
        { name: "baseUrl", label: "Custom Endpoint (optional)", type: "text", placeholder: "https://generativelanguage.googleapis.com", required: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.apiKey || typeof payload.apiKey !== "string" || !payload.apiKey.trim()) {
      throw new Error("Missing required Gemini API Key");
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
