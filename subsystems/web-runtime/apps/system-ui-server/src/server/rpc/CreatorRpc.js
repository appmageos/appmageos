import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class CreatorRpc extends BaseRpc {
  async service() { return this.appServer.getService("CreatorService"); }
  async envelope(operation, callback) {
    try { return { schemaVersion: 1, ok: true, operation, data: await callback(), warnings: [] }; }
    catch (error) { return { schemaVersion: 1, ok: false, operation, warnings: [], error: { code: error.code || "CREATOR_OPERATION_FAILED", message: error.message, ...(error.details ? { details: error.details } : {}) } }; }
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report implemented creator-platform capabilities.", schema: z.object({}).optional() })
  capabilities() { return this.envelope("create.capabilities", async () => (await this.service()).capabilities()); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Return creator JSON Schema 2020-12 contracts.", schema: z.object({ name: z.string().optional() }).optional() })
  schemas({ name } = {}) { return this.envelope("create.schemas", async () => (await this.service()).schemas(name)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "List the bounded reviewed creator artifact/job inventory.", schema: z.object({ options: z.object({ kind: z.string().optional(), phase: z.string().optional(), status: z.string().optional(), limit: z.number().int().positive().max(100).optional() }).optional() }) })
  inventory({ options } = {}) { return this.envelope("create.inventory", async () => (await this.service()).inventory(options)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Build a bounded digest-bound creator context pack for one project lifecycle phase.", schema: z.object({ projectId: z.string().optional(), phase: z.enum(["discover", "design", "build", "test", "package", "share"]), taskId: z.string().optional(), artifactKind: z.string().optional() }) })
  context(input) { return this.envelope("create.context", async () => (await this.service()).context(input)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report creator release-readiness blockers and missing evidence.", schema: z.object({}).optional() })
  doctor() { return this.envelope("create.doctor", async () => (await this.service()).doctor()); }
}
