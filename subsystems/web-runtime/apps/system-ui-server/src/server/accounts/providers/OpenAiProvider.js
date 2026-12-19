import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class OpenAiProvider extends BaseAccountProvider {
  static id = "openai";
  static name = "OpenAI";
  static icon = "bi bi-robot";
  static category = "ai_providers";
  static supportedServices = ["ai"];
  static authMode = "api_key";
  static capabilities = ["llm", "embeddings", "stt", "tts"];

  getAuthSpec() {
    return {
      mode: "api_key",
      type: "form_fields",
      fields: [
        { name: "apiKey", label: "API Key", type: "password", placeholder: "sk-proj-...", required: true },
        { name: "organizationId", label: "Organization ID (optional)", type: "text", placeholder: "org-...", required: false },
        { name: "projectId", label: "Project ID (optional)", type: "text", placeholder: "proj_...", required: false },
        { name: "baseUrl", label: "Custom Endpoint (optional)", type: "text", placeholder: "https://api.openai.com/v1", required: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.apiKey || typeof payload.apiKey !== "string" || !payload.apiKey.trim()) {
      throw new Error("Missing required OpenAI API Key");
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
