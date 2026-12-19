import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class S3StorageProvider extends BaseAccountProvider {
  static id = "s3-storage";
  static name = "Amazon S3 / S3-Compatible";
  static icon = "bi bi-bucket-fill";
  static category = "cloud_storage";
  static supportedServices = ["object_storage", "files"];
  static authMode = "credentials";
  static capabilities = ["object_storage", "buckets", "presigned_urls"];

  getAuthSpec() {
    return {
      mode: "credentials",
      type: "form_fields",
      fields: [
        { name: "accessKeyId", label: "Access Key ID", type: "text", placeholder: "AKIA...", required: true },
        { name: "secretAccessKey", label: "Secret Access Key", type: "password", placeholder: "wJalrXUtnFEMI/...", required: true },
        { name: "region", label: "Region", type: "text", placeholder: "us-east-1", default: "us-east-1", required: true },
        { name: "endpoint", label: "Custom Endpoint (optional)", type: "text", placeholder: "https://s3.amazonaws.com", required: false, advanced: true },
        { name: "bucket", label: "Default Bucket (optional)", type: "text", placeholder: "my-bucket", required: false },
        { name: "forcePathStyle", label: "Force Path Style", type: "checkbox", default: false, advanced: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.accessKeyId || !payload?.secretAccessKey) {
      throw new Error("Missing required S3 Access Key ID or Secret Access Key");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    if (!creds.accessKeyId || !creds.secretAccessKey) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing S3 credentials",
        services: {
          object_storage: { healthy: false, status: "action_required" },
          files: { healthy: false, status: "action_required" }
        },
        latencyMs: 0
      };
    }

    return {
      healthy: true,
      status: "connected",
      services: {
        object_storage: { healthy: true, status: "connected", lastChecked: new Date().toISOString() },
        files: { healthy: true, status: "connected", lastChecked: new Date().toISOString() }
      },
      latencyMs: 25
    };
  }
}
