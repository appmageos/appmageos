import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AutomationLiveTargetSchema } from "../automation/AutomationSchemas.js";

const FilterSchema = z.object({
  namespace: z.string().optional(),
  kind: z.enum(["action", "routine", "schedule"]).optional(),
  effect: z.string().optional(),
  app: z.string().optional(),
  maturity: z.string().optional(),
  limit: z.number().int().positive().max(100).optional(),
  cursor: z.string().max(2000).optional()
});

export default class AutomationRpc extends BaseRpc {
  async service() { return this.appServer.getService("AutomationCatalogService"); }
  async executionService() { return this.appServer.getService("AutomationExecutionService"); }

  async envelope(operation, callback) {
    try {
      return { schemaVersion: 1, ok: true, operation, data: await callback(), warnings: [] };
    } catch (error) {
      return {
        schemaVersion: 1,
        ok: false,
        operation,
        warnings: [],
        error: { code: error.code || "AUTOMATION_OPERATION_FAILED", message: error.message, ...(error.details ? { details: error.details } : {}) }
      };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report implemented Automation Catalog capabilities.", schema: z.object({}).optional() })
  capabilities() { return this.envelope("automate.capabilities", async () => ({
    ...(await this.service()).capabilities(),
    execution: (await this.executionService()).capabilities()
  })); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Return Automation JSON Schema 2020-12 contracts.", schema: z.object({ name: z.string().optional() }).optional() })
  schemas({ name } = {}) { return this.envelope("automate.schemas", async () => (await this.service()).schemas(name)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List typed automation actions and routines.", schema: z.object({ options: FilterSchema.optional() }) })
  list({ options }) { return this.envelope("automate.list", async () => (await this.service()).list(options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Describe an automation artifact with provenance and shadowing.", schema: z.object({ reference: z.string().min(1).max(300) }) })
  describe({ reference }) { return this.envelope("automate.describe", async () => (await this.service()).describe(reference)); }

  @rpcMethod({ risk: "read", destinations: { parameters: "fetch" }, permission: "system-only", description: "Compile one action against server-observed capabilities into an exact digest-bound, UID/surface-bound, non-executing plan.", schema: z.object({ reference: z.string().min(1).max(300), parameters: z.record(z.unknown()).optional(), environment: z.object({ surface: AutomationLiveTargetSchema.optional() }).optional() }) })
  plan({ reference, parameters, environment }) { return this.envelope("automate.plan", async () => {
    const executor = await this.executionService();
    const catalog = await this.service();
    const subject = await catalog.describe(reference);
    return catalog.plan(reference, parameters, { ...environment, ...executor.planningEnvironment(subject) });
  }); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report the exact action execution boundary available in this runtime.", schema: z.object({}).optional() })
  executionCapabilities() { return this.envelope("automate.executionCapabilities", async () => (await this.executionService()).capabilities()); }

  @rpcMethod({ destinations: { plan: "fetch" }, permission: "system-only", evidence: "result", description: "Run one exact digest-bound plan and persist redacted verification evidence.", schema: z.object({ plan: z.record(z.unknown()) }) })
  run({ plan }) { return this.envelope("automate.run", async () => (await this.executionService()).run(plan)); }

  @rpcMethod({ permission: "system-only", description: "Cancel an active execution when its action contract permits cancellation.", schema: z.object({ executionId: z.string().min(1).max(100) }) })
  cancel({ executionId }) { return this.envelope("automate.cancel", async () => (await this.executionService()).cancel(executionId)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Read one durable redacted execution record.", schema: z.object({ executionId: z.string().min(1).max(100) }) })
  execution({ executionId }) { return this.envelope("automate.execution", async () => (await this.executionService()).show(executionId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List bounded durable redacted execution history.", schema: z.object({ limit: z.number().int().positive().max(100).optional() }).optional() })
  history({ limit } = {}) { return this.envelope("automate.history", async () => (await this.executionService()).history({ limit })); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Check catalog actions and registered runtime handlers for exact consistency.", schema: z.object({}).optional() })
  executionDoctor() { return this.envelope("automate.executionDoctor", async () => (await this.executionService()).doctor()); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Search the Automation Catalog.", schema: z.object({ query: z.string().min(2).max(160), options: FilterSchema.optional() }) })
  search({ query, options }) { return this.envelope("automate.search", async () => (await this.service()).search(query, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Validate available automation catalogs and artifacts.", schema: z.object({}).optional() })
  doctor() { return this.envelope("automate.doctor", async () => (await this.service()).doctor()); }
}
